#!/usr/bin/env node
// StudioAnchor token-encryption-v1: status and rollback helper.
//
//   node scripts/studioanchor-token-encryption.cjs status
//     Counts integration rows whose token / refreshToken are encrypted or plain.
//     Prints counts only, never a token.
//
//   node scripts/studioanchor-token-encryption.cjs decrypt-all --yes
//     Rollback only: rewrites every encrypted token as plain text so an image
//     without token-encryption-v1 can read it again. Stop the postiz service
//     first, or the running build encrypts them again on its next start.
//
// Needs DATABASE_URL and POSTIZ_TOKEN_ENCRYPTION_KEY. Plain JS on purpose, so
// it runs in any image; tests/token-encryption.test.cjs checks it decrypts
// exactly what the TypeScript module encrypts.
const { createDecipheriv, hkdfSync } = require('crypto');

const PREFIX = 'sa-enc:v1:';
const AAD = Buffer.from('studioanchor-integration-token-v1');

function decrypt(value, raw = process.env.POSTIZ_TOKEN_ENCRYPTION_KEY) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value;
  const master = Buffer.from(String(raw || '').trim(), 'base64');
  if (master.length !== 32) throw new Error('POSTIZ_TOKEN_ENCRYPTION_KEY must be 32 bytes, base64.');
  const key = Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'sa-token-enc-v1', 32));
  const data = Buffer.from(value.slice(PREFIX.length), 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(AAD);
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

async function main() {
  const [command, flag] = process.argv.slice(2);
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    if (command === 'status') {
      const [row] = await prisma.$queryRawUnsafe(
        `SELECT count(*) FILTER (WHERE "token" LIKE '${PREFIX}%')::int AS token_encrypted,
                count(*) FILTER (WHERE "token" NOT LIKE '${PREFIX}%')::int AS token_plain,
                count(*) FILTER (WHERE "refreshToken" LIKE '${PREFIX}%')::int AS refresh_encrypted,
                count(*) FILTER (WHERE "refreshToken" IS NOT NULL AND "refreshToken" NOT LIKE '${PREFIX}%')::int AS refresh_plain
           FROM "Integration"`
      );
      console.log(JSON.stringify(row));
      return;
    }
    if (command === 'decrypt-all' && flag === '--yes') {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT "id", "token", "refreshToken" FROM "Integration" WHERE "token" LIKE '${PREFIX}%' OR "refreshToken" LIKE '${PREFIX}%'`
      );
      let changed = 0;
      for (const row of rows) {
        await prisma.$executeRawUnsafe(
          'UPDATE "Integration" SET "token" = $1, "refreshToken" = $2 WHERE "id" = $3 AND "token" = $4 AND "refreshToken" IS NOT DISTINCT FROM $5',
          decrypt(row.token), decrypt(row.refreshToken), row.id, row.token, row.refreshToken
        );
        changed++;
      }
      console.log(JSON.stringify({ decrypted: changed }));
      return;
    }
    console.error('Usage: status | decrypt-all --yes');
    process.exitCode = 2;
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = { decrypt };
if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'failed');
    process.exitCode = 1;
  });
}
