import * as http from 'http';
import type { AddressInfo } from 'net';
import { RequestAuthHandler } from './RequestAuthHandler';

/**
 * Runs the real httpntlm against a local server that performs the NTLM
 * type 1 / type 2 / type 3 handshake. The server checks the message format and
 * the username. It does not verify the password hash.
 */

const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1');

function createType2Message(): string {
  const message = Buffer.alloc(48);
  SIGNATURE.copy(message, 0);
  message.writeUInt32LE(2, 8);
  message.writeUInt32LE(48, 16); // empty target name, at the end of the message
  message.writeUInt32LE(0x00008201, 20); // unicode, NTLM, always sign
  Buffer.from('0123456789abcdef', 'hex').copy(message, 24); // server challenge
  message.writeUInt32LE(48, 44); // empty target info, at the end of the message
  return message.toString('base64');
}

function readSecurityBuffer(message: Buffer, offset: number): Buffer {
  const start = message.readUInt32LE(offset + 4);
  return message.subarray(start, start + message.readUInt16LE(offset));
}

describe('RequestAuthHandler.executeNtlmRequest with the real httpntlm', () => {
  let server: http.Server;
  let baseUrl: string;
  let handshake: number[];
  let challenge: boolean;

  const handler = new RequestAuthHandler({} as any, {} as any);

  function send(config: Record<string, unknown>, username = 'alice') {
    return handler.executeNtlmRequest({
      url: `${baseUrl}/secret`,
      _ntlmAuth: { username, password: 'secret', domain: 'CORP', workstation: 'PC1' },
      ...config,
    });
  }

  function respond(req: http.IncomingMessage, res: http.ServerResponse, body: string) {
    const token = /^NTLM (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !challenge) {
      res.writeHead(401);
      res.end();
      return;
    }

    const message = Buffer.from(token, 'base64');
    const type = message.readUInt32LE(8);
    handshake.push(type);
    if (!message.subarray(0, 8).equals(SIGNATURE)) {
      res.writeHead(400);
      res.end();
    } else if (type === 1) {
      res.writeHead(401, { 'WWW-Authenticate': `NTLM ${createType2Message()}` });
      res.end();
    } else {
      const user = readSecurityBuffer(message, 36).toString('utf16le');
      res.writeHead(user === 'alice' ? 200 : 403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        user,
        method: req.method,
        body,
        customHeader: req.headers['x-custom'] ?? null,
        ntResponseLength: readSecurityBuffer(message, 20).length,
      }));
    }
  }

  beforeEach(async () => {
    handshake = [];
    challenge = true;
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => respond(req, res, Buffer.concat(chunks).toString()));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('completes the handshake and returns the final response', async () => {
    const result = await send({ headers: { 'X-Custom': 'yes' } });

    expect(handshake).toEqual([1, 3]);
    expect(result.status).toBe(200);
    expect(result.statusText).toBe('OK');
    expect(result.data).toMatchObject({ user: 'alice', method: 'GET', customHeader: 'yes' });
    expect(result.data.ntResponseLength).toBeGreaterThan(0);
  });

  it('sends the request body with the authenticated request', async () => {
    const result = await send({ method: 'POST', data: { name: 'nouto' } });

    expect(result.status).toBe(200);
    expect(result.data).toMatchObject({ method: 'POST', body: '{"name":"nouto"}' });
  });

  it('returns a rejection from the server as a normal response', async () => {
    const result = await send({}, 'mallory');

    expect(handshake).toEqual([1, 3]);
    expect(result.status).toBe(403);
    expect(result.statusText).toBe('Forbidden');
  });

  it('rejects when the server does not send an NTLM challenge', async () => {
    challenge = false;

    await expect(send({})).rejects.toThrow('www-authenticate not found');
  });
});
