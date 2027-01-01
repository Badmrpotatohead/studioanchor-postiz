require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.STORAGE_PROVIDER = 'local';
process.env.UPLOAD_DIRECTORY = process.env.UPLOAD_DIRECTORY || require('node:os').tmpdir();
process.env.THREADS_DELETE_ENABLED = 'true';
delete process.env.THREADS_DELETE_REVIEW_ORG_IDS;

const { RefreshToken } = require('../libraries/nestjs-libraries/src/integrations/social.abstract.ts');
const { PostDeleteRefused } = require('../libraries/nestjs-libraries/src/integrations/post.delete.ts');
const { ThreadsProvider } = require('../libraries/nestjs-libraries/src/integrations/social/threads.provider.ts');
const { socialIntegrationList } = require('../libraries/nestjs-libraries/src/integrations/integration.manager.ts');

const URL_BASE = 'https://graph.threads.net/v1.0/18001';
const metaError = (code, message, subcode) => ({ status: 400, body: JSON.stringify({ error: { code, message, error_subcode: subcode } }) });
const missing = metaError(100, 'Unsupported delete request. Object does not exist, cannot be loaded due to missing permissions.', 33);

async function remove(responses) {
  const nativeFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers });
    const next = responses.shift();
    assert.ok(next, `unexpected request ${init.method} ${url}`);
    return new Response(next.body, { status: next.status });
  };
  try {
    const result = await new ThreadsProvider().deletePost('user', 'th-token', '18001', {}).catch((err) => err);
    assert.equal(responses.length, 0, 'every expected request was made');
    return { result, calls };
  } finally {
    globalThis.fetch = nativeFetch;
  }
}

test('switched on: the permission is requested and Threads is offered', async () => {
  const provider = new ThreadsProvider();
  assert.deepEqual(provider.scopes, ['threads_basic', 'threads_content_publish', 'threads_delete']);
  assert.match((await provider.generateAuthUrl()).url, /scope=threads_basic%2Cthreads_content_publish%2Cthreads_delete$/);
  assert.equal(typeof socialIntegrationList.find((item) => item.identifier === 'threads').deletePost, 'function');
});

test('switched off, or set to anything but "true": no permission request and no delete', () => {
  for (const value of [undefined, '', 'false', '1', 'TRUE']) {
    if (value === undefined) delete process.env.THREADS_DELETE_ENABLED;
    else process.env.THREADS_DELETE_ENABLED = value;
    const provider = new ThreadsProvider();
    assert.deepEqual(provider.scopes, ['threads_basic', 'threads_content_publish'], String(value));
    assert.equal(typeof provider.deletePost, 'undefined', String(value));
  }
  process.env.THREADS_DELETE_ENABLED = 'true';
});

test('review access only requests and executes deletion for the listed organization', async () => {
  const previous = process.env.THREADS_DELETE_ENABLED;
  process.env.THREADS_DELETE_ENABLED = 'false';
  process.env.THREADS_DELETE_REVIEW_ORG_IDS = ' review-org, second-review-org ';
  const nativeFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{"success":true}', { status: 200 });
  };
  try {
    const provider = new ThreadsProvider();
    assert.deepEqual(provider.scopes, ['threads_basic', 'threads_content_publish']);
    assert.equal(provider.supportsDeletePost('review-org'), true);
    assert.equal(provider.supportsDeletePost('second-review-org'), true);
    assert.equal(provider.supportsDeletePost('review-org-other'), false);
    assert.match((await provider.generateAuthUrl(undefined, 'review-org')).url, /scope=threads_basic%2Cthreads_content_publish%2Cthreads_delete$/);
    assert.match((await provider.generateAuthUrl(undefined, 'customer-org')).url, /scope=threads_basic%2Cthreads_content_publish$/);
    assert.match((await provider.generateAuthUrl()).url, /scope=threads_basic%2Cthreads_content_publish$/);
    await assert.rejects(provider.deletePost('user', 'th-token', '18001', { organizationId: 'customer-org' }), PostDeleteRefused);
    assert.equal(calls, 0);
    assert.equal(await provider.deletePost('user', 'th-token', '18001', { organizationId: 'review-org' }), 'deleted');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = nativeFetch;
    process.env.THREADS_DELETE_ENABLED = previous;
    delete process.env.THREADS_DELETE_REVIEW_ORG_IDS;
  }
});

test('deletes the post with the token in a header, never in the URL', async () => {
  const { result, calls } = await remove([{ status: 200, body: '{"success":true,"deleted_id":"18001"}' }]);
  assert.equal(result, 'deleted');
  assert.deepEqual(calls, [{ url: URL_BASE, method: 'DELETE', headers: { Authorization: 'Bearer th-token' } }]);
});

test('"does not exist" counts as gone only when Threads cannot read the post either', async () => {
  const gone = await remove([missing, missing]);
  assert.equal(gone.result, 'gone');
  assert.deepEqual(gone.calls.map((call) => [call.method, call.url]), [['DELETE', URL_BASE], ['GET', `${URL_BASE}?fields=id`]]);
  assert.equal((await remove([{ status: 404, body: '{}' }, missing])).result, 'gone');

  const live = (await remove([missing, { status: 200, body: '{"id":"18001"}' }])).result;
  assert.ok(live instanceof PostDeleteRefused);
  assert.match(live.message, /Connect it again in Settings/);
});

test('when the second look fails, the post is not reported as gone', async () => {
  const unclear = (await remove([missing, { status: 500, body: '{}' }])).result;
  assert.ok(unclear instanceof PostDeleteRefused);
});

test('an account connected before the permission is told to reconnect', async () => {
  for (const code of [10, 200, 230]) {
    const { result } = await remove([metaError(code, 'Application does not have permission for this action')]);
    assert.ok(result instanceof PostDeleteRefused, String(code));
    assert.match(result.message, /Connect it again in Settings/);
  }
});

test('an expired token asks for renewal; other refusals carry the reason Threads gave', async () => {
  assert.ok((await remove([metaError(190, 'Session has expired')])).result instanceof RefreshToken);
  const { result } = await remove([metaError(4, 'Too many deletes today')]);
  assert.ok(result instanceof PostDeleteRefused);
  assert.equal(result.message, 'Too many deletes today');
});
