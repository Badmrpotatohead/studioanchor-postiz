// post-delete-v1 (StudioAnchor): remove a post the engine published from the
// network it was published to. A provider opts in by implementing
// `deletePost`; the public API advertises the protocol plus the providers that
// implement it, so a client never offers deletion a network can't do.
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

export const POST_DELETE_PROTOCOL = 'post-delete-v1';

/** 'gone': the network says the post no longer exists (deleted earlier). */
export type PostDeleteOutcome = 'deleted' | 'gone';

/** The network refused the delete; `message` is its own reason, trimmed. */
export class PostDeleteRefused extends Error {
  constructor(public network: string, message: string) {
    super(trimMessage(message) || 'The network refused the delete.');
  }
}

const MAX_MESSAGE = 300;

function trimMessage(message: string) {
  const plain = String(message || '').replace(/\s+/g, ' ').trim();
  return plain.length > MAX_MESSAGE ? `${plain.slice(0, MAX_MESSAGE)}…` : plain;
}

/** The human-readable reason inside a network's error body, if any. */
export function networkMessage(body: string): string {
  try {
    const json = JSON.parse(body);
    const candidates = [
      json?.error?.message,
      json?.error_description,
      typeof json?.error === 'string' ? json.error : undefined,
      json?.message,
      json?.detail,
      json?.title,
      Array.isArray(json?.errors) ? json.errors[0]?.message : undefined,
    ];
    const found = candidates.find((value) => typeof value === 'string' && value.trim());
    if (found) return trimMessage(found);
  } catch {
    // not JSON
  }
  return trimMessage(body.replace(/<[^>]*>/g, ' '));
}

export type DeleteClassifier = (
  status: number,
  body: string
) => 'gone' | 'refresh' | undefined;

/** Meta Graph: 190 is an expired or revoked token; 100/33 is "object does
 * not exist" on a delete, i.e. the post was already removed. */
export const metaDeleteVerdict: DeleteClassifier = (_status, body) => {
  try {
    const error = JSON.parse(body)?.error;
    if (error?.code === 190) return 'refresh';
    if (error?.code === 100 && error?.error_subcode === 33) return 'gone';
  } catch {
    // not JSON
  }
  return undefined;
};

/** Meta Graph: 10 and 200-299 mean the account never granted what the call needs. */
export function metaPermissionMissing(body: string): boolean {
  try {
    const code = JSON.parse(body)?.error?.code;
    return code === 10 || (code >= 200 && code <= 299);
  } catch {
    return false;
  }
}

const DELETE_TIMEOUT_MS = 20_000;

/**
 * Send one delete request to a fixed network API host. 2xx is deleted, 404
 * (or what `classify` calls gone) is already gone, 401 (or what `classify`
 * calls refresh) asks the caller to renew the token, anything else is the
 * network's refusal. Tokens travel in headers only, never in the URL.
 */
export async function sendDelete(
  network: string,
  url: string,
  init: RequestInit,
  classify?: DeleteClassifier
): Promise<PostDeleteOutcome> {
  const response = await fetch(url, {
    ...init,
    method: init.method ?? 'DELETE',
    signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
  });
  const body = await response.text().catch(() => '');
  if (response.ok) return 'deleted';
  const verdict = classify?.(response.status, body);
  if (verdict === 'gone' || (!verdict && response.status === 404)) return 'gone';
  if (verdict === 'refresh' || response.status === 401) {
    throw new RefreshToken(network, body, '' as any, 'Access expired');
  }
  throw new PostDeleteRefused(
    network,
    networkMessage(body) || `The network answered ${response.status}.`
  );
}
