const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('crypto');

process.env.POSTIZ_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64');
const enc = require('../libraries/nestjs-libraries/src/database/prisma/token.encryption.ts');
const rollback = require('../scripts/studioanchor-token-encryption.cjs');

const ACCESS = 'ya29.synthetic-access-token-0123456789';
const REFRESH = '1//synthetic-refresh-token-0123456789';

test('tokens are encrypted deterministically and read back exactly', () => {
  const a = enc.encryptToken(ACCESS);
  assert.ok(a.startsWith(enc.TOKEN_PREFIX));
  assert.ok(!a.includes('ya29'));
  assert.equal(enc.encryptToken(ACCESS), a, 'same token, same ciphertext (equality lookups keep working)');
  assert.notEqual(enc.encryptToken(REFRESH), a);
  assert.equal(enc.encryptToken(a), a, 'encrypting twice changes nothing');
  assert.equal(enc.decryptToken(a), ACCESS);
  assert.equal(enc.decryptToken(ACCESS), ACCESS, 'plain values from before the patch pass through');
  assert.equal(enc.decryptToken(enc.encryptToken('')), '');
  assert.equal(enc.decryptToken(enc.encryptToken('ü✓ token')), 'ü✓ token');
});

test('a damaged token or the wrong key fails loudly', () => {
  const a = enc.encryptToken(ACCESS);
  const flipped = a.slice(0, -2) + (a.endsWith('AA') ? 'AB' : 'AA');
  assert.throws(() => enc.decryptToken(flipped));
  assert.throws(() => enc.decryptToken(enc.TOKEN_PREFIX + 'abc'), /damaged/);
  const saved = process.env.POSTIZ_TOKEN_ENCRYPTION_KEY;
  try {
    process.env.POSTIZ_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    assert.throws(() => enc.decryptToken(a));
    delete process.env.POSTIZ_TOKEN_ENCRYPTION_KEY;
    assert.throws(() => enc.encryptToken(ACCESS), /not set/);
    process.env.POSTIZ_TOKEN_ENCRYPTION_KEY = Buffer.alloc(16).toString('base64');
    assert.throws(() => enc.encryptToken(ACCESS), /32 bytes/);
  } finally {
    process.env.POSTIZ_TOKEN_ENCRYPTION_KEY = saved;
  }
});

test('the plain-JS rollback script decrypts what the engine encrypts', () => {
  assert.equal(rollback.decrypt(enc.encryptToken(ACCESS)), ACCESS);
  assert.equal(rollback.decrypt(enc.encryptToken(REFRESH)), REFRESH);
  assert.equal(rollback.decrypt(null), null);
  assert.equal(rollback.decrypt(ACCESS), ACCESS);
});

test('writes to Integration are encrypted: create, update, upsert, updateMany, createMany, { set }', () => {
  const upsert = enc.encryptIntegrationArgs({
    where: { organizationId_internalId: { organizationId: 'o', internalId: 'i' } },
    create: { name: 'n', token: ACCESS, refreshToken: REFRESH },
    update: { token: { set: ACCESS }, refreshToken: '' },
  });
  assert.equal(enc.decryptToken(upsert.create.token), ACCESS);
  assert.equal(enc.decryptToken(upsert.create.refreshToken), REFRESH);
  assert.equal(enc.decryptToken(upsert.update.token.set), ACCESS);
  assert.ok(enc.isEncryptedToken(upsert.update.refreshToken), 'an empty refresh token is encrypted too');
  assert.equal(upsert.create.name, 'n');
  const many = enc.encryptIntegrationArgs({ data: [{ token: ACCESS }, { token: REFRESH, refreshToken: null }] });
  assert.ok(many.data.every((row) => enc.isEncryptedToken(row.token)));
  assert.equal(many.data[1].refreshToken, null);
  const update = enc.encryptIntegrationArgs({ where: { id: 'x' }, data: { refreshNeeded: false } });
  assert.deepEqual(update, { where: { id: 'x' }, data: { refreshNeeded: false } });
});

test('exact token filters still match; filters that cannot work on ciphertext are refused', () => {
  const where = enc.encryptIntegrationArgs({
    where: { id: { not: 'x' }, deletedAt: null, OR: [{ token: { in: [ACCESS, REFRESH] } }, { refreshToken: { in: [ACCESS] } }, { token: ACCESS }, { NOT: { token: { equals: REFRESH } } }] },
  }).where;
  assert.deepEqual(where.id, { not: 'x' });
  assert.deepEqual(where.OR[0].token.in, [enc.encryptToken(ACCESS), enc.encryptToken(REFRESH)]);
  assert.deepEqual(where.OR[1].refreshToken.in, [enc.encryptToken(ACCESS)]);
  assert.equal(where.OR[2].token, enc.encryptToken(ACCESS));
  assert.equal(where.OR[3].NOT.token.equals, enc.encryptToken(REFRESH));
  const startup = enc.encryptIntegrationArgs({ where: { token: { not: { startsWith: enc.TOKEN_PREFIX } }, refreshToken: { not: null } } }).where;
  assert.deepEqual(startup, { token: { not: { startsWith: enc.TOKEN_PREFIX } }, refreshToken: { not: null } });
  assert.throws(() => enc.encryptIntegrationArgs({ where: { token: { contains: 'ya29' } } }), /cannot work/);
  assert.throws(() => enc.encryptIntegrationArgs({ where: { token: { startsWith: 'ya29' } } }), /cannot work/);
});

test('results are decrypted wherever a token appears, including nested integrations', () => {
  const at = new Date();
  const result = enc.decryptResult([
    { id: 'p', createdAt: at, integration: { token: enc.encryptToken(ACCESS), refreshToken: enc.encryptToken(REFRESH), name: 'n' } },
    { id: 'q', integration: null, comments: [{ integration: { token: ACCESS } }] },
  ]);
  assert.equal(result[0].integration.token, ACCESS);
  assert.equal(result[0].integration.refreshToken, REFRESH);
  assert.equal(result[0].createdAt, at);
  assert.equal(result[1].comments[0].integration.token, ACCESS);
  assert.equal(enc.decryptResult(null), null);
  assert.equal(enc.decryptResult(3), 3);
});

test('the Prisma middleware encrypts Integration writes, decrypts every result and refuses nested writes', async () => {
  const middleware = enc.tokenEncryptionMiddleware();
  let seen;
  const out = await middleware({ model: 'Integration', action: 'update', args: { where: { id: 'i' }, data: { token: ACCESS } } }, async (params) => {
    seen = params.args;
    return { id: 'i', token: params.args.data.token };
  });
  assert.ok(enc.isEncryptedToken(seen.data.token));
  assert.equal(out.token, ACCESS);
  const posts = await middleware({ model: 'Post', action: 'findMany', args: { include: { integration: true } } }, async () => [{ integration: { token: enc.encryptToken(ACCESS) } }]);
  assert.equal(posts[0].integration.token, ACCESS);
  await assert.rejects(
    middleware({ model: 'Organization', action: 'update', args: { where: { id: 'o' }, data: { integrations: { create: { token: ACCESS } } } } }, async () => ({})),
    /bypass token encryption/
  );
  await middleware({ model: 'Post', action: 'create', args: { data: { integration: { connect: { id: 'i' } } } } }, async () => ({}));
});

const json = (value) => ({ metadata: { encoding: Buffer.from('json/plain') }, data: Buffer.from(JSON.stringify(value)) });

test('Temporal payloads carrying tokens are encrypted; others pass through untouched', async () => {
  const codec = new enc.TokenPayloadCodec();
  const withToken = json({ id: 'i', token: ACCESS, refreshToken: REFRESH });
  const refreshed = json({ accessToken: ACCESS, expiresIn: 3600 });
  const media = json({ id: 'm', path: '/uploads/a.mp4' });
  const empty = { metadata: { encoding: Buffer.from('binary/null') } };
  const [a, b, c, d] = await codec.encode([withToken, refreshed, media, empty]);
  for (const payload of [a, b]) {
    assert.equal(Buffer.from(payload.metadata.encoding).toString(), enc.PAYLOAD_ENCODING);
    assert.ok(!Buffer.from(payload.data).includes(Buffer.from('ya29')));
    assert.ok(!Buffer.from(payload.data).includes(Buffer.from('1//synthetic')));
  }
  assert.equal(c, media, 'a payload without tokens is not touched, so the API process can still read it');
  assert.equal(d, empty);
  const [da, db, dc, dd] = await codec.decode([a, b, c, d]);
  assert.deepEqual(JSON.parse(Buffer.from(da.data).toString()), { id: 'i', token: ACCESS, refreshToken: REFRESH });
  assert.equal(Buffer.from(da.metadata.encoding).toString(), 'json/plain');
  assert.deepEqual(JSON.parse(Buffer.from(db.data).toString()), { accessToken: ACCESS, expiresIn: 3600 });
  assert.equal(dc, media);
  assert.equal(dd.data, undefined);
  const [plainOld] = await codec.decode([withToken]);
  assert.equal(plainOld, withToken, 'history written before the patch still replays');
  const broken = { metadata: a.metadata, data: Buffer.from(a.data).fill(1, 40, 41) };
  await assert.rejects(codec.decode([broken]));
});
