// Removes legacy, already-disconnected YouTube duplicates only when the same
// workspace still has an authorized connection for the same channel. It never
// revokes that live Google grant or removes user-authored posts.
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');

const RETIRED_PREFIX = 'erased-youtube:';
const relationModels = ['post', 'plugs', 'exisingPlugData', 'integrationsWebhooks', 'orderItems'];
const selection = {
  id: true, organizationId: true, internalId: true, rootInternalId: true,
  deletedAt: true, updatedAt: true,
};

function sameChannel(retired, active) {
  if (retired.organizationId !== active.organizationId) return false;
  const identities = [retired.internalId, retired.rootInternalId].filter(Boolean);
  return identities.some((identity) => identity === active.internalId || identity === active.rootInternalId);
}

function planDigest(rows) {
  const scope = rows.map(({ row, workflows }) => ({
    id: row.id,
    updatedAt: row.updatedAt,
    workflows: workflows.map(({ workflowId, runId }) => [workflowId, runId]).sort(),
  })).sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

async function buildPlan(db, temporal) {
  const retired = await db.integration.findMany({
    where: { providerIdentifier: 'youtube', deletedAt: { not: null }, internalId: { not: { startsWith: RETIRED_PREFIX } } },
    select: selection,
  });
  const active = await db.integration.findMany({
    where: { providerIdentifier: 'youtube', deletedAt: null }, select: selection,
  });
  const eligible = [];
  let blocked = 0;
  for (const row of retired) {
    if (!active.some((candidate) => sameChannel(row, candidate)) || !/^[A-Za-z0-9_-]+$/.test(row.id)) {
      blocked++;
      continue;
    }
    const linked = await Promise.all(relationModels.map((model) =>
      db[model].count({ where: { integrationId: row.id } })
    ));
    if (linked.some(Boolean)) {
      blocked++;
      continue;
    }
    const workflows = await temporal.list(`refresh_${row.id}`);
    if (workflows.some((execution) => execution.running)) {
      blocked++;
      continue;
    }
    eligible.push({ row, workflows });
  }
  return { eligible, blocked, digest: planDigest(eligible) };
}

async function executePlan({ db, temporal, plan, approvedDigest, purgeData }) {
  if (approvedDigest !== plan.digest || plan.blocked) throw Error('Erasure scope changed or contains blocked records');
  // Histories are removed first so old refresh credentials cannot survive a
  // successful local purge. An active consent for this channel is untouched.
  for (const item of plan.eligible) {
    for (const execution of item.workflows) await temporal.removeClosed(execution);
  }

  const count = await db.$transaction(async (tx) => {
    let updated = 0;
    for (const { row } of plan.eligible) {
      const active = await tx.integration.findMany({
        where: { providerIdentifier: 'youtube', deletedAt: null, organizationId: row.organizationId }, select: selection,
      });
      if (!active.some((candidate) => sameChannel(row, candidate))) throw Error('Live consent changed during erasure');
      for (const model of relationModels) {
        if (await tx[model].count({ where: { integrationId: row.id } })) throw Error('Linked records appeared during erasure');
      }
      const result = await tx.integration.updateMany({
        where: { id: row.id, organizationId: row.organizationId, providerIdentifier: 'youtube', deletedAt: row.deletedAt, updatedAt: row.updatedAt },
        data: { ...purgeData, internalId: RETIRED_PREFIX + row.id, rootInternalId: null, disabled: true, refreshNeeded: false, inBetweenSteps: false },
      });
      if (result.count !== 1) throw Error('Retired integration changed during erasure');
      updated++;
    }
    return updated;
  }, { isolationLevel: 'Serializable' });
  return count;
}

async function main() {
  const appRequire = createRequire(path.join(process.cwd(), 'package.json'));
  const { PrismaClient } = appRequire('@prisma/client');
  const { Client, Connection } = appRequire('@temporalio/client');
  const { tokenEncryptionMiddleware } = appRequire('./libraries/nestjs-libraries/src/database/prisma/token.encryption.ts');
  const { purgedIntegrationData } = appRequire('./libraries/nestjs-libraries/src/integrations/disconnect.purge.ts');
  const db = new PrismaClient();
  db.$use(tokenEncryptionMiddleware());
  const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS || 'localhost:7233' });
  const client = new Client({ connection, namespace });
  const temporal = {
    async list(workflowId) {
      const executions = [];
      for await (const execution of client.workflow.list({ query: `WorkflowId = "${workflowId}"` })) {
        if (execution.workflowId !== workflowId) throw Error('Unexpected workflow returned');
        executions.push({ workflowId, runId: execution.runId, running: execution.status.name.toUpperCase() === 'RUNNING' });
      }
      return executions;
    },
    async removeClosed(execution) {
      const description = await client.workflow.getHandle(execution.workflowId, execution.runId).describe();
      if (description.status.name.toUpperCase() === 'RUNNING') throw Error('Refresh workflow still running');
      await connection.workflowService.deleteWorkflowExecution({ namespace, workflowExecution: { workflowId: execution.workflowId, runId: execution.runId } });
    },
  };

  try {
    const plan = await buildPlan(db, temporal);
    const result = { eligible: plan.eligible.length, blocked: plan.blocked, closedRefreshHistories: plan.eligible.reduce((count, item) => count + item.workflows.length, 0), digest: plan.digest };
    const execute = process.argv.find((arg) => arg.startsWith('--execute='));
    if (execute) {
      result.erased = await executePlan({ db, temporal, plan, approvedDigest: execute.slice('--execute='.length), purgeData: purgedIntegrationData() });
    }
    console.log(JSON.stringify(result));
  } finally {
    await db.$disconnect();
    await connection.close();
  }
}

module.exports = { sameChannel, buildPlan, executePlan };
if (require.main === module || process.argv[1] === '-') main().catch(() => {
  // Provider identifiers and credential-bearing errors must never be printed.
  console.error('Retired YouTube erasure could not be completed');
  process.exitCode = 1;
});
