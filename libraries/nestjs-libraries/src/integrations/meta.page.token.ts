import { HttpException, HttpStatus } from '@nestjs/common';

export const META_PAGE_TOKEN_MISSING =
  "Meta did not give StudioAnchor access to this Page. Connect again and, in Meta's Pages step, choose this Page.";

/**
 * Meta answers a Page lookup without an access_token when the Page was not
 * shared in the login dialog (it can still be found through Business
 * Manager). Fail the connect instead of storing "undefined" as the token,
 * which later fails every publish with OAuth error 190.
 */
export function requireMetaPageToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9]{20,}$/.test(value)) {
    throw new HttpException(META_PAGE_TOKEN_MISSING, HttpStatus.BAD_REQUEST);
  }
  return value;
}
