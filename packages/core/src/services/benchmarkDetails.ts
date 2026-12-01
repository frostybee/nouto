import { findHeaderKey } from '../utils/headers';
import { redactHeaders } from '../utils/redact';
import type { BenchmarkIteration, BenchmarkResponseDetails } from '../types';

/**
 * Response details (all headers and a body preview) are kept per request only in
 * small runs. These limits bound the memory and the size of the messages sent to
 * the panel: at most 200 requests of about 8,000 characters each.
 * The desktop backend mirrors them in `commands/benchmark.rs`.
 */
export const DETAILS_MAX_REQUESTS = 200;
export const DETAILS_BODY_PREVIEW_CHARS = 8000;
export const DETAILS_MAX_HEADERS = 100;
export const DETAILS_HEADER_VALUE_CHARS = 4096;
/** Above this size a JSON body is not re-indented before it is cut */
export const DETAILS_PRETTY_PRINT_MAX_BYTES = 1024 * 1024;

/**
 * Cut text to at most `maxChars` UTF-16 units without splitting a surrogate pair,
 * so the preview never ends in half of an emoji.
 */
export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let end = Math.max(0, maxChars);
  const last = text.charCodeAt(end - 1);
  // A high surrogate at the cut has lost its low half
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--;
  return { text: text.slice(0, end), truncated: true };
}

function isBinaryData(data: unknown): boolean {
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) return true;
  return data instanceof Uint8Array || data instanceof ArrayBuffer;
}

function capHeaders(all: Record<string, unknown> | undefined | null): { headers: Record<string, string>; truncated: boolean } {
  const headers: Record<string, string> = {};
  let truncated = false;
  let count = 0;
  for (const [name, raw] of Object.entries(all ?? {})) {
    if (raw === undefined || raw === null) continue;
    if (count >= DETAILS_MAX_HEADERS) {
      truncated = true;
      break;
    }
    const value = Array.isArray(raw) ? raw.join(', ') : String(raw);
    const cut = truncateText(value, DETAILS_HEADER_VALUE_CHARS);
    if (cut.truncated) truncated = true;
    headers[name] = cut.text;
    count++;
  }
  return { headers, truncated };
}

/**
 * Build the details kept for one response: every header and a preview of the body.
 *
 * @param data - The body as the HTTP client returned it: a parsed JSON value, a string,
 *   a Buffer for binary content, or an empty string.
 * @param sizeBytes - The body size already measured for the iteration. It decides
 *   whether a JSON body is small enough to re-indent.
 */
export function buildResponseDetails(
  responseHeaders: Record<string, unknown> | undefined | null,
  data: unknown,
  sizeBytes: number = 0,
): BenchmarkResponseDetails {
  const { headers, truncated: headersTruncated } = capHeaders(responseHeaders);
  const contentTypeKey = findHeaderKey(headers, 'content-type');
  const encodingKey = findHeaderKey(headers, 'content-encoding');
  const base: Pick<BenchmarkResponseDetails, 'headers' | 'headersTruncated' | 'contentType'> = {
    headers,
    ...(headersTruncated ? { headersTruncated: true } : {}),
    ...(contentTypeKey ? { contentType: headers[contentTypeKey] } : {}),
  };

  const preview = (kind: 'json' | 'text', text: string): BenchmarkResponseDetails => {
    const cut = truncateText(text, DETAILS_BODY_PREVIEW_CHARS);
    return { ...base, bodyKind: kind, body: cut.text, ...(cut.truncated ? { bodyTruncated: true } : {}) };
  };

  if (isBinaryData(data)) return { ...base, bodyKind: 'binary' };
  if (data === undefined || data === null || data === '') return { ...base, bodyKind: 'empty' };

  if (typeof data === 'string') {
    // The Node client does not decode zstd, so the string would be compressed bytes read as text
    if (encodingKey && /\bzstd\b/i.test(headers[encodingKey])) return { ...base, bodyKind: 'binary' };

    // JSON served with another content type: format it, as the desktop client does
    const trimmed = data.trimStart();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && data.length <= DETAILS_PRETTY_PRINT_MAX_BYTES) {
      try {
        return preview('json', JSON.stringify(JSON.parse(data), null, 2));
      } catch {
        // Not JSON after all: show it as text
      }
    }
    return preview('text', data);
  }

  // A parsed JSON value: an object, an array, a number, or a boolean
  try {
    const text =
      sizeBytes > DETAILS_PRETTY_PRINT_MAX_BYTES ? JSON.stringify(data) : JSON.stringify(data, null, 2);
    return preview('json', text ?? String(data));
  } catch {
    return preview('text', String(data));
  }
}

/** A copy of the iterations with credentials in their response headers masked, for exports. */
export function maskIterationSecrets<T extends Pick<BenchmarkIteration, 'details'>>(iterations: T[]): T[] {
  return iterations.map((iteration) =>
    iteration.details
      ? { ...iteration, details: { ...iteration.details, headers: redactHeaders(iteration.details.headers) } }
      : iteration,
  );
}
