const test = require('node:test');
const assert = require('node:assert/strict');
const {
  requireMetaPageToken,
  META_PAGE_TOKEN_MISSING,
} = require('../libraries/nestjs-libraries/src/integrations/meta.page.token.ts');
const { InstagramProvider } = require('../libraries/nestjs-libraries/src/integrations/social/instagram.provider.ts');
const { FacebookProvider } = require('../libraries/nestjs-libraries/src/integrations/social/facebook.provider.ts');

const PAGE_TOKEN = 'EAAPageTokenSynthetic0123456789';
const USER_TOKEN = 'EAAUserTokenSynthetic0123456789';

function stubFetch(routes) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    const href = String(url);
    calls.push(href);
    const hit = routes.find(([match]) => href.includes(match));
    return new Response(JSON.stringify(hit ? hit[1] : { data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, restore: () => { global.fetch = original; } };
}

test('a Meta Page token must be a real token string', () => {
  assert.equal(requireMetaPageToken(PAGE_TOKEN), PAGE_TOKEN);
  for (const value of [undefined, null, '', 'undefined', 'null', 42, {}, 'EAA short', `${PAGE_TOKEN}___x`]) {
    assert.throws(() => requireMetaPageToken(value), (error) => error.getStatus() === 400 && error.message === META_PAGE_TOKEN_MISSING);
  }
});

test('Instagram refuses a Page that Meta returned without access, and keeps the token pair otherwise', async () => {
  const provider = new InstagramProvider();
  let stub = stubFetch([['/page-1?fields=access_token', { name: 'Here For It', id: 'page-1' }], ['/ig-1?fields=username', { id: 'ig-1', name: 'Here For It', username: 'hereforit.app' }]]);
  try {
    await assert.rejects(provider.fetchPageInformation(USER_TOKEN, { pageId: 'page-1', id: 'ig-1' }), (error) => error.message === META_PAGE_TOKEN_MISSING);
  } finally { stub.restore(); }
  stub = stubFetch([['/page-1?fields=access_token', { name: 'Here For It', id: 'page-1', access_token: PAGE_TOKEN }], ['/ig-1?fields=username', { id: 'ig-1', name: 'Here For It', username: 'hereforit.app' }]]);
  try {
    const information = await provider.fetchPageInformation(USER_TOKEN, { pageId: 'page-1', id: 'ig-1' });
    assert.equal(information.access_token, `${PAGE_TOKEN}___${USER_TOKEN}`);
    assert.equal(information.id, 'ig-1');
  } finally { stub.restore(); }
});

test('Facebook refuses a Business Manager Page listed without access, and returns a shared Page token', async () => {
  const provider = new FacebookProvider();
  let stub = stubFetch([['/me/accounts', { data: [] }], ['/me/businesses', { data: [{ id: 'biz-1' }] }], ['/biz-1/owned_pages', { data: [{ id: 'page-1', name: 'Here For It' }] }]]);
  try {
    await assert.rejects(provider.fetchPageInformation(USER_TOKEN, { page: 'page-1' }), (error) => error.message === META_PAGE_TOKEN_MISSING);
  } finally { stub.restore(); }
  stub = stubFetch([['/me/accounts', { data: [{ id: 'page-1', name: 'Here For It', access_token: PAGE_TOKEN, username: 'hereforit' }] }]]);
  try {
    const information = await provider.fetchPageInformation(USER_TOKEN, { page: 'page-1' });
    assert.equal(information.access_token, PAGE_TOKEN);
    assert.equal(information.name, 'Here For It');
  } finally { stub.restore(); }
});
