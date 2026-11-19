import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { executeRequest } from '@nouto/core/services';
import { FileService } from '../../services/FileService';
import { RequestBodyBuilder } from './RequestBodyBuilder';

/**
 * Sends a multipart form with a file field through the same chain the request
 * panel uses: the real FileService, RequestBodyBuilder and core executeRequest,
 * against a local server that parses the multipart body it receives.
 * Regression coverage for https://github.com/frostybee/nouto/issues/5.
 */

interface ReceivedPart {
  name: string | null;
  filename: string | null;
  contentType: string | null;
  base64: string;
}

interface Received {
  method: string;
  contentType: string;
  contentLength: number | null;
  bodyLength: number;
  parts: ReceivedPart[];
}

function parseMultipart(body: Buffer, boundary: string): ReceivedPart[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: ReceivedPart[] = [];
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const next = body.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break; // closing delimiter
    // Each part: CRLF after the delimiter, headers, blank line, content, CRLF before the next delimiter
    const part = body.subarray(start + delimiter.length + 2, next - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    const headers = part.subarray(0, headerEnd).toString('utf8');
    const content = part.subarray(headerEnd + 4);
    parts.push({
      name: /name="([^"]*)"/.exec(headers)?.[1] ?? null,
      filename: /filename="([^"]*)"/.exec(headers)?.[1] ?? null,
      contentType: /^Content-Type: (.+)$/im.exec(headers)?.[1].trim() ?? null,
      base64: content.toString('base64'),
    });
    start = next;
  }
  return parts;
}

describe('multipart form-data requests against a real server', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;

  const builder = new RequestBodyBuilder(new FileService());

  // A PNG signature followed by every byte value, so any text re-encoding of
  // the file would corrupt it.
  const fileBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  ]);

  /** Mirrors RequestExecutor: build the body, merge its headers, send it. */
  async function sendForm(items: unknown[]) {
    const headers: Record<string, string> = {};
    const bodyResult = await builder.build(
      { type: 'form-data', content: JSON.stringify(items) },
      headers,
    );
    expect(bodyResult.error).toBeUndefined();
    Object.assign(headers, bodyResult.headerUpdates);
    const result = await executeRequest({
      method: 'POST',
      url: `${baseUrl}/upload`,
      headers,
      params: {},
      data: bodyResult.data,
      formData: bodyResult.formData,
      timeout: 5000,
    });
    return result.data as Received;
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nouto-multipart-'));
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const contentType = req.headers['content-type'] ?? '';
        const boundary = /boundary=(.+)$/.exec(contentType)?.[1] ?? '';
        const received: Received = {
          method: req.method ?? '',
          contentType,
          contentLength: req.headers['content-length'] ? Number(req.headers['content-length']) : null,
          bodyLength: body.length,
          parts: boundary ? parseMultipart(body, boundary) : [],
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(received));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uploads text fields and a binary file byte for byte', async () => {
    const filePath = path.join(tmpDir, 'oi.png');
    fs.writeFileSync(filePath, fileBytes);

    const received = await sendForm([
      { enabled: true, key: 'name', value: 'Joma' },
      { enabled: true, key: 'age', value: '20' },
      { enabled: true, key: 'oi', value: filePath, fieldType: 'file', fileName: 'oi.png', fileMimeType: 'image/png' },
    ]);

    expect(received.method).toBe('POST');
    expect(received.contentType).toMatch(/^multipart\/form-data; boundary=.+/);
    expect(received.contentLength).toBe(received.bodyLength);
    expect(received.parts).toEqual([
      { name: 'name', filename: null, contentType: null, base64: Buffer.from('Joma').toString('base64') },
      { name: 'age', filename: null, contentType: null, base64: Buffer.from('20').toString('base64') },
      { name: 'oi', filename: 'oi.png', contentType: 'image/png', base64: fileBytes.toString('base64') },
    ]);
  });

  it('names the file part after the file when no file name is set', async () => {
    const filePath = path.join(tmpDir, 'report.pdf');
    fs.writeFileSync(filePath, 'pdf-bytes');

    const received = await sendForm([
      { enabled: true, key: 'doc', value: filePath, fieldType: 'file' },
    ]);

    expect(received.parts).toHaveLength(1);
    expect(received.parts[0]).toMatchObject({ name: 'doc', filename: 'report.pdf', contentType: 'application/pdf' });
    expect(Buffer.from(received.parts[0].base64, 'base64').toString()).toBe('pdf-bytes');
  });

  it('uploads several files in one request', async () => {
    const first = path.join(tmpDir, 'a.txt');
    const second = path.join(tmpDir, 'b.bin');
    fs.writeFileSync(first, 'first file');
    fs.writeFileSync(second, fileBytes);

    const received = await sendForm([
      { enabled: true, key: 'files', value: first, fieldType: 'file', fileName: 'a.txt', fileMimeType: 'text/plain' },
      { enabled: true, key: 'files', value: second, fieldType: 'file', fileName: 'b.bin', fileMimeType: 'application/octet-stream' },
    ]);

    expect(received.parts.map((p) => p.filename)).toEqual(['a.txt', 'b.bin']);
    expect(Buffer.from(received.parts[0].base64, 'base64').toString()).toBe('first file');
    expect(received.parts[1].base64).toBe(fileBytes.toString('base64'));
  });
});
