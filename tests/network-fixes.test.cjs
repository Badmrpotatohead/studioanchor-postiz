const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const TelegramBot = require('node-telegram-bot-api');
const { validate } = require('class-validator');
const { TelegramProvider } = require('../libraries/nestjs-libraries/src/integrations/social/telegram.provider.ts');
const { MastodonProvider } = require('../libraries/nestjs-libraries/src/integrations/social/mastodon.provider.ts');
const { DiscordProvider } = require('../libraries/nestjs-libraries/src/integrations/social/discord.provider.ts');
const { SlackProvider } = require('../libraries/nestjs-libraries/src/integrations/social/slack.provider.ts');
const { DribbbleProvider } = require('../libraries/nestjs-libraries/src/integrations/social/dribbble.provider.ts');
const { FacebookProvider } = require('../libraries/nestjs-libraries/src/integrations/social/facebook.provider.ts');
const { GmbProvider, GMB_OFFER_SCHEDULE_PROTOCOL } = require('../libraries/nestjs-libraries/src/integrations/social/gmb.provider.ts');
const { GmbSettingsDto } = require('../libraries/nestjs-libraries/src/dtos/posts/providers-settings/gmb.settings.dto.ts');

// Synthetic values only; no request leaves the process.
const TOKEN = 'synthetic-access-token-0123456789';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// routes: [[substring, body | (url, init) => Response | body]]; unmatched calls fail the test.
function stubFetch(routes) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, init });
    const hit = routes.find(([match]) => href.includes(match));
    if (!hit) throw new Error(`unexpected request ${href}`);
    const answer = typeof hit[1] === 'function' ? await hit[1](href, init) : hit[1];
    return answer instanceof Response ? answer : json(answer);
  };
  return { calls, restore: () => { global.fetch = original; } };
}

const textPost = (settings = {}) => [{ id: 'post-1', message: 'Hello from the studio', media: [], settings }];

test('Telegram links a private channel as t.me/c/<id> and a public one by username', async () => {
  const original = TelegramBot.prototype.sendMessage;
  TelegramBot.prototype.sendMessage = async () => ({ message_id: 16 });
  try {
    const provider = new TelegramProvider();
    const link = async (id, chat) => (await provider.post(id, chat, textPost()))[0].releaseURL;
    assert.equal(await link('-1001234567890', '-1001234567890'), 'https://t.me/c/1234567890/16');
    assert.equal(await link('studioanchor', '-1001234567890'), 'https://t.me/studioanchor/16');
    assert.equal(await link('undefined', '-1001234567890'), 'https://t.me/c/1234567890/16');
    // a basic group has no message links
    assert.equal(await link('-4567890', '-4567890'), '');
    const [reply] = await provider.comment('-1001234567890', '16', undefined, '-1001234567890', textPost(), {});
    assert.equal(reply.releaseURL, 'https://t.me/c/1234567890/16');
  } finally {
    TelegramBot.prototype.sendMessage = original;
  }
});

test('Mastodon reports the status url from the API and builds a link only without one', async () => {
  const provider = new MastodonProvider();
  const pending = { url: 'https://mastodon.social', message: 'Hello', mediaIds: [], idempotencyKey: 'k-1' };
  let stub = stubFetch([['/api/v1/statuses', { id: '113000000000000001', url: 'https://mastodon.social/@studio/113000000000000001' }]]);
  try {
    const done = await provider.finalizePost(TOKEN, pending, {});
    assert.equal(done.releaseURL, 'https://mastodon.social/@studio/113000000000000001');
    const [reply] = await provider.comment('acct', '1', undefined, TOKEN, textPost(), {});
    assert.equal(reply.releaseURL, 'https://mastodon.social/@studio/113000000000000001');
  } finally { stub.restore(); }
  stub = stubFetch([['/api/v1/statuses', { id: '113000000000000002', url: null }]]);
  try {
    assert.equal((await provider.finalizePost(TOKEN, pending, {})).releaseURL, 'https://mastodon.social/statuses/113000000000000002');
  } finally { stub.restore(); }
});

test('Discord offers only text and announcement channels', async () => {
  const provider = new DiscordProvider();
  const stub = stubFetch([['/guilds/100000000000000001/channels', [
    { id: '1', type: 0, name: 'general' },
    { id: '2', type: 2, name: 'voice' },
    { id: '3', type: 4, name: 'category' },
    { id: '4', type: 5, name: 'news' },
    { id: '5', type: 15, name: 'forum' },
    { id: '6', type: 13, name: 'stage' },
  ]]]);
  try {
    assert.deepEqual(await provider.channels(TOKEN, {}, '100000000000000001'), [
      { id: '1', name: 'general' },
      { id: '4', name: 'news' },
    ]);
  } finally { stub.restore(); }
});

test('Slack retries the permalink once, then builds it only from parts Slack reported', async () => {
  const provider = new SlackProvider();
  const integration = { name: 'Studio', picture: '' };
  const base = (permalink, authTest) => [
    ['conversations.join', { ok: true }],
    ['chat.postMessage', { ok: true, ts: '1712345678.123456', channel: 'C0123ABCD' }],
    ['chat.getPermalink', permalink],
    ['auth.test', authTest],
  ];
  const send = () => provider.post('T0001', TOKEN, textPost({ channel: 'C0123ABCD' }), integration);

  let lookups = 0;
  let stub = stubFetch(base(() => (++lookups === 1 ? { ok: false, error: 'internal_error' } : { ok: true, permalink: 'https://studio.slack.com/archives/C0123ABCD/p1712345678123456' }), () => { throw new Error('auth.test must not be needed'); }));
  try {
    assert.equal((await send())[0].releaseURL, 'https://studio.slack.com/archives/C0123ABCD/p1712345678123456');
    assert.equal(lookups, 2);
  } finally { stub.restore(); }

  stub = stubFetch(base({ ok: false, error: 'internal_error' }, { ok: true, url: 'https://studio-team.slack.com/' }));
  try {
    assert.equal((await send())[0].releaseURL, 'https://studio-team.slack.com/archives/C0123ABCD/p1712345678123456');
    assert.equal(stub.calls.filter((call) => call.href.includes('chat.getPermalink')).length, 2);
  } finally { stub.restore(); }

  for (const authTest of [{ ok: false, error: 'invalid_auth' }, { ok: true }, { ok: true, url: 'https://acme.enterprise.slack.com/' }, () => { throw new Error('network'); }]) {
    stub = stubFetch(base(() => { throw new Error('network'); }, authTest));
    try {
      assert.equal((await send())[0].releaseURL, '');
    } finally { stub.restore(); }
  }

  stub = stubFetch([
    ['chat.postMessage', { ok: true, ts: '1712345679.000100', channel: 'C0123ABCD' }],
    ['chat.getPermalink', { ok: false, error: 'internal_error' }],
    ['auth.test', { ok: true, url: 'https://studio.slack.com/' }],
  ]);
  try {
    const [reply] = await provider.comment('T0001', '1712345678.123456', undefined, TOKEN, textPost({ channel: 'C0123ABCD' }), integration);
    assert.equal(reply.releaseURL, 'https://studio.slack.com/archives/C0123ABCD/p1712345679000100');
  } finally { stub.restore(); }
});

test('Dribbble refreshes with its own endpoint and keys, never Pinterest', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { DRIBBBLE_CLIENT_ID: 'dribbble-client-fake', DRIBBBLE_CLIENT_SECRET: 'dribbble-secret-fake', PINTEREST_CLIENT_ID: 'pinterest-client-fake', PINTEREST_CLIENT_SECRET: 'pinterest-secret-fake' });
  const stub = stubFetch([
    ['dribbble.com/oauth/token', { access_token: 'new-access', token_type: 'bearer' }],
    ['api.dribbble.com/v2/user', { id: 42, name: 'Studio', avatar_url: 'https://cdn.dribbble.com/a.png', login: 'studio' }],
  ]);
  try {
    const details = await new DribbbleProvider().refreshToken('old-refresh');
    assert.equal(details.accessToken, 'new-access');
    assert.equal(details.username, 'studio');
    const [tokenCall] = stub.calls;
    assert.equal(tokenCall.href, 'https://dribbble.com/oauth/token');
    const body = new URLSearchParams(String(tokenCall.init.body));
    assert.equal(body.get('client_id'), 'dribbble-client-fake');
    assert.equal(body.get('client_secret'), 'dribbble-secret-fake');
    assert.equal(body.get('grant_type'), 'refresh_token');
    assert.doesNotMatch(JSON.stringify(stub.calls.map((call) => [call.href, String(call.init.body || ''), call.init.headers])), /pinterest/i);
  } finally {
    stub.restore();
    process.env = saved;
  }
});

test('a Facebook Page video reports Facebook\'s own permalink, made absolute', async () => {
  const provider = new FacebookProvider();
  const video = [{ id: 'post-1', message: 'Class tonight', media: [{ path: 'https://cdn.example.test/clip.mp4' }], settings: {} }];
  const run = async (routes) => {
    const stub = stubFetch(routes);
    try {
      return { result: (await provider.postNonStory('1111', TOKEN, video))[0], calls: stub.calls };
    } finally { stub.restore(); }
  };

  let { result, calls } = await run([['/1111/videos', { id: '987654321' }], ['/987654321?fields=permalink_url', { id: '987654321', permalink_url: '/studioanchor/videos/987654321/' }]]);
  assert.equal(result.releaseURL, 'https://www.facebook.com/studioanchor/videos/987654321/');
  assert.equal(result.postId, '987654321');
  assert.equal(calls.length, 2);

  ({ result } = await run([['/1111/videos', { id: '987654321' }], ['/987654321?fields=permalink_url', { permalink_url: '/reel/987654321/' }]]));
  assert.equal(result.releaseURL, 'https://www.facebook.com/reel/987654321/');

  ({ result, calls } = await run([['/1111/videos', { id: '987654321', permalink_url: '/1111/videos/987654321/' }]]));
  assert.equal(result.releaseURL, 'https://www.facebook.com/1111/videos/987654321/');
  assert.equal(calls.length, 1);

  ({ result } = await run([['/1111/videos', { id: '987654321' }], ['/987654321?fields=permalink_url', json({ error: { message: 'Unsupported get request', code: 100 } }, 400)]]));
  assert.equal(result.releaseURL, 'https://www.facebook.com/1111/videos/987654321/');
  assert.doesNotMatch(result.releaseURL, /\/reel\//);
});

test('Google Business sends an offer with its title and schedule and no button', async () => {
  const provider = new GmbProvider();
  const location = 'accounts/1/locations/2';
  const send = async (settings, answer) => {
    const stub = stubFetch([[`/v4/${location}/localPosts`, answer]]);
    try {
      const [result] = await provider.post(location, TOKEN, textPost(settings));
      return { result, body: JSON.parse(stub.calls[0].init.body) };
    } finally { stub.restore(); }
  };
  const searchUrl = 'https://local.google.com/place?id=123&use=posts&lpsid=456';
  const offer = { topicType: 'OFFER', eventTitle: '10% off December classes', eventStartDate: '2026-12-01', eventStartTime: '09:00', eventEndDate: '2026-12-31', eventEndTime: '18:30', offerCouponCode: 'DANCE10', offerTerms: 'New students only.', callToActionType: 'LEARN_MORE', callToActionUrl: 'https://studio.example.com/offer' };

  let { result, body } = await send(offer, { name: `${location}/localPosts/9`, searchUrl });
  assert.equal(body.topicType, 'OFFER');
  assert.deepEqual(body.event, {
    title: '10% off December classes',
    schedule: {
      startDate: { year: 2026, month: 12, day: 1 },
      endDate: { year: 2026, month: 12, day: 31 },
      startTime: { hours: 9, minutes: 0, seconds: 0, nanos: 0 },
      endTime: { hours: 18, minutes: 30, seconds: 0, nanos: 0 },
    },
  });
  assert.equal(body.offer.couponCode, 'DANCE10');
  assert.equal(body.callToAction, undefined);
  assert.equal(result.releaseURL, searchUrl);

  ({ result, body } = await send({ topicType: 'STANDARD', callToActionType: 'CALL' }, { name: `${location}/localPosts/10` }));
  assert.deepEqual(body.callToAction, { actionType: 'CALL' });
  assert.equal(result.releaseURL, '', 'the business page is not the post link');
  assert.equal(result.postId, `${location}/localPosts/10`);

  ({ body } = await send({ topicType: 'EVENT', eventTitle: 'Open night', eventStartDate: '2026-12-05', eventEndDate: '2026-12-05', callToActionType: 'BOOK', callToActionUrl: 'https://studio.example.com/book' }, { name: `${location}/localPosts/11`, searchUrl }));
  assert.deepEqual(body.callToAction, { actionType: 'BOOK', url: 'https://studio.example.com/book' });
  assert.equal(body.event.title, 'Open night');

  assert.equal(await provider.checkValidity([[]], { topicType: 'OFFER' }), 'Offer posts require an offer title');
  assert.equal(await provider.checkValidity([[]], offer), true);
});

test('Google Business settings accept CALL without a link, and errors name Google Business Profile', async () => {
  const dto = (value) => Object.assign(new GmbSettingsDto(), value);
  assert.deepEqual(await validate(dto({ topicType: 'STANDARD', callToActionType: 'CALL' })), []);
  assert.deepEqual(await validate(dto({ topicType: 'STANDARD', callToActionType: 'CALL', callToActionUrl: '' })), []);
  assert.equal((await validate(dto({ callToActionType: 'BOOK', callToActionUrl: 'not a link' }))).length, 1);
  assert.deepEqual(await validate(dto({ callToActionType: 'BOOK', callToActionUrl: 'https://studio.example.com/book' })), []);

  const error = new GmbProvider().handleErrors('Unauthorized');
  assert.equal(error.type, 'refresh-token');
  assert.match(error.value, /Google Business Profile/);
  assert.doesNotMatch(error.value, /YouTube/);
});

test('channel-controls advertises gmb-offer-schedule-v1', () => {
  assert.equal(GMB_OFFER_SCHEDULE_PROTOCOL, 'gmb-offer-schedule-v1');
  const source = fs.readFileSync('apps/backend/src/public-api/routes/v1/public.integrations.controller.ts', 'utf8');
  assert.match(source, /protocols: \[[^\]]*GMB_OFFER_SCHEDULE_PROTOCOL,[^\]]*\]/);
});

test('no profile or community page is reported as a post link', () => {
  const read = (name) => fs.readFileSync(`libraries/nestjs-libraries/src/integrations/social/${name}.provider.ts`, 'utf8');
  assert.doesNotMatch(read('instagram'), /releaseURL: `https:\/\/www\.instagram\.com\/\$\{integration\.profile\}`|\? `https:\/\/www\.instagram\.com\/\$\{integration\.profile\}`|return `https:\/\/www\.instagram\.com\/\$\{integration\.profile\}`/);
  assert.doesNotMatch(read('threads'), /`https:\/\/www\.threads\.net\/@\$\{integration\.profile\}`/);
  assert.doesNotMatch(read('reddit'), /releaseURL: `https:\/\/www\.reddit\.com\/r\/\$\{data\.armed\.sr\}`/);
  assert.doesNotMatch(read('tiktok.business'), /\? `https:\/\/www\.tiktok\.com\/@\$\{integration\.profile\}`/);
  assert.doesNotMatch(read('gmb'), /business\.google\.com\/locations/);
});
