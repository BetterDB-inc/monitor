const USERINFO = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#]*@/;
// Free-text variant: every embedded URL, userinfo up to the last @ before the
// host (a password may contain a literal @), never past whitespace, a path,
// a query or a fragment.
const EMBEDDED_USERINFO = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#]+@/g;

export function maskUrlCredentials(url: string): string {
  return url.replace(USERINFO, '$1***@');
}

/** Mask the userinfo of every URL embedded in free text, such as an error message. */
export function maskTextUrlCredentials(text: string): string {
  return text.replace(EMBEDDED_USERINFO, '$1***@');
}
