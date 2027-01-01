const assert = require('node:assert/strict');
const test = require('node:test');
const { sameChannel, buildPlan, executePlan } = require('../scripts/studioanchor/erase-retired-youtube-duplicates.cjs');

const retired = { id: 'retired', organizationId: 'workspace-a', internalId: 'channel-a', rootInternalId: 'channel-a', deletedAt: new Date(1), updatedAt: new Date(2) };
const active = { id: 'active', organizationId: 'workspace-a', internalId: 'channel-a', rootInternalId: 'channel-a', deletedAt: null };

function fixture({ activeRows = [active], linked = 0, workflows = [], updated = 1 } = {}) {
  const changes = [];
  const historyRemovals = [];
  const db = {
    integration: {
      findMany: async ({ where }) => where.deletedAt === null ? activeRows : [retired],
      updateMany: async (change) => { changes.push(change); return { count: updated }; },
    },
    post: { count: async () => linked },
    plugs: { count: async () => 0 }, exisingPlugData: { count: async () => 0 },
    integrationsWebhooks: { count: async () => 0 }, orderItems: { count: async () => 0 },
    $transaction: async (run) => run(db),
  };
  const temporal = { list: async () => workflows, removeClosed: async (execution) => historyRemovals.push(execution) };
  return { db, temporal, changes, historyRemovals };
}

test('a retired channel only matches live consent in the same workspace', () => {
  assert.equal(sameChannel(retired, active), true);
  assert.equal(sameChannel(retired, { ...active, organizationId: 'workspace-b' }), false);
  assert.equal(sameChannel(retired, { ...active, internalId: 'other', rootInternalId: 'other' }), false);
});

test('linked records, absent consent, or running refresh block erasure', async () => {
  for (const args of [{ linked: 1 }, { activeRows: [] }, { workflows: [{ workflowId: 'refresh_retired', runId: 'run', running: true }] }]) {
    const f = fixture(args);
    const plan = await buildPlan(f.db, f.temporal);
    assert.equal(plan.eligible.length, 0);
    assert.equal(plan.blocked, 1);
    await assert.rejects(executePlan({ ...f, plan, approvedDigest: plan.digest, purgeData: {} }), /blocked/);
    assert.equal(f.changes.length, 0);
  }
});

test('approved duplicate erasure removes only its closed workflow and retired record identity', async () => {
  const closed = { workflowId: 'refresh_retired', runId: 'history', running: false };
  const f = fixture({ workflows: [closed] });
  const plan = await buildPlan(f.db, f.temporal);
  await assert.rejects(executePlan({ ...f, plan, approvedDigest: 'wrong', purgeData: {} }), /scope changed/);
  assert.equal(f.historyRemovals.length, 0);
  const result = await executePlan({ ...f, plan, approvedDigest: plan.digest, purgeData: { token: '', refreshToken: null } });
  assert.equal(result, 1);
  assert.deepEqual(f.historyRemovals, [closed]);
  assert.equal(f.changes[0].where.id, retired.id);
  assert.equal(f.changes[0].where.organizationId, retired.organizationId);
  assert.equal(f.changes[0].where.deletedAt, retired.deletedAt);
  assert.equal(f.changes[0].data.internalId, 'erased-youtube:retired');
  assert.equal(f.changes[0].data.rootInternalId, null);
  assert.equal(f.changes[0].data.refreshToken, null);
});
