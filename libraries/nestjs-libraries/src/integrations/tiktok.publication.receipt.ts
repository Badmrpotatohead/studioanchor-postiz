export type TikTokPublicationPendingData = {
  publishId: string;
  mediaType?: 'PHOTO' | 'VIDEO';
};

export type TikTokPublicationReceipt =
  | { status: 'pending'; pendingData: TikTokPublicationPendingData }
  | { status: 'failed'; body: string }
  | { status: 'completed'; postId: string; releaseURL: string };

const PUBLIC_POST_IDS = /"publicaly_available_post_id"\s*:\s*\[\s*(?:"([0-9]+)"|([0-9]+))/;

/**
 * Projects TikTok's status response without ever confusing the publish_id
 * tracking handle with a public post ID. The raw response is used to preserve
 * int64 post IDs exactly; JSON.parse would round IDs above Number.MAX_SAFE_INTEGER.
 */
export function projectTikTokPublicationReceipt(
  body: string,
  pendingData: TikTokPublicationPendingData,
  profile: string
): TikTokPublicationReceipt {
  let value: any;
  try {
    value = JSON.parse(body);
  } catch {
    return { status: 'pending', pendingData };
  }

  const status = value?.data?.status;
  if (status === 'FAILED') {
    return { status: 'failed', body };
  }
  if (status !== 'PUBLISH_COMPLETE' || value?.error?.code !== 'ok') {
    return { status: 'pending', pendingData };
  }

  const match = body.match(PUBLIC_POST_IDS);
  const publicPostId = match?.[1] || match?.[2] || '';
  const safeProfile = /^[A-Za-z0-9._-]{1,64}$/.test(profile) ? profile : '';
  const route =
    pendingData.mediaType === 'PHOTO'
      ? 'photo'
      : pendingData.mediaType === 'VIDEO'
        ? 'video'
        : '';

  // TikTok intentionally omits publicaly_available_post_id for private posts.
  // Completed with empty evidence is truthful: callers may mark the request
  // terminal, but must not present a profile or publish_id as a permalink.
  return {
    status: 'completed',
    postId: publicPostId,
    releaseURL:
      publicPostId && safeProfile && route
        ? `https://www.tiktok.com/@${safeProfile}/${route}/${publicPostId}`
        : '',
  };
}
