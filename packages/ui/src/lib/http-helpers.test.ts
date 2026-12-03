import { describe, it, expect, afterEach } from 'vitest';
import {
  resolveRequestVariables,
  resolveEffectiveAuth,
  resolveSocketUrl,
  resolveStreamUrl,
  trimHeaderRows,
} from './http-helpers';
import { setCollectionScopedHeaders, setGlobalVariables } from '../stores/environment.svelte';
import type { AuthState, BodyState, Collection, KeyValue } from '../types';

const row = (key: string, value: string): KeyValue => ({ id: key, key, value, enabled: true });

function resolveHeaders(headers: KeyValue[]) {
  const body = { type: 'none', content: '' } as BodyState;
  const auth = { type: 'none' } as AuthState;
  return resolveRequestVariables('http://example.com', body, auth, undefined, undefined, headers).headers!;
}

describe('header trimming', () => {
  afterEach(() => {
    setCollectionScopedHeaders([]);
    setGlobalVariables([]);
  });

  it('trimHeaderRows trims names and values and keeps other fields', () => {
    expect(trimHeaderRows([{ id: '1', key: ' Accept ', value: ' json ', enabled: false }])).toEqual([
      { id: '1', key: 'Accept', value: 'json', enabled: false },
    ]);
  });

  it('trims names and values when resolving a request', () => {
    const [header] = resolveHeaders([row('Accept ', ' application/json ')]);
    expect(header.key).toBe('Accept');
    expect(header.value).toBe('application/json');
  });

  it('trims a value that comes from a variable', () => {
    setGlobalVariables([{ key: 'token', value: ' abc ', enabled: true }]);
    const [header] = resolveHeaders([row('X-Token', '{{token}}')]);
    expect(header.value).toBe('abc');
  });

  it('lets a request header with stray spaces override a collection header', () => {
    setCollectionScopedHeaders([row('Accept', 'text/plain')]);
    const headers = resolveHeaders([row('Accept ', 'application/json')]);
    expect(headers).toHaveLength(1);
    expect(headers[0].value).toBe('application/json');
  });
});

describe('resolveEffectiveAuth', () => {
  const own: AuthState = { type: 'bearer', token: 'own-token' };
  const folderAuth: AuthState = { type: 'bearer', token: '{{authToken}}' };
  const collectionAuth: AuthState = { type: 'basic', username: 'u', password: 'p' };

  function savedRequest(id: string) {
    return {
      type: 'request', id, name: id, method: 'GET', url: 'http://example.com',
      params: [], headers: [], auth: own, body: { type: 'none', content: '' },
    };
  }

  function makeCollection(folder: Record<string, unknown>): Collection {
    return {
      id: 'col-1', name: 'API', auth: collectionAuth,
      items: [
        { type: 'folder', id: 'f-1', name: 'Protected', children: [savedRequest('req-1')], ...folder },
        savedRequest('req-root'),
      ],
    } as unknown as Collection;
  }

  it('keeps the own auth when the mode is own or unset', () => {
    const cols = [makeCollection({ auth: folderAuth })];
    expect(resolveEffectiveAuth(cols, 'col-1', 'req-1', own, undefined)).toBe(own);
    expect(resolveEffectiveAuth(cols, 'col-1', 'req-1', own, 'own')).toBe(own);
  });

  it('drops a stored own auth when the mode is none', () => {
    const cols = [makeCollection({ auth: folderAuth })];
    expect(resolveEffectiveAuth(cols, 'col-1', 'req-1', own, 'none')).toEqual({ type: 'none' });
  });

  it('inherits from the nearest folder that has auth', () => {
    const cols = [makeCollection({ auth: folderAuth })];
    expect(resolveEffectiveAuth(cols, 'col-1', 'req-1', own, 'inherit')).toEqual(folderAuth);
  });

  it('inherits from the collection when the folder inherits too', () => {
    const cols = [makeCollection({ authInheritance: 'inherit' })];
    expect(resolveEffectiveAuth(cols, 'col-1', 'req-1', own, 'inherit')).toEqual(collectionAuth);
    expect(resolveEffectiveAuth(cols, 'col-1', 'req-root', own, 'inherit')).toEqual(collectionAuth);
  });

  it('sends no auth when the folder is set to none', () => {
    const cols = [makeCollection({ authInheritance: 'none' })];
    expect(resolveEffectiveAuth(cols, 'col-1', 'req-1', own, 'inherit')).toEqual({ type: 'none' });
  });

  it('keeps the own auth when the request is not in a collection', () => {
    const cols = [makeCollection({ auth: folderAuth })];
    expect(resolveEffectiveAuth(cols, null, 'req-1', own, 'inherit')).toBe(own);
    expect(resolveEffectiveAuth(cols, 'missing', 'req-1', own, 'inherit')).toBe(own);
    expect(resolveEffectiveAuth(cols, 'col-1', undefined, own, 'inherit')).toBe(own);
    expect(resolveEffectiveAuth(cols, 'col-1', 'unknown-id', own, 'inherit')).toBe(own);
  });

  it('lets variables in an inherited auth be substituted', () => {
    setGlobalVariables([{ key: 'authToken', value: 'abc123', enabled: true }]);
    const cols = [makeCollection({ auth: folderAuth })];
    const auth = resolveEffectiveAuth(cols, 'col-1', 'req-1', own, 'inherit');
    const resolved = resolveRequestVariables('http://example.com', { type: 'none', content: '' }, auth);
    expect(resolved.auth.token).toBe('abc123');
    setGlobalVariables([]);
  });
});

describe('resolveRequestVariables: default scheme', () => {
  const body = { type: 'none', content: '' } as BodyState;
  const auth = { type: 'none' } as AuthState;
  const resolve = (url: string) => resolveRequestVariables(url, body, auth).url;

  afterEach(() => setGlobalVariables([]));

  it('uses http:// for a local host and https:// for any other', () => {
    expect(resolve('localhost/ratelimit-api/')).toBe('http://localhost/ratelimit-api/');
    expect(resolve('127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080/x');
    expect(resolve('api.github.com/users')).toBe('https://api.github.com/users');
  });

  it('leaves a URL that has a scheme alone', () => {
    expect(resolve('http://api.github.com')).toBe('http://api.github.com');
    expect(resolve('https://localhost:8443')).toBe('https://localhost:8443');
  });

  it('judges a host held in a variable by its value', () => {
    setGlobalVariables([
      { key: 'local', value: 'localhost:3000', enabled: true },
      { key: 'remote', value: 'api.github.com', enabled: true },
      { key: 'full', value: 'http://api.github.com', enabled: true },
    ]);
    expect(resolve('{{local}}/x')).toBe('http://localhost:3000/x');
    expect(resolve('{{remote}}/x')).toBe('https://api.github.com/x');
    expect(resolve('{{full}}/x')).toBe('http://api.github.com/x');
  });
});

describe('resolveSocketUrl and resolveStreamUrl', () => {
  afterEach(() => setGlobalVariables([]));

  it('gives a WebSocket URL without a scheme ws:// or wss://', () => {
    expect(resolveSocketUrl('localhost:9000/socket')).toBe('ws://localhost:9000/socket');
    expect(resolveSocketUrl('echo.websocket.org')).toBe('wss://echo.websocket.org');
  });

  it('turns an HTTP URL into a WebSocket URL', () => {
    expect(resolveSocketUrl('http://localhost:4000/graphql')).toBe('ws://localhost:4000/graphql');
    expect(resolveSocketUrl('https://api.example.com/graphql')).toBe('wss://api.example.com/graphql');
    expect(resolveSocketUrl('wss://api.example.com/graphql')).toBe('wss://api.example.com/graphql');
  });

  it('gives an SSE URL without a scheme http:// or https://', () => {
    expect(resolveStreamUrl('127.0.0.1:4010/events')).toBe('http://127.0.0.1:4010/events');
    expect(resolveStreamUrl('api.example.com/events')).toBe('https://api.example.com/events');
    expect(resolveStreamUrl('http://api.example.com/events')).toBe('http://api.example.com/events');
  });

  it('judges a host held in a variable by its value', () => {
    setGlobalVariables([
      { key: 'local', value: 'localhost:9000', enabled: true },
      { key: 'remote', value: 'api.example.com', enabled: true },
      { key: 'full', value: 'https://api.example.com', enabled: true },
    ]);
    expect(resolveSocketUrl('{{local}}/ws')).toBe('ws://localhost:9000/ws');
    expect(resolveSocketUrl('{{remote}}/ws')).toBe('wss://api.example.com/ws');
    expect(resolveSocketUrl('{{full}}/ws')).toBe('wss://api.example.com/ws');
    expect(resolveStreamUrl('{{local}}/events')).toBe('http://localhost:9000/events');
    expect(resolveStreamUrl('{{remote}}/events')).toBe('https://api.example.com/events');
  });
});
