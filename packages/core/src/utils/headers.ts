/**
 * The key under which a header is stored, matched ignoring letter case.
 * HTTP header names are case-insensitive, so `content-type` and `Content-Type`
 * refer to the same header.
 */
export function findHeaderKey(headers: Record<string, unknown> | undefined | null, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  return Object.keys(headers).find((key) => key.trim().toLowerCase() === target);
}

/**
 * Whether a header with the given name is present, ignoring letter case.
 */
export function hasHeader(headers: Record<string, unknown> | undefined | null, name: string): boolean {
  return findHeaderKey(headers, name) !== undefined;
}
