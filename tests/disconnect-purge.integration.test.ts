import 'reflect-metadata';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { IntegrationRepository } from '../libraries/nestjs-libraries/src/database/prisma/integrations/integration.repository';
import { UsersService } from '../libraries/nestjs-libraries/src/database/prisma/users/users.service';
import { UsersRepository } from '../libraries/nestjs-libraries/src/database/prisma/users/users.repository';
import { OrganizationRepository } from '../libraries/nestjs-libraries/src/database/prisma/organizations/organization.repository';
import {
  PURGED_INTEGRATION_NAME,
  isPurgedIntegration,
} from '../libraries/nestjs-libraries/src/integrations/disconnect.purge';
import { purgeDeletedIntegrations } from '../scripts/studioanchor/purge-deleted-integrations';

// Refuse every non-disposable database; there are no production credentials here.
assert.match(
  process.env.DATABASE_URL || '',
  /^postgresql:\/\/[^@]+@127\.0\.0\.1:\d+\/postgres\?schema=purge_proof$/
);
const db = new PrismaClient();
const model = { model: db } as never;
const repository = new IntegrationRepository(model, model, model, model, model, model, model, model);
const org = `purge-proof-${randomUUID()}`;

after(() => db.$disconnect());

async function seed(internalId: string, deletedAt: Date | null = null, providerIdentifier = 'linkedin', organizationId = org) {
  return db.integration.create({
    data: {
      organizationId,
      internalId,
      rootInternalId: internalId,
      name: 'Synthetic Studio',
      picture: 'https://cdn.example/avatar.png',
      providerIdentifier,
      type: 'social',
      token: `access-${randomUUID()}`,
      refreshToken: `refresh-${randomUUID()}`,
      tokenExpiration: new Date(Date.now() + 86400000),
      profile: 'synthetic-handle',
      customInstanceDetails: 'encrypted-instance-details',
      additionalSettings: '[{"title":"Verified","value":true}]',
      deletedAt,
    },
  });
}

test.before(async () => {
  await db.organization.create({ data: { id: org, name: 'Purge proof' } });
});

test('account deletion invokes the YouTube erasure path before removing owner identity, and keeps a separate workspace intact', async () => {
  const owner = await db.user.create({ data: { email: `synthetic-${randomUUID()}@example.invalid`, providerName: 'LOCAL', timezone: 0 } });
  const organization = await db.organization.create({ data: { name: 'Deletion proof', users: { create: { userId: owner.id, role: 'SUPERADMIN' } } } });
  const channel = await seed(`youtube-${randomUUID()}`, null, 'youtube', organization.id);
  const unrelated = await seed(`youtube-${randomUUID()}`, null, 'youtube');
  const post = await db.post.create({ data: { organizationId: organization.id, integrationId: channel.id, group: randomUUID(), publishDate: new Date(), content: 'Synthetic author content', state: 'PUBLISHED', releaseId: 'private-video-identifier', releaseURL: 'https://youtube.example/video' } });
  const notification = await db.notifications.create({ data: { organizationId: organization.id, content: 'Published at https://youtube.example/video' } });
  const unrelatedNotification = await db.notifications.create({ data: { organizationId: org, content: 'Published at https://youtube.example/video' } });
  const service = new UsersService(new UsersRepository(model, model), new OrganizationRepository(model, model, model), repository, null as never);
  await service.deleteAccount(owner.id);
  assert.ok((await db.user.findUniqueOrThrow({ where: { id: owner.id } })).deletedAt);
  assert.ok((await db.organization.findUniqueOrThrow({ where: { id: organization.id } })).deletedAt);
  const pending = (await repository.pendingYoutubeErasures()).find(row => row.id === channel.id);
  assert.ok(pending);
  assert.equal(pending.internalId, 'pending-youtube-erasure:' + channel.id);
  const savedPost = await db.post.findUniqueOrThrow({ where: { id: post.id } });
  assert.ok(savedPost.deletedAt);
  assert.equal(savedPost.releaseId, null);
  assert.equal(savedPost.releaseURL, null);
  assert.equal(await db.notifications.findUnique({ where: { id: notification.id } }), null);
  assert.ok(await db.notifications.findUnique({ where: { id: unrelatedNotification.id } }));
  assert.equal(await repository.clearPendingYoutubeCredentials(pending), true);
  assert.equal(await repository.completeYoutubeErasure(pending), true);
  const complete = await db.integration.findUniqueOrThrow({ where: { id: channel.id } });
  assert.equal(complete.internalId, 'erased-youtube:' + channel.id);
  assert.ok(isPurgedIntegration(complete));
  assert.deepEqual(await db.integration.findUniqueOrThrow({ where: { id: unrelated.id } }), unrelated);
});

test('a deleted channel keeps no token, refresh token or identifying field, and its post is untouched', async () => {
  const channel = await seed(`acct-${randomUUID()}`);
  const post = await db.post.create({
    data: {
      organizationId: org,
      integrationId: channel.id,
      publishDate: new Date(Date.now() + 86400000),
      content: 'Synthetic post stays',
      group: randomUUID(),
      state: 'DRAFT',
      dispatchControl: 'STOPPED',
    },
  });
  await repository.deleteChannel(org, channel.id);
  const stored = await db.integration.findUniqueOrThrow({ where: { id: channel.id } });
  assert.ok(stored.deletedAt);
  assert.equal(stored.token, '');
  assert.equal(stored.refreshToken, null);
  assert.equal(stored.tokenExpiration, null);
  assert.equal(stored.name, PURGED_INTEGRATION_NAME);
  assert.equal(stored.picture, null);
  assert.equal(stored.profile, null);
  assert.equal(stored.customInstanceDetails, null);
  assert.equal(stored.internalId, channel.internalId);
  assert.ok(isPurgedIntegration(stored));
  const after = await db.post.findUniqueOrThrow({ where: { id: post.id } });
  assert.deepEqual(after, post);
});

test('reconnecting the same account revives the row with fresh tokens and its name', async () => {
  const internalId = `acct-${randomUUID()}`;
  const channel = await seed(internalId);
  await repository.deleteChannel(org, channel.id);
  const revived = await repository.createOrUpdateIntegration(undefined, false, org, 'Synthetic Studio', undefined, 'social', internalId, 'linkedin', 'new-access', 'new-refresh', 3600, 'synthetic-handle');
  assert.equal(revived.id, channel.id);
  assert.equal(revived.deletedAt, null);
  assert.equal(revived.token, 'new-access');
  assert.equal(revived.name, 'Synthetic Studio');
});

test('the one-off purge clears pre-patch deletions once and leaves live channels', async () => {
  const old = await seed(`acct-${randomUUID()}`, new Date('2026-10-01T00:00:00Z'));
  const live = await seed(`acct-${randomUUID()}`);
  const dry = await purgeDeletedIntegrations(db, { execute: false }, () => undefined);
  assert.ok(dry.planned >= 1);
  const now = Date.now();
  const stat = () => ({ isFile: () => true, size: 1, mtimeMs: now - 1000 });
  const done = await purgeDeletedIntegrations(db, { execute: true, backup: '/synthetic.sql.gz', approve: dry.digest, approvedBy: 'Synthetic operator' }, () => undefined, now, stat);
  assert.equal(done.purged, dry.planned);
  assert.ok(isPurgedIntegration(await db.integration.findUniqueOrThrow({ where: { id: old.id } })));
  assert.equal((await db.integration.findUniqueOrThrow({ where: { id: live.id } })).token, live.token);
  assert.equal((await purgeDeletedIntegrations(db, { execute: false }, () => undefined)).planned, 0);
});

test('YouTube erasure fences the old grant, erases provider fields, and leaves sibling author data alone', async () => {
  const internalId = `youtube-${randomUUID()}`;
  const channel = await seed(internalId, null, 'youtube');
  const other = await seed(`linkedin-${randomUUID()}`);
  const group = randomUUID();
  const post = await db.post.create({ data: {
    organizationId: org, integrationId: channel.id, group, publishDate: new Date(),
    content: 'Author content', releaseId: 'old-video-id', releaseURL: 'https://youtube.example/watch', state: 'PUBLISHED', error: 'provider-data',
  } });
  const sibling = await db.post.create({ data: {
    organizationId: org, integrationId: other.id, group, publishDate: new Date(),
    content: 'Other platform content', state: 'PUBLISHED', releaseURL: 'https://other.example/post',
  } });
  await db.errors.create({ data: { organizationId: org, platform: 'youtube', postId: post.id, message: 'provider data', body: '{}' } });
  const pending = await repository.beginYoutubeErasure(org, channel.id);
  assert.ok(pending?.deletedAt);
  assert.equal(pending.internalId, 'pending-youtube-erasure:' + channel.id);
  assert.equal(pending.youtubeErasureChannelId, internalId);
  assert.equal(pending.token, channel.token, 'revocation material is retained until confirmed');
  const erased = await db.post.findUniqueOrThrow({ where: { id: post.id } });
  assert.equal(erased.releaseId, null);
  assert.equal(erased.releaseURL, null);
  assert.equal(erased.error, null);
  assert.equal(erased.content, post.content);
  assert.equal(await db.errors.count({ where: { postId: post.id } }), 0);
  assert.deepEqual(await db.post.findUniqueOrThrow({ where: { id: sibling.id } }), sibling);
  assert.equal(await repository.saveYoutubeRefreshedGrant(channel, 'late-access', 'late-refresh', 100), false);

  const replacement = await repository.createOrUpdateIntegration(undefined, false, org, 'New consent', undefined, 'social', internalId, 'youtube', 'new-access', 'new-refresh', 3600);
  assert.notEqual(replacement.id, channel.id);
  assert.equal(await repository.clearPendingYoutubeCredentials(pending), true);
  assert.equal(await repository.completeYoutubeErasure(pending), true);
  const final = await db.integration.findUniqueOrThrow({ where: { id: channel.id } });
  assert.equal(final.internalId, 'erased-youtube:' + channel.id);
  assert.equal(final.rootInternalId, null);
  assert.equal(final.youtubeErasureChannelId, null);
  assert.ok(isPurgedIntegration(final));
  assert.equal((await db.integration.findUniqueOrThrow({ where: { id: replacement.id } })).token, 'new-access');
});
