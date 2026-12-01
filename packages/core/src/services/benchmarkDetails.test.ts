import {
  DETAILS_BODY_PREVIEW_CHARS,
  DETAILS_HEADER_VALUE_CHARS,
  DETAILS_MAX_HEADERS,
  DETAILS_PRETTY_PRINT_MAX_BYTES,
  buildResponseDetails,
  maskIterationSecrets,
  truncateText,
} from './benchmarkDetails';
import { redactHeaders } from '../utils/redact';

describe('truncateText', () => {
  it('leaves text at or under the limit alone', () => {
    expect(truncateText('', 5)).toEqual({ text: '', truncated: false });
    expect(truncateText('abcde', 5)).toEqual({ text: 'abcde', truncated: false });
  });

  it('cuts text one character over the limit', () => {
    expect(truncateText('abcdef', 5)).toEqual({ text: 'abcde', truncated: true });
  });

  it('does not leave half of a surrogate pair at the cut', () => {
    // '😀' is two UTF-16 units; a cut after the first would leave a lone surrogate
    const text = 'abc😀def';
    expect(truncateText(text, 4)).toEqual({ text: 'abc', truncated: true });
    expect(truncateText(text, 5)).toEqual({ text: 'abc😀', truncated: true });
  });

  it('keeps multi-byte characters that are single UTF-16 units whole', () => {
    expect(truncateText('日本語のテキスト', 3)).toEqual({ text: '日本語', truncated: true });
  });

  it('returns nothing for a limit of 0', () => {
    expect(truncateText('abc', 0)).toEqual({ text: '', truncated: true });
  });
});

describe('buildResponseDetails: body', () => {
  const headers = { 'content-type': 'application/json' };

  it('pretty-prints a parsed JSON body', () => {
    const details = buildResponseDetails(headers, { error: 'Too Many Requests', retry: 60 });
    expect(details.bodyKind).toBe('json');
    expect(details.body).toBe('{\n  "error": "Too Many Requests",\n  "retry": 60\n}');
    expect(details).not.toHaveProperty('bodyTruncated');
    expect(details.contentType).toBe('application/json');
  });

  it('handles a parsed JSON array, number and boolean', () => {
    expect(buildResponseDetails(headers, [1, 2]).body).toBe('[\n  1,\n  2\n]');
    expect(buildResponseDetails(headers, 42)).toMatchObject({ bodyKind: 'json', body: '42' });
    expect(buildResponseDetails(headers, false)).toMatchObject({ bodyKind: 'json', body: 'false' });
  });

  it('formats JSON that was served as text', () => {
    const details = buildResponseDetails({ 'content-type': 'text/plain' }, '  {"ok":true}');
    expect(details).toMatchObject({ bodyKind: 'json', body: '{\n  "ok": true\n}' });
  });

  it('shows text that only looks like JSON as text', () => {
    const details = buildResponseDetails(headers, '{not json');
    expect(details).toMatchObject({ bodyKind: 'text', body: '{not json' });
  });

  it('shows plain text and HTML as text, unchanged', () => {
    const html = '<script>alert(1)</script>';
    expect(buildResponseDetails({ 'content-type': 'text/html' }, html)).toMatchObject({ bodyKind: 'text', body: html });
  });

  it('reports an empty body', () => {
    for (const data of ['', null, undefined]) {
      const details = buildResponseDetails(headers, data);
      expect(details.bodyKind).toBe('empty');
      expect(details).not.toHaveProperty('body');
    }
  });

  it('does not show a binary body', () => {
    for (const data of [Buffer.from([0x89, 0x50, 0x4e, 0x47]), new Uint8Array([1, 2, 3])]) {
      const details = buildResponseDetails({ 'content-type': 'image/png' }, data);
      expect(details.bodyKind).toBe('binary');
      expect(details).not.toHaveProperty('body');
    }
  });

  it('treats a zstd body the Node client could not decode as binary', () => {
    const details = buildResponseDetails({ 'content-type': 'text/plain', 'content-encoding': 'zstd' }, '(µ/ý garbage');
    expect(details.bodyKind).toBe('binary');
    expect(details).not.toHaveProperty('body');
  });

  it('cuts a long text body to the preview length', () => {
    const details = buildResponseDetails({}, 'x'.repeat(DETAILS_BODY_PREVIEW_CHARS + 1));
    expect(details.body).toHaveLength(DETAILS_BODY_PREVIEW_CHARS);
    expect(details.bodyTruncated).toBe(true);
  });

  it('does not flag a body of exactly the preview length', () => {
    const details = buildResponseDetails({}, 'x'.repeat(DETAILS_BODY_PREVIEW_CHARS));
    expect(details).not.toHaveProperty('bodyTruncated');
  });

  it('cuts a long JSON body after formatting, so the preview stays readable', () => {
    const data = Array.from({ length: 2000 }, (_, i) => ({ id: i, name: `person ${i}` }));
    const details = buildResponseDetails(headers, data, 60_000);
    expect(details.bodyKind).toBe('json');
    expect(details.bodyTruncated).toBe(true);
    expect(details.body).toHaveLength(DETAILS_BODY_PREVIEW_CHARS);
    expect(details.body!.startsWith('[\n  {\n    "id": 0,')).toBe(true);
  });

  it('does not re-indent a JSON body above the size limit', () => {
    const details = buildResponseDetails(headers, { a: [1, 2, 3] }, DETAILS_PRETTY_PRINT_MAX_BYTES + 1);
    expect(details).toMatchObject({ bodyKind: 'json', body: '{"a":[1,2,3]}' });
  });

  it('does not parse a JSON-looking string above the size limit', () => {
    const big = `["${'x'.repeat(DETAILS_PRETTY_PRINT_MAX_BYTES)}"]`;
    const details = buildResponseDetails({}, big);
    expect(details.bodyKind).toBe('text');
    expect(details.body).toHaveLength(DETAILS_BODY_PREVIEW_CHARS);
  });

  it('falls back to text for a value that cannot be serialised', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const details = buildResponseDetails(headers, circular);
    expect(details.bodyKind).toBe('text');
    expect(details.body).toBe('[object Object]');
  });
});

describe('buildResponseDetails: headers', () => {
  it('keeps every header and reports the content type in any letter case', () => {
    const details = buildResponseDetails({ 'Content-Type': 'text/plain', 'retry-after': '60', 'x-custom': 'a' }, 'hi');
    expect(details.headers).toEqual({ 'Content-Type': 'text/plain', 'retry-after': '60', 'x-custom': 'a' });
    expect(details.contentType).toBe('text/plain');
    expect(details).not.toHaveProperty('headersTruncated');
  });

  it('copies the headers so later changes to the response do not leak in', () => {
    const source = { a: '1' };
    const details = buildResponseDetails(source, '');
    source.a = '2';
    expect(details.headers.a).toBe('1');
  });

  it('joins array values and skips missing ones', () => {
    const details = buildResponseDetails({ 'set-cookie': ['a=1', 'b=2'], gone: undefined, none: null }, '');
    expect(details.headers).toEqual({ 'set-cookie': 'a=1, b=2' });
  });

  it('handles a response with no headers', () => {
    expect(buildResponseDetails(undefined, 'hi').headers).toEqual({});
    expect(buildResponseDetails(null, 'hi')).not.toHaveProperty('contentType');
  });

  it('caps the number of headers and says so', () => {
    const many = Object.fromEntries(Array.from({ length: DETAILS_MAX_HEADERS + 5 }, (_, i) => [`x-h-${i}`, 'v']));
    const details = buildResponseDetails(many, '');
    expect(Object.keys(details.headers)).toHaveLength(DETAILS_MAX_HEADERS);
    expect(details.headersTruncated).toBe(true);
  });

  it('caps the length of a header value and says so', () => {
    const details = buildResponseDetails({ 'x-long': 'v'.repeat(DETAILS_HEADER_VALUE_CHARS + 10) }, '');
    expect(details.headers['x-long']).toHaveLength(DETAILS_HEADER_VALUE_CHARS);
    expect(details.headersTruncated).toBe(true);
  });
});

describe('redactHeaders', () => {
  it('masks headers that carry credentials, by name in any letter case', () => {
    expect(
      redactHeaders({
        'set-cookie': 'session=abcdef123456; Path=/; HttpOnly',
        Authorization: 'ApiKey 0123456789abcdef',
        'X-API-Key': 'short',
        'content-type': 'application/json',
      }),
    ).toEqual({
      'set-cookie': 'sess***Only',
      Authorization: 'ApiK***cdef',
      'X-API-Key': '***',
      'content-type': 'application/json',
    });
  });

  it('masks a value that looks like a token under any header name', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    expect(redactHeaders({ 'x-token': jwt, 'x-next': 'Bearer abcdefghijkl' })).toEqual({
      'x-token': 'eyJh***dXJl',
      'x-next': 'Bear***ijkl',
    });
  });

  it('returns a new object and passes undefined through', () => {
    const headers = { cookie: 'a=1234567890' };
    expect(redactHeaders(headers)).not.toBe(headers);
    expect(headers.cookie).toBe('a=1234567890');
    expect(redactHeaders(undefined)).toBeUndefined();
  });
});

describe('maskIterationSecrets', () => {
  it('masks credentials in the details and leaves the rest of the iteration alone', () => {
    const iterations = [
      {
        iteration: 1,
        headers: { 'Retry-After': '60' },
        details: {
          headers: { 'set-cookie': 'session=abcdef123456', 'retry-after': '60' },
          bodyKind: 'json' as const,
          body: '{"token":"left as received"}',
        },
      },
      { iteration: 2 },
    ];
    const masked = maskIterationSecrets(iterations);

    expect(masked[0].details!.headers).toEqual({ 'set-cookie': 'sess***3456', 'retry-after': '60' });
    expect(masked[0].details!.body).toBe('{"token":"left as received"}');
    expect(masked[0].headers).toEqual({ 'Retry-After': '60' });
    expect(masked[1]).toBe(iterations[1]);
    // The input is not changed
    expect(iterations[0].details!.headers['set-cookie']).toBe('session=abcdef123456');
  });
});
