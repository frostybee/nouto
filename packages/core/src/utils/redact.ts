/**
 * Masking of secrets in headers before they are written to a report or an export.
 * Shared by the CLI reporters and the Benchmark export, so both use one list.
 */

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-auth-token',
]);

const BEARER_PATTERN = /^Bearer\s+.+$/i;
const BASIC_PATTERN = /^Basic\s+.+$/i;
const JWT_PATTERN = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function maskValue(value: string): string {
  if (value.length <= 8) return '***';
  return value.slice(0, 4) + '***' + value.slice(-4);
}

function isSensitiveValue(value: string): boolean {
  return BEARER_PATTERN.test(value) || BASIC_PATTERN.test(value) || JWT_PATTERN.test(value);
}

/**
 * Mask the values of headers that carry credentials (by name, in any letter case)
 * and of any header whose value looks like a Bearer token, Basic credentials, or a JWT.
 * Returns a new object; the input is not changed.
 */
export function redactHeaders<T extends Record<string, string> | undefined>(headers: T): T {
  if (!headers) return headers;
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADERS.has(key.toLowerCase())) {
      redacted[key] = maskValue(value);
    } else if (isSensitiveValue(value)) {
      redacted[key] = maskValue(value);
    } else {
      redacted[key] = value;
    }
  }
  return redacted as T;
}
