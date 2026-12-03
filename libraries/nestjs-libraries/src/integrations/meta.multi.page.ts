import { HttpException, HttpStatus } from '@nestjs/common';

// StudioAnchor meta-multi-page-v1: one Facebook (or Instagram) sign-in can
// connect several Pages. Meta's consent screen already lets the owner grant
// every Page at once; the picker then sends all the ticked ones here and each
// becomes its own channel, instead of one channel per sign-in.

export const META_MULTI_PAGE_PROVIDERS = ['facebook', 'instagram'];
export const META_MULTI_PAGE_LIMIT = 25;
export const META_MULTI_PAGE_INVALID = `Choose between 1 and ${META_MULTI_PAGE_LIMIT} Pages to connect.`;
export const META_MULTI_PAGE_SINGLE_ONLY = 'This network connects one account at a time.';

export interface MetaPageInformation {
  id: string | number;
  name: string;
  picture?: string;
  access_token: string;
  username?: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The ticked Pages, or null for the original one-Page request ({ page }). */
export function multiPageSelections(
  provider: string,
  data: unknown
): Record<string, unknown>[] | null {
  const selections = isPlainObject(data) ? data.selections : undefined;
  if (selections === undefined) return null;
  if (!META_MULTI_PAGE_PROVIDERS.includes(provider)) {
    throw new HttpException(META_MULTI_PAGE_SINGLE_ONLY, HttpStatus.BAD_REQUEST);
  }
  if (
    !Array.isArray(selections) ||
    selections.length < 1 ||
    selections.length > META_MULTI_PAGE_LIMIT ||
    !selections.every(isPlainObject)
  ) {
    throw new HttpException(META_MULTI_PAGE_INVALID, HttpStatus.BAD_REQUEST);
  }
  return selections;
}

/**
 * Reads every ticked Page with the sign-in's token before writing anything, so
 * one Page Meta refuses (no Page token) connects none of them. Then saves each
 * Page as its own channel and retires the sign-in's in-between row, which the
 * single-Page flow would otherwise have turned into the one Page.
 */
export async function connectMultiplePages(input: {
  token: string;
  data: Record<string, unknown>;
  selections: Record<string, unknown>[];
  fetchPageInformation: (
    token: string,
    data: Record<string, unknown>
  ) => Promise<MetaPageInformation>;
  save: (page: MetaPageInformation) => Promise<unknown>;
  retire: () => Promise<unknown>;
}): Promise<{ success: true; connected: number }> {
  const { selections: _selections, ...shared } = input.data;
  const pages: MetaPageInformation[] = [];
  for (const selection of input.selections) {
    const page = await input.fetchPageInformation(input.token, {
      ...shared,
      ...selection,
    });
    if (!pages.some((known) => String(known.id) === String(page.id))) {
      pages.push(page);
    }
  }
  for (const page of pages) {
    await input.save(page);
  }
  await input.retire();
  return { success: true, connected: pages.length };
}
