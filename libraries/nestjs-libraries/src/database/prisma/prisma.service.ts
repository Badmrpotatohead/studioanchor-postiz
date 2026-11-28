import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  TOKEN_PREFIX,
  encryptToken,
  isEncryptedToken,
  tokenEncryptionMiddleware,
} from '@gitroom/nestjs-libraries/database/prisma/token.encryption';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({
      log: [
        {
          emit: 'event',
          level: 'query',
        },
      ],
    });
    // token-encryption-v1: integration tokens are encrypted at rest.
    this.$use(tokenEncryptionMiddleware());
  }
  async onModuleInit() {
    await this.$connect();
    await this.encryptPlainTokens();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  /**
   * token-encryption-v1: rows saved before encryption (or by an older build)
   * hold plain tokens. Rewrite them once; the middleware encrypts the values.
   * Re-running is harmless: encryption is deterministic and idempotent.
   */
  private async encryptPlainTokens() {
    const rows = await this.integration.findMany({
      where: {
        OR: [
          { token: { not: { startsWith: TOKEN_PREFIX } } },
          {
            AND: [
              { refreshToken: { not: null } },
              { refreshToken: { not: { startsWith: TOKEN_PREFIX } } },
            ],
          },
        ],
      },
      select: { id: true, token: true, refreshToken: true },
    });
    // Raw, guarded updates: each column changes only if it still holds the
    // plain value read above, so a token refreshed meanwhile is never undone.
    for (const row of rows) {
      if (!isEncryptedToken(row.token)) {
        await this.$executeRaw`UPDATE "Integration" SET "token" = ${encryptToken(row.token)} WHERE "id" = ${row.id} AND "token" = ${row.token}`;
      }
      if (row.refreshToken !== null && !isEncryptedToken(row.refreshToken)) {
        await this.$executeRaw`UPDATE "Integration" SET "refreshToken" = ${encryptToken(row.refreshToken)} WHERE "id" = ${row.id} AND "refreshToken" = ${row.refreshToken}`;
      }
    }
  }
}

@Injectable()
export class PrismaRepository<T extends keyof PrismaService> {
  public model: Pick<PrismaService, T>;
  constructor(private _prismaService: PrismaService) {
    this.model = this._prismaService;
  }
}

@Injectable()
export class PrismaTransaction {
  public model: Pick<PrismaService, '$transaction'>;
  constructor(private _prismaService: PrismaService) {
    this.model = this._prismaService;
  }
}
