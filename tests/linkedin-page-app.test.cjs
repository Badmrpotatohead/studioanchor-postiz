require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.STORAGE_PROVIDER = 'local';
process.env.UPLOAD_DIRECTORY = process.env.UPLOAD_DIRECTORY || require('node:os').tmpdir();
Object.assign(process.env, {
  LINKEDIN_CLIENT_ID: 'personal-client',
  LINKEDIN_CLIENT_SECRET: 'personal-secret',
  LINKEDIN_PAGE_CLIENT_ID: 'page-client',
  LINKEDIN_PAGE_CLIENT_SECRET: 'page-secret',
  FRONTEND_URL: 'https://publish.example.test',
});

const { LinkedinProvider } = require('../libraries/nestjs-libraries/src/integrations/social/linkedin.provider.ts');
const { LinkedinPageProvider } = require('../libraries/nestjs-libraries/src/integrations/social/linkedin.page.provider.ts');

const personal = new LinkedinProvider();
const page = new LinkedinPageProvider();

// Records every request; answers the token endpoint, /v2/me and /v2/userinfo.
function stubLinkedin(me = { id: 'member-1', localizedFirstName: 'Studio', localizedLastName: 'Owner' }) {
  const nativeFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body;
    requests.push({ url: String(url), body });
    if (String(url).includes('/oauth/v2/accessToken')) {
      return new Response(JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: 'r_basicprofile,rw_organization_admin,w_organization_social,r_organization_social' }));
    }
    if (String(url).endsWith('/v2/me')) return new Response(JSON.stringify(me));
    if (String(url).endsWith('/v2/userinfo')) return new Response(JSON.stringify({ sub: 'member-1', name: 'Studio Owner', picture: 'avatar' }));
    return new Response('{}');
  };
  return { requests, restore: () => { globalThis.fetch = nativeFetch; } };
}

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('the Page sign-in link uses the Page app and asks for no OpenID or member scopes', async () => {
  const { url } = await page.generateAuthUrl();
  const link = new URL(url);
  assert.equal(link.searchParams.get('client_id'), 'page-client');
  assert.equal(link.searchParams.get('redirect_uri'), 'https://publish.example.test/integrations/social/linkedin-page');
  assert.deepEqual(link.searchParams.get('scope').split(' '), ['r_basicprofile', 'rw_organization_admin', 'w_organization_social', 'r_organization_social']);

  const personalLink = new URL((await personal.generateAuthUrl()).url);
  assert.equal(personalLink.searchParams.get('client_id'), 'personal-client');
  assert.deepEqual(personalLink.searchParams.get('scope').split(' '), ['openid', 'profile', 'w_member_social']);
});

test('Page code exchange, refresh and revoke all use the Page app; the member comes from /v2/me', async () => {
  const stub = stubLinkedin();
  try {
    const connected = await page.authenticate({ code: 'code', codeVerifier: 'verifier' });
    assert.equal(connected.id, 'linkedin-page_member-1');
    assert.equal(connected.name, 'Studio Owner');

    const refreshed = await page.refreshToken('refresh');
    assert.equal(refreshed.id, 'member-1');
    assert.equal(refreshed.accessToken, 'access');

    await page.revokeToken('access');

    const tokenCalls = stub.requests.filter((r) => r.url.includes('/oauth/v2/accessToken'));
    assert.equal(tokenCalls.length, 2);
    for (const call of tokenCalls) {
      assert.equal(call.body.client_id, 'page-client');
      assert.equal(call.body.client_secret, 'page-secret');
    }
    const revoke = stub.requests.find((r) => r.url.includes('/oauth/v2/revoke'));
    assert.ok(revoke, 'revoke was not called');
    assert.match(String(revoke.body), /client_id=page-client/);
    assert.match(String(revoke.body), /client_secret=page-secret/);
    assert.equal(stub.requests.filter((r) => r.url.endsWith('/v2/userinfo')).length, 0);
    assert.equal(stub.requests.filter((r) => r.url.endsWith('/v2/me')).length, 2);
  } finally {
    stub.restore();
  }
});

test('personal LinkedIn keeps the shared app when a Page app is configured', async () => {
  const stub = stubLinkedin();
  try {
    await personal.revokeToken('access');
    const revoke = stub.requests.find((r) => r.url.includes('/oauth/v2/revoke'));
    assert.match(String(revoke.body), /client_id=personal-client/);
  } finally {
    stub.restore();
  }
});

test('without a Page app, Pages fall back to the shared LinkedIn app', () =>
  withEnv({ LINKEDIN_PAGE_CLIENT_ID: undefined, LINKEDIN_PAGE_CLIENT_SECRET: undefined }, async () => {
    const link = new URL((await page.generateAuthUrl()).url);
    assert.equal(link.searchParams.get('client_id'), 'personal-client');
  }));

test('a half-set Page app (id without secret) falls back to the shared pair instead of mixing them', () =>
  withEnv({ LINKEDIN_PAGE_CLIENT_SECRET: undefined }, async () => {
    const link = new URL((await page.generateAuthUrl()).url);
    assert.equal(link.searchParams.get('client_id'), 'personal-client');
  }));

test('a Page sign-in with no member from LinkedIn fails instead of saving an empty identity', async () => {
  const stub = stubLinkedin({ serviceErrorCode: 100, message: 'Not enough permissions' });
  try {
    await assert.rejects(page.authenticate({ code: 'code', codeVerifier: 'verifier' }), /did not return the signed-in member/);
  } finally {
    stub.restore();
  }
});
