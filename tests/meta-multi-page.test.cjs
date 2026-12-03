require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.STORAGE_PROVIDER = 'local';
process.env.UPLOAD_DIRECTORY = process.env.UPLOAD_DIRECTORY || require('node:os').tmpdir();

const multi = require('../libraries/nestjs-libraries/src/integrations/meta.multi.page.ts');
const { META_PAGE_TOKEN_MISSING } = require('../libraries/nestjs-libraries/src/integrations/meta.page.token.ts');
const { IntegrationService } = require('../libraries/nestjs-libraries/src/database/prisma/integrations/integration.service.ts');
const { FacebookProvider } = require('../libraries/nestjs-libraries/src/integrations/social/facebook.provider.ts');
const { InstagramProvider } = require('../libraries/nestjs-libraries/src/integrations/social/instagram.provider.ts');

const USER_TOKEN = 'EAAUserTokenSynthetic0123456789';
const pageToken = (n) => `EAAPageTokenSynthetic${n}0123456789`;
const page = (n, extra = {}) => ({ id: `page-${n}`, name: `Page ${n}`, username: `page${n}`, access_token: pageToken(n), picture: { data: { url: '' } }, ...extra });

function stubFetch(pages) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    const href = String(url);
    calls.push(href);
    const body = href.includes('/me/accounts') ? { data: pages } : { data: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, restore: () => { global.fetch = original; } };
}

function harness(row) {
  const log = [];
  const repository = {
    async getIntegrationById(org, id) { return org === row.organizationId && id === row.id ? { ...row } : null; },
    async deleteChannel(org, id) { log.push(['retire', org, id]); return {}; },
    async updateIntegration(id, data) { log.push(['update', id, data.internalId]); return {}; },
    async checkForDeletedOnceAndUpdate(org, internalId) { log.push(['renameDeleted', internalId]); return {}; },
  };
  const providers = { facebook: new FacebookProvider(), instagram: new InstagramProvider(), 'linkedin-page': { fetchPageInformation: async () => ({}) } };
  const manager = { getSocialIntegration: (identifier) => providers[identifier] };
  const service = new IntegrationService(repository, null, manager, null, null, null);
  service.createOrUpdateIntegration = async (...args) => { log.push(['save', ...args]); return {}; };
  return { log, service };
}

const signIn = (extra = {}) => ({
  id: 'between-1', organizationId: 'org-1', providerIdentifier: 'facebook', inBetweenSteps: true, deletedAt: null,
  internalId: 'fb-user-1', token: USER_TOKEN, refreshToken: USER_TOKEN, tokenExpiration: new Date(Date.now() + 59 * 86400 * 1000), ...extra,
});

test('the original one-Page request is untouched; selections are only for Facebook and Instagram, 1 to 25 objects', () => {
  assert.equal(multi.multiPageSelections('facebook', { page: 'page-1' }), null);
  assert.deepEqual(multi.multiPageSelections('facebook', { selections: [{ page: 'page-1' }] }), [{ page: 'page-1' }]);
  assert.deepEqual(multi.multiPageSelections('instagram', { selections: [{ id: 'ig-1', pageId: 'page-1' }] }), [{ id: 'ig-1', pageId: 'page-1' }]);
  const status = (message) => (error) => error.getStatus() === 400 && error.message === message;
  assert.throws(() => multi.multiPageSelections('linkedin-page', { selections: [{ page: 'x' }] }), status(multi.META_MULTI_PAGE_SINGLE_ONLY));
  for (const selections of [[], 'page-1', [null], ['page-1'], [[]], Array.from({ length: 26 }, (_, i) => ({ page: `p${i}` }))]) {
    assert.throws(() => multi.multiPageSelections('facebook', { selections }), status(multi.META_MULTI_PAGE_INVALID));
  }
});

test('three ticked Facebook Pages become three channels and the sign-in row is retired', async () => {
  const { log, service } = harness(signIn());
  const stub = stubFetch([page(1), page(2), page(3), page(4)]);
  try {
    const result = await service.saveProviderPage('org-1', 'between-1', { state: 's', code: 'c', selections: [{ page: 'page-1' }, { page: 'page-3' }, { page: 'page-2' }] });
    assert.deepEqual(result, { success: true, connected: 3 });
  } finally { stub.restore(); }
  const saves = log.filter((entry) => entry[0] === 'save');
  assert.deepEqual(saves.map((entry) => entry[7]), ['page-1', 'page-3', 'page-2'], 'each Page is saved under its own id');
  for (const [, settings, oneTime, org, name, , type, , provider, token, refresh, expiresIn, , betweenSteps] of saves) {
    assert.equal(settings, undefined); assert.equal(oneTime, false); assert.equal(org, 'org-1'); assert.equal(type, 'social');
    assert.equal(provider, 'facebook'); assert.match(name, /^Page \d$/); assert.match(token, /^EAAPageTokenSynthetic\d/);
    assert.equal(refresh, USER_TOKEN); assert.ok(expiresIn > 58 * 86400 && expiresIn <= 59 * 86400); assert.equal(betweenSteps, false);
  }
  assert.deepEqual(log.at(-1), ['retire', 'org-1', 'between-1'], 'the sign-in row goes only after every Page is saved');
  assert.ok(!log.some((entry) => entry[0] === 'update'), 'the single-Page path is not used');
});

test('one Page Meta lists without a token connects none of them', async () => {
  const { log, service } = harness(signIn());
  const stub = stubFetch([page(1), page(2, { access_token: undefined })]);
  try {
    await assert.rejects(service.saveProviderPage('org-1', 'between-1', { selections: [{ page: 'page-1' }, { page: 'page-2' }] }), (error) => error.message === META_PAGE_TOKEN_MISSING);
  } finally { stub.restore(); }
  assert.deepEqual(log, []);
});

test('a Page ticked twice is saved once; a retired sign-in row cannot be replayed', async () => {
  const { log, service } = harness(signIn());
  const stub = stubFetch([page(1)]);
  try {
    assert.deepEqual(await service.saveProviderPage('org-1', 'between-1', { selections: [{ page: 'page-1' }, { page: 'page-1' }] }), { success: true, connected: 1 });
  } finally { stub.restore(); }
  assert.equal(log.filter((entry) => entry[0] === 'save').length, 1);
  const retired = harness(signIn({ deletedAt: new Date() }));
  await assert.rejects(retired.service.saveProviderPage('org-1', 'between-1', { selections: [{ page: 'page-1' }] }), (error) => error.getStatus() === 404);
  assert.deepEqual(retired.log, []);
});

test('the single-Page request still turns the sign-in row into that Page', async () => {
  const { log, service } = harness(signIn());
  const stub = stubFetch([page(1), page(2)]);
  try {
    assert.deepEqual(await service.saveProviderPage('org-1', 'between-1', { page: 'page-2' }), { success: true });
  } finally { stub.restore(); }
  assert.deepEqual(log, [['renameDeleted', 'page-2'], ['update', 'between-1', 'page-2']]);
});

test('Instagram accounts are read with their Page and saved with the Page token pair', async () => {
  const { log, service } = harness(signIn({ providerIdentifier: 'instagram' }));
  const original = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    const match = href.match(/\/(page|ig)-(\d)\?fields=/);
    const body = !match ? {} : match[1] === 'page' ? { id: `page-${match[2]}`, name: `Page ${match[2]}`, access_token: pageToken(match[2]) } : { id: `ig-${match[2]}`, name: `IG ${match[2]}`, username: `ig${match[2]}`, profile_picture_url: '' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await service.saveProviderPage('org-1', 'between-1', { selections: [{ id: 'ig-1', pageId: 'page-1' }, { id: 'ig-2', pageId: 'page-2' }] });
  } finally { global.fetch = original; }
  const saves = log.filter((entry) => entry[0] === 'save');
  assert.deepEqual(saves.map((entry) => [entry[7], entry[8], entry[9]]), [['ig-1', 'instagram', `${pageToken(1)}___${USER_TOKEN}`], ['ig-2', 'instagram', `${pageToken(2)}___${USER_TOKEN}`]]);
});
