import { CollectionRunnerService } from './CollectionRunnerService';
import type { SavedRequest, EnvironmentsData, CollectionRunConfig, Collection, Folder } from '../types';

jest.mock('./HttpClient', () => ({
  executeRequest: jest.fn(),
}));
jest.mock('vscode', () => ({}), { virtual: true });

const { executeRequest } = require('./HttpClient');

describe('CollectionRunnerService inheritance', () => {
  let service: CollectionRunnerService;

  const makeRequest = (overrides: Partial<SavedRequest> = {}): SavedRequest => ({
    type: 'request',
    id: 'req-1',
    name: 'List shows',
    method: 'GET',
    url: 'https://api.example.com/shows',
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none', content: '' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as SavedRequest);

  const makeFolder = (children: Folder['children'], overrides: Partial<Folder> = {}): Folder => ({
    type: 'folder',
    id: 'folder-1',
    name: 'Protected',
    children,
    expanded: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Folder);

  const makeCollection = (items: Collection['items'], overrides: Partial<Collection> = {}): Collection => ({
    id: 'col-1',
    name: 'API',
    items,
    expanded: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Collection);

  const envData = (): EnvironmentsData => ({
    environments: [{ id: 'env-1', name: 'Test', variables: [{ key: 'token', value: 'env-token', enabled: true }] }],
    activeId: 'env-1',
    globalVariables: [],
  });

  const config: CollectionRunConfig = { collectionId: 'col-1', stopOnFailure: false, delayMs: 0 };

  const run = (requests: SavedRequest[], collection: Collection, runConfig = config) =>
    service.runCollection(requests, runConfig, collection.name, envData(), () => {}, () => {}, collection, collection.variables || []);

  const sentConfig = (call = 0) => executeRequest.mock.calls[call][0];

  beforeEach(() => {
    service = new CollectionRunnerService();
    jest.clearAllMocks();
    executeRequest.mockResolvedValue({
      status: 200, statusText: 'OK', headers: {}, data: '{}', timing: { total: 1 }, timeline: [], httpVersion: '1.1',
    });
  });

  it('sends the auth a request inherits from its folder, with variables substituted', async () => {
    const request = makeRequest({ authInheritance: 'inherit' });
    const collection = makeCollection([
      makeFolder([request], { auth: { type: 'bearer', token: '{{token}}' } }),
    ]);

    await run([request], collection);

    expect(sentConfig().headers['Authorization']).toBe('Bearer env-token');
  });

  it('falls back to the collection auth when the folder inherits too', async () => {
    const request = makeRequest({ authInheritance: 'inherit' });
    const collection = makeCollection(
      [makeFolder([request], { authInheritance: 'inherit' })],
      { auth: { type: 'apikey', apiKeyName: 'X-Api-Key', apiKeyValue: 'k-1', apiKeyIn: 'header' } },
    );

    await run([request], collection);

    expect(sentConfig().headers['X-Api-Key']).toBe('k-1');
  });

  it('ignores a stored own auth when the request inherits, and sends none when set to none', async () => {
    const inheriting = makeRequest({ id: 'req-1', authInheritance: 'inherit', auth: { type: 'bearer', token: 'stale' } });
    const none = makeRequest({ id: 'req-2', name: 'Public', authInheritance: 'none', auth: { type: 'bearer', token: 'stale' } });
    const collection = makeCollection([inheriting, none]);

    await run([inheriting, none], collection);

    expect(sentConfig(0).headers['Authorization']).toBeUndefined();
    expect(sentConfig(1).headers['Authorization']).toBeUndefined();
  });

  it('keeps the own auth when the request does not inherit', async () => {
    const request = makeRequest({ auth: { type: 'bearer', token: 'own' } });
    const collection = makeCollection([makeFolder([request], { auth: { type: 'bearer', token: 'folder' } })]);

    await run([request], collection);

    expect(sentConfig().headers['Authorization']).toBe('Bearer own');
  });

  it('sends collection and folder headers, with the request header winning', async () => {
    const request = makeRequest({
      headers: [
        { id: 'h1', key: 'accept', value: 'application/json', enabled: true },
        { id: 'h2', key: 'X-Tenant', value: 'ignored', enabled: false },
      ],
    });
    const collection = makeCollection(
      [makeFolder([request], { headers: [{ id: 'f1', key: 'X-Folder', value: 'f', enabled: true }] })],
      {
        headers: [
          { id: 'c1', key: 'Accept', value: 'text/plain', enabled: true },
          { id: 'c2', key: 'X-Tenant', value: 'acme', enabled: true },
        ],
      },
    );

    await run([request], collection);

    const headers = sentConfig().headers;
    expect(headers['accept']).toBe('application/json');
    expect(headers['Accept']).toBeUndefined();
    expect(headers['X-Folder']).toBe('f');
    // A disabled request header does not hide the inherited one
    expect(headers['X-Tenant']).toBe('acme');
  });

  it('resolves folder variables per request, in parallel runs too', async () => {
    const a = makeRequest({ id: 'req-a', name: 'A', url: '{{base}}/{{path}}' });
    const b = makeRequest({ id: 'req-b', name: 'B', url: '{{base}}/{{path}}' });
    const collection = makeCollection(
      [
        makeFolder([a], { id: 'folder-a', variables: [{ key: 'path', value: 'a', enabled: true }] }),
        makeFolder([b], {
          id: 'folder-b',
          variables: [
            { key: 'path', value: 'b', enabled: true },
            { key: 'base', value: 'https://b.example.com', enabled: true },
          ],
        }),
      ],
      { variables: [{ key: 'base', value: 'https://api.example.com', enabled: true }] },
    );

    await run([a, b], collection);
    expect(sentConfig(0).url).toBe('https://api.example.com/a');
    expect(sentConfig(1).url).toBe('https://b.example.com/b');

    jest.clearAllMocks();
    await run([a, b], collection, { ...config, parallel: true });
    const urls = executeRequest.mock.calls.map((c: any[]) => c[0].url).sort();
    expect(urls).toEqual(['https://api.example.com/a', 'https://b.example.com/b']);
  });

  it('skips inherited scripts for a request set to Own Only', async () => {
    const inherits = makeRequest({ id: 'req-1', name: 'Inherits' });
    const ownOnly = makeRequest({
      id: 'req-2',
      name: 'Own only',
      scriptInheritance: 'own',
      scripts: { preRequest: "console.log('from request');", postResponse: '' },
    });
    const collection = makeCollection([inherits, ownOnly], {
      scripts: { preRequest: "console.log('from collection');", postResponse: '' },
    });

    const result = await run([inherits, ownOnly], collection);

    const logs = (i: number) => JSON.stringify(result.results[i].scriptLogs || []);
    expect(logs(0)).toContain('from collection');
    expect(logs(1)).toContain('from request');
    expect(logs(1)).not.toContain('from collection');
  });
});
