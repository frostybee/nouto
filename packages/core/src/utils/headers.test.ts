import { findHeaderKey, hasHeader } from './headers';

describe('hasHeader', () => {
  it('finds a header with the exact name', () => {
    expect(hasHeader({ 'Content-Type': 'application/json' }, 'Content-Type')).toBe(true);
  });

  it('finds a header regardless of letter case', () => {
    expect(hasHeader({ 'content-type': 'application/yaml' }, 'Content-Type')).toBe(true);
    expect(hasHeader({ 'CONTENT-TYPE': 'application/yaml' }, 'Content-Type')).toBe(true);
    expect(hasHeader({ 'Content-Type': 'application/yaml' }, 'content-type')).toBe(true);
  });

  it('returns false when the header is absent', () => {
    expect(hasHeader({ Accept: 'application/json' }, 'Content-Type')).toBe(false);
    expect(hasHeader({}, 'Content-Type')).toBe(false);
    expect(hasHeader(undefined, 'Content-Type')).toBe(false);
  });
});

describe('findHeaderKey', () => {
  it('returns the key as stored, whatever its letter case', () => {
    expect(findHeaderKey({ cookie: 'a=1' }, 'Cookie')).toBe('cookie');
    expect(findHeaderKey({ COOKIE: 'a=1' }, 'Cookie')).toBe('COOKIE');
    expect(findHeaderKey({ Cookie: 'a=1' }, 'cookie')).toBe('Cookie');
  });

  it('returns undefined when the header is absent', () => {
    expect(findHeaderKey({ Accept: '*/*' }, 'Cookie')).toBeUndefined();
    expect(findHeaderKey(null, 'Cookie')).toBeUndefined();
  });
});
