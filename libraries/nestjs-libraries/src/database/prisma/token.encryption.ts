// StudioAnchor token-encryption-v1.
//
// Integration.token and Integration.refreshToken are encrypted at rest with
// AES-256-GCM under POSTIZ_TOKEN_ENCRYPTION_KEY (32 random bytes, base64).
// Every read and write goes through PrismaService, so a Prisma middleware
// encrypts on the way in and decrypts on the way out; the rest of the engine
// still sees plain tokens in memory.
//
// The IV is an HMAC of the plaintext, so the same token always encrypts to the
// same value. That keeps equality lookups working (disconnect-purge's
// isTokenShared asks "does another channel hold this token?"). It reveals only
// that two rows hold the same token, which those lookups need anyway.
//
// The same key also encrypts Temporal payloads that carry tokens (activity
// results such as an integration row or a refreshed access token), so the
// workflow history in Temporal's database holds no plain tokens either.
//
// Plain values written before this patch are still read as they are; the
// startup pass in PrismaService encrypts them.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
} from 'crypto';

export const TOKEN_PREFIX = 'sa-enc:v1:';
export const TOKEN_FIELDS = ['token', 'refreshToken'] as const;
const FIELDS = new Set<string>(TOKEN_FIELDS);
const AAD = Buffer.from('studioanchor-integration-token-v1');

type Keys = { enc: Buffer; iv: Buffer; payload: Buffer };
let cached: { raw: string; keys: Keys } | null = null;

export function tokenEncryptionConfigured(
  raw = process.env.POSTIZ_TOKEN_ENCRYPTION_KEY
): boolean {
  return Boolean(raw && raw.trim());
}

function keys(raw = process.env.POSTIZ_TOKEN_ENCRYPTION_KEY): Keys {
  if (!raw || !raw.trim()) {
    throw new Error(
      'POSTIZ_TOKEN_ENCRYPTION_KEY is not set, so integration tokens cannot be encrypted or read.'
    );
  }
  if (cached?.raw === raw) {
    return cached.keys;
  }
  const master = Buffer.from(raw.trim(), 'base64');
  if (master.length !== 32) {
    throw new Error('POSTIZ_TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded.');
  }
  const derive = (info: string) =>
    Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
  const derived = {
    enc: derive('sa-token-enc-v1'),
    iv: derive('sa-token-iv-v1'),
    payload: derive('sa-temporal-payload-v1'),
  };
  cached = { raw, keys: derived };
  return derived;
}

export function isEncryptedToken(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(TOKEN_PREFIX);
}

export function encryptToken(value: string): string {
  if (isEncryptedToken(value)) {
    return value;
  }
  const k = keys();
  const iv = createHmac('sha256', k.iv).update(value, 'utf8').digest().subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', k.enc, iv);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return TOKEN_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

export function decryptToken(value: string): string {
  if (!isEncryptedToken(value)) {
    return value;
  }
  const raw = Buffer.from(value.slice(TOKEN_PREFIX.length), 'base64url');
  if (raw.length < 28) {
    throw new Error('An encrypted integration token is damaged.');
  }
  const decipher = createDecipheriv('aes-256-gcm', keys().enc, raw.subarray(0, 12));
  decipher.setAAD(AAD);
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

// ---- Prisma -------------------------------------------------------------

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value &&
  typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

/** A value written to a token column: a string, or Prisma's { set: string }. */
function encryptWrite(value: unknown): unknown {
  if (typeof value === 'string') {
    return encryptToken(value);
  }
  if (isPlainObject(value) && typeof value.set === 'string') {
    return { ...value, set: encryptToken(value.set) };
  }
  return value;
}

function encryptData(data: unknown): unknown {
  if (Array.isArray(data)) {
    return data.map(encryptData);
  }
  if (!isPlainObject(data)) {
    return data;
  }
  const out: Record<string, unknown> = { ...data };
  for (const field of TOKEN_FIELDS) {
    if (field in out) {
      out[field] = encryptWrite(out[field]);
    }
  }
  return out;
}

/**
 * A filter on a token column. Only exact matches can work on ciphertext, so
 * equals / in / notIn / not are encrypted; anything else (startsWith, contains)
 * is refused rather than silently matching nothing, except a startsWith on the
 * prefix itself, which the startup pass uses to find plain rows.
 */
function encryptFilter(value: unknown): unknown {
  if (typeof value === 'string') {
    return encryptToken(value);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'equals') {
      out[key] = typeof inner === 'string' ? encryptToken(inner) : inner;
    } else if (key === 'in' || key === 'notIn') {
      out[key] = Array.isArray(inner)
        ? inner.map((item) => (typeof item === 'string' ? encryptToken(item) : item))
        : inner;
    } else if (key === 'not') {
      out[key] = encryptFilter(inner);
    } else if (key === 'startsWith' && inner === TOKEN_PREFIX) {
      out[key] = inner;
    } else if (key === 'mode') {
      out[key] = inner;
    } else {
      throw new Error(
        `Integration tokens are encrypted; a "${key}" filter on a token cannot work.`
      );
    }
  }
  return out;
}

function encryptWhere(where: unknown): unknown {
  if (Array.isArray(where)) {
    return where.map(encryptWhere);
  }
  if (!isPlainObject(where)) {
    return where;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(where)) {
    if (FIELDS.has(key)) {
      out[key] = encryptFilter(value);
    } else if (key === 'AND' || key === 'OR' || key === 'NOT') {
      out[key] = encryptWhere(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function encryptIntegrationArgs(args: any): any {
  if (!isPlainObject(args)) {
    return args;
  }
  const out: Record<string, any> = { ...args };
  if ('where' in out) out.where = encryptWhere(out.where);
  if ('data' in out) out.data = encryptData(out.data);
  if ('create' in out) out.create = encryptData(out.create);
  if ('update' in out) out.update = encryptData(out.update);
  return out;
}

/** Decrypts every token/refreshToken field anywhere in a query result. */
export function decryptResult<T>(value: T): T {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = decryptResult(value[i]);
    }
    return value;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const [key, inner] of Object.entries(record)) {
    if (FIELDS.has(key) && isEncryptedToken(inner)) {
      record[key] = decryptToken(inner);
    } else if (inner && typeof inner === 'object') {
      record[key] = decryptResult(inner);
    }
  }
  return value;
}

/** Nested writes into Integration from another model are not used by the engine; refuse them so none slips past. */
function refuseNestedIntegrationWrite(args: any) {
  const seen = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(seen);
    if (!isPlainObject(node)) return false;
    return Object.entries(node).some(([key, inner]) =>
      ((key === 'integration' || key === 'integrations') &&
        isPlainObject(inner) &&
        ['create', 'createMany', 'update', 'updateMany', 'upsert', 'connectOrCreate'].some((op) => op in inner)) ||
      seen(inner)
    );
  };
  if (seen(args?.data) || seen(args?.create) || seen(args?.update)) {
    throw new Error('Nested writes into Integration would bypass token encryption.');
  }
}

export function tokenEncryptionMiddleware() {
  return async (params: any, next: (params: any) => Promise<any>) => {
    if (params.model === 'Integration') {
      params.args = encryptIntegrationArgs(params.args);
    } else if (params.args) {
      refuseNestedIntegrationWrite(params.args);
    }
    return decryptResult(await next(params));
  };
}

// ---- Temporal -------------------------------------------------------------

export const PAYLOAD_ENCODING = 'binary/sa-encrypted-v1';
const PAYLOAD_AAD = Buffer.from('studioanchor-temporal-payload-v1');
const TOKEN_MARKERS = ['"token"', '"refreshToken"', '"accessToken"', '"access_token"', '"refresh_token"'].map((marker) =>
  Buffer.from(marker)
);

type Payload = { metadata?: Record<string, Uint8Array> | null; data?: Uint8Array | null };

function carriesToken(payload: Payload): boolean {
  const data = payload.data ? Buffer.from(payload.data) : null;
  return !!data && TOKEN_MARKERS.some((marker) => data.includes(marker));
}

/**
 * Temporal payload codec. A payload that carries a token field is encrypted
 * whole (metadata and data); anything else passes through untouched, so the
 * API process, which has no codec, can still read workflow results such as
 * processed media. Decoding passes through payloads it did not encode, so
 * history written before this patch still replays.
 */
export class TokenPayloadCodec {
  async encode(payloads: Payload[]): Promise<Payload[]> {
    if (!tokenEncryptionConfigured()) {
      return payloads;
    }
    return payloads.map((payload) => {
      if (!carriesToken(payload)) {
        return payload;
      }
      const k = keys();
      const plain = Buffer.from(
        JSON.stringify({
          metadata: Object.fromEntries(
            Object.entries(payload.metadata || {}).map(([key, value]) => [key, Buffer.from(value).toString('base64')])
          ),
          data: payload.data ? Buffer.from(payload.data).toString('base64') : null,
        })
      );
      const iv = createHmac('sha256', k.payload).update(plain).digest().subarray(0, 12);
      const cipher = createCipheriv('aes-256-gcm', k.payload, iv);
      cipher.setAAD(PAYLOAD_AAD);
      const body = Buffer.concat([cipher.update(plain), cipher.final()]);
      return {
        metadata: { encoding: Buffer.from(PAYLOAD_ENCODING) },
        data: Buffer.concat([iv, cipher.getAuthTag(), body]),
      };
    });
  }

  async decode(payloads: Payload[]): Promise<Payload[]> {
    return payloads.map((payload) => {
      const encoding = payload.metadata?.encoding ? Buffer.from(payload.metadata.encoding).toString() : '';
      if (encoding !== PAYLOAD_ENCODING) {
        return payload;
      }
      const raw = Buffer.from(payload.data || []);
      const decipher = createDecipheriv('aes-256-gcm', keys().payload, raw.subarray(0, 12));
      decipher.setAAD(PAYLOAD_AAD);
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString());
      return {
        metadata: Object.fromEntries(
          Object.entries(plain.metadata as Record<string, string>).map(([key, value]) => [key, Buffer.from(value, 'base64')])
        ),
        data: plain.data === null ? null : Buffer.from(plain.data, 'base64'),
      };
    });
  }
}
