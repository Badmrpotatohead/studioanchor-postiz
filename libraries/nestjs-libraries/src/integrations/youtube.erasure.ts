import type { Prisma } from '@prisma/client';

// The local integration id is the consent generation. A disconnected YouTube
// row receives an internal tombstone id so reconnecting creates a new row.
export const YOUTUBE_ERASURE_PENDING = 'pending-youtube-erasure:';
export const YOUTUBE_ERASURE_DONE = 'erased-youtube:';
export const YOUTUBE_ERASURE_PROTOCOL = 'youtube-erasure-v1';

export class YoutubeGrantRevoked extends Error {
  constructor() {
    super('The YouTube OAuth grant is no longer valid');
  }
}

export function isGoogleInvalidGrant(error: unknown) {
  const result = error as { response?: { status?: number; data?: { error?: string } } } | null;
  return result?.response?.status === 400 && result.response.data?.error === 'invalid_grant';
}

export function pendingYoutubeErasure(id: string) {
  return YOUTUBE_ERASURE_PENDING + id;
}

export function isYoutubeErasurePending(integration: {
  providerIdentifier: string;
  internalId: string;
  deletedAt: Date | null;
}) {
  return integration.providerIdentifier === 'youtube' &&
    !!integration.deletedAt && integration.internalId.startsWith(YOUTUBE_ERASURE_PENDING);
}

export function isCurrentYoutubeConsent(
  previous: { id: string; organizationId: string; internalId: string; providerIdentifier: string },
  current: { id: string; organizationId: string; internalId: string; providerIdentifier: string; deletedAt: Date | null } | null | undefined
) {
  return !!current && !current.deletedAt && current.providerIdentifier === 'youtube' &&
    previous.providerIdentifier === 'youtube' && previous.id === current.id &&
    previous.organizationId === current.organizationId && previous.internalId === current.internalId;
}

export function youtubeRefreshWhere(integration: {
  id: string; organizationId: string; internalId: string; token: string; refreshToken: string | null;
}): Prisma.IntegrationWhereInput {
  return {
    id: integration.id,
    organizationId: integration.organizationId,
    providerIdentifier: 'youtube',
    internalId: integration.internalId,
    deletedAt: null,
    token: integration.token,
    refreshToken: integration.refreshToken,
  };
}

// Only files generated in the engine's own upload namespace can be removed.
// Remote profile URLs are references, not files controlled by this service.
export function isOwnedYoutubePicture(picture: string, frontend?: string, bucketUrl?: string) {
  try {
    const url = new URL(picture);
    if (url.search || url.hash) return false;
    const local = frontend && new URL(frontend);
    if (local && url.origin === local.origin && /^\/uploads\/\d{4}\/\d{2}\/\d{2}\/[a-f0-9]{32,64}\.[a-z0-9]+$/i.test(url.pathname)) return true;
    const bucket = bucketUrl && new URL(bucketUrl);
    if (!bucket || url.origin !== bucket.origin) return false;
    const prefix = bucket.pathname.replace(/\/$/, '');
    if (prefix && !url.pathname.startsWith(prefix + '/')) return false;
    return /^\/[a-z0-9]{10}\.[a-z0-9]+$/i.test(url.pathname.slice(prefix.length));
  } catch {
    return false;
  }
}
