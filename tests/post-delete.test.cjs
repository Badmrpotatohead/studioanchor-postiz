require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.STORAGE_PROVIDER = 'local';
process.env.UPLOAD_DIRECTORY = process.env.UPLOAD_DIRECTORY || require('node:os').tmpdir();
Object.assign(process.env, { X_API_KEY: 'app-key', X_API_SECRET: 'app-secret' });

const { HttpException } = require('@nestjs/common');
const { RefreshToken } = require('../libraries/nestjs-libraries/src/integrations/social.abstract.ts');
const { PostDeleteRefused, POST_DELETE_PROTOCOL } = require('../libraries/nestjs-libraries/src/integrations/post.delete.ts');
const { FacebookProvider } = require('../libraries/nestjs-libraries/src/integrations/social/facebook.provider.ts');
const { LinkedinProvider } = require('../libraries/nestjs-libraries/src/integrations/social/linkedin.provider.ts');
const { LinkedinPageProvider } = require('../libraries/nestjs-libraries/src/integrations/social/linkedin.page.provider.ts');
const { PinterestProvider } = require('../libraries/nestjs-libraries/src/integrations/social/pinterest.provider.ts');
const { XProvider } = require('../libraries/nestjs-libraries/src/integrations/social/x.provider.ts');
const { BlueskyProvider } = require('../libraries/nestjs-libraries/src/integrations/social/bluesky.provider.ts');
const { PostsService } = require('../libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts');
const { socialIntegrationList } = require('../libraries/nestjs-libraries/src/integrations/integration.manager.ts');

// Answers every request with the queued responses, recording each call.
function stubFetch(...responses) {
  const nativeFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers || {} });
    const next = responses.shift() || { status: 200, body: '{}' };
    return new Response(next.status === 204 ? null : next.body ?? '{}', { status: next.status });
  };
  return { calls, restore: () => { globalThis.fetch = nativeFetch; } };
}

async function withFetch(responses, fn) {
  const stub = stubFetch(...responses);
  try {
    return await fn(stub.calls);
  } finally {
    stub.restore();
  }
}

test('channel controls advertise exactly the networks that can delete', () => {
  assert.equal(POST_DELETE_PROTOCOL, 'post-delete-v1');
  const networks = socialIntegrationList
    .filter((provider) => typeof provider.deletePost === 'function')
    .map((provider) => provider.identifier)
    .sort();
  assert.deepEqual(networks, ['bluesky', 'facebook', 'linkedin', 'linkedin-page', 'pinterest', 'x']);
});

test('Facebook deletes with the Page token in a header, never in the URL', async () => {
  const facebook = new FacebookProvider();
  await withFetch([{ status: 200, body: '{"success":true}' }], async (calls) => {
    assert.equal(await facebook.deletePost('page-1', 'page-token', 'page-1_post-9'), 'deleted');
    assert.equal(calls[0].method, 'DELETE');
    assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/page-1_post-9$/);
    assert.equal(calls[0].headers.Authorization, 'Bearer page-token');
    assert.doesNotMatch(calls[0].url, /page-token/);
  });
});

test('Facebook: a missing object is already gone, an expired token asks for renewal, other errors carry Meta\'s reason', async () => {
  const facebook = new FacebookProvider();
  const gone = JSON.stringify({ error: { code: 100, error_subcode: 33, message: 'Unsupported delete request.' } });
  await withFetch([{ status: 400, body: gone }], async () => {
    assert.equal(await facebook.deletePost('p', 't', 'p_1'), 'gone');
  });
  const expired = JSON.stringify({ error: { code: 190, message: 'Session has expired' } });
  await withFetch([{ status: 400, body: expired }], async () => {
    await assert.rejects(facebook.deletePost('p', 't', 'p_1'), (err) => err instanceof RefreshToken);
  });
  const refused = JSON.stringify({ error: { code: 200, message: 'Permissions error' } });
  await withFetch([{ status: 403, body: refused }], async () => {
    await assert.rejects(facebook.deletePost('p', 't', 'p_1'), (err) => err instanceof PostDeleteRefused && err.message === 'Permissions error');
  });
});

test('LinkedIn (and LinkedIn Pages) delete the post URN through the Posts API', async () => {
  for (const provider of [new LinkedinProvider(), new LinkedinPageProvider()]) {
    await withFetch([{ status: 204 }, { status: 404, body: '{}' }], async (calls) => {
      assert.equal(await provider.deletePost('m', 'li-token', 'urn:li:share:123'), 'deleted');
      assert.equal(await provider.deletePost('m', 'li-token', 'urn:li:share:123'), 'gone');
      assert.equal(calls[0].url, 'https://api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A123');
      assert.equal(calls[0].method, 'DELETE');
      assert.equal(calls[0].headers.Authorization, 'Bearer li-token');
      assert.equal(calls[0].headers['X-Restli-Protocol-Version'], '2.0.0');
    });
  }
});

test('Pinterest deletes the pin; 401 asks for renewal', async () => {
  const pinterest = new PinterestProvider();
  await withFetch([{ status: 204 }, { status: 401, body: '{"message":"Authentication failed."}' }], async (calls) => {
    assert.equal(await pinterest.deletePost('u', 'pin-token', '987'), 'deleted');
    assert.equal(calls[0].url, 'https://api.pinterest.com/v5/pins/987');
    await assert.rejects(pinterest.deletePost('u', 'pin-token', '987'), (err) => err instanceof RefreshToken);
  });
});

test('X deletes the post; 404 is already gone; other failures carry X\'s reason', async () => {
  const x = new XProvider();
  let result = { data: { deleted: true } };
  let failure;
  x.getClient = async () => ({ v2: { deleteTweet: async (id) => { assert.equal(id, '2134'); if (failure) throw failure; return result; } } });
  assert.equal(await x.deletePost('u', 'a:b', '2134'), 'deleted');
  result = { data: { deleted: false } };
  assert.equal(await x.deletePost('u', 'a:b', '2134'), 'gone');
  failure = Object.assign(new Error('Request failed with code 404'), { code: 404 });
  assert.equal(await x.deletePost('u', 'a:b', '2134'), 'gone');
  failure = Object.assign(new Error('Request failed with code 403'), { code: 403, data: { detail: 'You are not allowed to delete this Tweet.' } });
  await assert.rejects(x.deletePost('u', 'a:b', '2134'), (err) => err instanceof PostDeleteRefused && /not allowed/.test(err.message));
});

test('Bluesky deletes the record by its at:// uri', async () => {
  const bluesky = new BlueskyProvider();
  const deleted = [];
  bluesky.getAgent = async () => ({ deletePost: async (uri) => { deleted.push(uri); } });
  assert.equal(await bluesky.deletePost('did', '', 'at://did:plc:a/app.bsky.feed.post/xyz', {}), 'deleted');
  assert.deepEqual(deleted, ['at://did:plc:a/app.bsky.feed.post/xyz']);
});

// --- PostsService.removePublishedPost ---------------------------------------

function service({ post, provider, refresh = async () => ({ accessToken: 'renewed' }) }) {
  const svc = Object.create(PostsService.prototype);
  const marked = [];
  const refreshed = [];
  svc._postRepository = {
    getPostById: async (id, org) => (post && post.id === id && post.organizationId === org ? post : null),
    markRemovedFromNetwork: async (org, id) => { marked.push([org, id]); },
  };
  svc._integrationManager = { getSocialIntegration: () => provider };
  svc._refreshIntegrationService = { refresh: async (integration) => { refreshed.push(integration.id); return refresh(); } };
  return { svc, marked, refreshed };
}

function publishedPost(overrides = {}) {
  return {
    id: 'post-1',
    organizationId: 'org-1',
    state: 'PUBLISHED',
    releaseId: 'page_1',
    group: 'g',
    integration: { id: 'int-1', providerIdentifier: 'facebook', internalId: 'page', token: 'tok', tokenExpiration: null, deletedAt: null },
    ...overrides,
  };
}

async function expectHttp(promise, status, body) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof HttpException, String(err));
    assert.equal(err.getStatus(), status);
    for (const [key, value] of Object.entries(body)) assert.equal(err.getResponse()[key], value);
    return true;
  });
}

test('remove: deletes on the network, then retires only that post', async () => {
  const seen = [];
  const { svc, marked } = service({ post: publishedPost(), provider: { deletePost: async (...args) => { seen.push(args.slice(0, 3)); return 'deleted'; } } });
  assert.deepEqual(await svc.removePublishedPost('org-1', 'post-1'), { removed: true, network: 'facebook', alreadyGone: false });
  assert.deepEqual(seen, [['page', 'tok', 'page_1']]);
  assert.deepEqual(marked, [['org-1', 'post-1']]);
});

test('remove: repeating after success reports alreadyGone', async () => {
  const { svc, marked } = service({ post: publishedPost(), provider: { deletePost: async () => 'gone' } });
  assert.deepEqual(await svc.removePublishedPost('org-1', 'post-1'), { removed: true, network: 'facebook', alreadyGone: true });
  assert.equal(marked.length, 1);
});

test('remove: another organization\'s post is not found', async () => {
  const { svc } = service({ post: publishedPost(), provider: { deletePost: async () => 'deleted' } });
  await expectHttp(svc.removePublishedPost('org-2', 'post-1'), 404, {});
});

test('remove: unpublished or missing network id is refused', async () => {
  for (const overrides of [{ state: 'QUEUE' }, { releaseId: null }, { releaseId: 'missing' }]) {
    const { svc, marked } = service({ post: publishedPost(overrides), provider: { deletePost: async () => 'deleted' } });
    await expectHttp(svc.removePublishedPost('org-1', 'post-1'), 409, { code: 'POST_NOT_PUBLISHED' });
    assert.equal(marked.length, 0);
  }
});

test('remove: a network without delete is refused as unsupported', async () => {
  const post = publishedPost({ integration: { ...publishedPost().integration, providerIdentifier: 'instagram' } });
  const { svc } = service({ post, provider: {} });
  await expectHttp(svc.removePublishedPost('org-1', 'post-1'), 409, { code: 'POST_DELETE_UNSUPPORTED', network: 'instagram' });
});

test('remove: scoped deletion refuses a non-review organization before token refresh', async () => {
  const post = publishedPost({ integration: { ...publishedPost().integration, providerIdentifier: 'threads', tokenExpiration: new Date(Date.now() - 1000) } });
  const { svc, marked, refreshed } = service({ post, provider: { supportsDeletePost: (org) => org === 'review-org', deletePost: async () => { throw new Error('unexpected deletion'); } } });
  await expectHttp(svc.removePublishedPost('org-1', 'post-1'), 409, { code: 'POST_DELETE_UNSUPPORTED', network: 'threads' });
  assert.deepEqual(marked, []);
  assert.deepEqual(refreshed, []);
});
test('remove: an expired token is renewed first; a RefreshToken mid-call renews and retries once', async () => {
  const tokens = [];
  const post = publishedPost({ integration: { ...publishedPost().integration, tokenExpiration: new Date(Date.now() - 1000) } });
  const { svc, refreshed } = service({ post, provider: { deletePost: async (_id, token) => { tokens.push(token); return 'deleted'; } } });
  await svc.removePublishedPost('org-1', 'post-1');
  assert.deepEqual(tokens, ['renewed']);
  assert.deepEqual(refreshed, ['int-1']);

  let calls = 0;
  const retry = service({ post: publishedPost(), provider: { deletePost: async () => { calls += 1; if (calls === 1) throw new RefreshToken('facebook', '{}', ''); return 'deleted'; } } });
  assert.equal((await retry.svc.removePublishedPost('org-1', 'post-1')).removed, true);
  assert.equal(calls, 2);
});

test('remove: a token that can\'t renew, or a disconnected account, is unavailable and nothing is retired', async () => {
  const { svc, marked } = service({
    post: publishedPost(),
    provider: { deletePost: async () => { throw new RefreshToken('facebook', '{}', ''); } },
    refresh: async () => false,
  });
  await expectHttp(svc.removePublishedPost('org-1', 'post-1'), 409, { code: 'POST_DELETE_ACCOUNT_UNAVAILABLE' });
  assert.equal(marked.length, 0);

  const gone = publishedPost({ integration: { ...publishedPost().integration, deletedAt: new Date(), token: '' } });
  const disconnected = service({ post: gone, provider: { deletePost: async () => 'deleted' } });
  await expectHttp(disconnected.svc.removePublishedPost('org-1', 'post-1'), 409, { code: 'POST_DELETE_ACCOUNT_UNAVAILABLE' });
});

test('remove: a refusal returns 502 with the network\'s reason and retires nothing', async () => {
  const { svc, marked } = service({ post: publishedPost(), provider: { deletePost: async () => { throw new PostDeleteRefused('facebook', 'Permissions error'); } } });
  await expectHttp(svc.removePublishedPost('org-1', 'post-1'), 502, { code: 'POST_DELETE_FAILED', network: 'facebook', message: 'Permissions error' });
  assert.equal(marked.length, 0);
});
