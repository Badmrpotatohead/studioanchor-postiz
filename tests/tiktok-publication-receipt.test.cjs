const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  projectTikTokPublicationReceipt,
} = require('../libraries/nestjs-libraries/src/integrations/tiktok.publication.receipt.ts');

const status = (state, ids = []) =>
  JSON.stringify({ data: { status: state, publicaly_available_post_id: ids }, error: { code: 'ok' } });

test('video and photo receipts use only the authoritative public post ID', () => {
  const id = '7708183778274872590';
  assert.deepEqual(
    projectTikTokPublicationReceipt(status('PUBLISH_COMPLETE', [id]), { publishId: 'v_pub_url~v2.tracker', mediaType: 'VIDEO' }, 'studio.qa'),
    { status: 'completed', postId: id, releaseURL: `https://www.tiktok.com/@studio.qa/video/${id}` }
  );
  assert.deepEqual(
    projectTikTokPublicationReceipt(status('PUBLISH_COMPLETE', [id]), { publishId: 'p_pub_url~v2.tracker', mediaType: 'PHOTO' }, 'studio.qa'),
    { status: 'completed', postId: id, releaseURL: `https://www.tiktok.com/@studio.qa/photo/${id}` }
  );
});

test('private completion has no fabricated public ID or profile permalink', () => {
  const receipt = projectTikTokPublicationReceipt(
    status('PUBLISH_COMPLETE'),
    { publishId: 'p_pub_url~v2.7708183757840435213', mediaType: 'PHOTO' },
    'studio.qa'
  );
  assert.deepEqual(receipt, { status: 'completed', postId: '', releaseURL: '' });
  assert.doesNotMatch(JSON.stringify(receipt), /p_pub_url|tiktok\.com\/@studio\.qa/);
});

test('pending and failed status remain non-success terminal evidence', () => {
  const pendingData = { publishId: 'v_pub_file~v2.tracker', mediaType: 'VIDEO' };
  assert.deepEqual(projectTikTokPublicationReceipt(status('PROCESSING_UPLOAD'), pendingData, 'studio.qa'), { status: 'pending', pendingData });
  assert.equal(projectTikTokPublicationReceipt(status('FAILED'), pendingData, 'studio.qa').status, 'failed');
  assert.deepEqual(projectTikTokPublicationReceipt('{', pendingData, 'studio.qa'), { status: 'pending', pendingData });
});

test('provider persists media kind with publish_id and has no profile fallback', () => {
  const source = fs.readFileSync('libraries/nestjs-libraries/src/integrations/social/tiktok.provider.ts', 'utf8');
  assert.match(source, /pendingData:\s*\{\s*publishId: publish_id,\s*mediaType: isPhoto \? 'PHOTO' : 'VIDEO'/);
  assert.doesNotMatch(source, /!publicPostId\s*\?\s*`https:\/\/www\.tiktok\.com\/@/);
});

test('server-hosted videos are pulled by TikTok and retain asynchronous receipts', () => {
  const source = fs.readFileSync('libraries/nestjs-libraries/src/integrations/social/tiktok.provider.ts', 'utf8');
  assert.match(source, /source: 'PULL_FROM_URL',\s*video_url: firstPost\.media!\[0\]\.path/);
  assert.doesNotMatch(source, /FILE_UPLOAD|upload_url|uploadTikTokVideoBytes/);
  assert.match(source, /source: 'PULL_FROM_URL',\s*photo_cover_index:/);
});
