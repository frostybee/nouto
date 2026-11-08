import { describe, it, expect, afterEach } from 'vitest';
import { resolveRequestVariables, trimHeaderRows } from './http-helpers';
import { setCollectionScopedHeaders, setGlobalVariables } from '../stores/environment.svelte';
import type { AuthState, BodyState, KeyValue } from '../types';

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
