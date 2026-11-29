import {
  parseExpectedStatus,
  isStatusSpecError,
  pickHeaders,
  elapsedMs,
  computeStatusBreakdown,
} from './benchmarkStatus';
import type { StatusMatcher } from './benchmarkStatus';

function matcher(spec: string): StatusMatcher {
  const parsed = parseExpectedStatus(spec);
  if (parsed === null || isStatusSpecError(parsed)) throw new Error(`expected a matcher for "${spec}"`);
  return parsed;
}

describe('parseExpectedStatus', () => {
  it('returns null for an empty spec', () => {
    expect(parseExpectedStatus('')).toBeNull();
    expect(parseExpectedStatus('  , ')).toBeNull();
    expect(parseExpectedStatus(undefined)).toBeNull();
  });

  it('matches exact codes', () => {
    const m = matcher('429');
    expect(m.matches(429)).toBe(true);
    expect(m.matches(200)).toBe(false);
  });

  it('matches classes in any letter case', () => {
    const m = matcher('2XX');
    expect(m.matches(200)).toBe(true);
    expect(m.matches(204)).toBe(true);
    expect(m.matches(301)).toBe(false);
  });

  it('accepts mixed entries, spaces and a trailing comma', () => {
    const m = matcher(' 2xx , 429 ,');
    expect(m.matches(201)).toBe(true);
    expect(m.matches(429)).toBe(true);
    expect(m.matches(500)).toBe(false);
  });

  it('never matches status 0', () => {
    expect(matcher('2xx, 429').matches(0)).toBe(false);
  });

  it.each(['abc', '6xx', '99', '0', '4x', '2xx; 429'])('reports an error for "%s"', (spec) => {
    const parsed = parseExpectedStatus(spec);
    expect(isStatusSpecError(parsed)).toBe(true);
  });

  it('names the invalid entry in the error', () => {
    expect(parseExpectedStatus('2xx, nope')).toEqual({
      error: '"nope" is not a status code (429) or a class (2xx)',
    });
  });
});

describe('pickHeaders', () => {
  const all = { 'x-ratelimit-remaining': '2', 'Retry-After': '60', 'set-cookie': ['a=1', 'b=2'] };

  it('returns undefined when no names are given', () => {
    expect(pickHeaders(all, undefined)).toBeUndefined();
    expect(pickHeaders(all, [])).toBeUndefined();
  });

  it('matches names in any letter case and keys the result by the name given', () => {
    expect(pickHeaders(all, ['X-RateLimit-Remaining', 'retry-after'])).toEqual({
      'X-RateLimit-Remaining': '2',
      'retry-after': '60',
    });
  });

  it('leaves out headers the response lacks', () => {
    expect(pickHeaders(all, ['X-Missing'])).toEqual({});
    expect(pickHeaders(undefined, ['X-Missing'])).toEqual({});
  });

  it('joins repeated header values', () => {
    expect(pickHeaders(all, ['Set-Cookie'])).toEqual({ 'Set-Cookie': 'a=1, b=2' });
  });
});

describe('elapsedMs', () => {
  it('returns an empty list for no iterations', () => {
    expect(elapsedMs([])).toEqual([]);
  });

  it('measures from the earliest timestamp, whatever the order', () => {
    expect(elapsedMs([{ timestamp: 1500 }, { timestamp: 1000 }, { timestamp: 1212 }])).toEqual([500, 0, 212]);
  });
});

describe('computeStatusBreakdown', () => {
  it('returns an empty list for no iterations', () => {
    expect(computeStatusBreakdown([])).toEqual([]);
  });

  it('groups by status with count, mean and success, sorted ascending', () => {
    const breakdown = computeStatusBreakdown([
      { status: 429, duration: 5, success: true },
      { status: 200, duration: 40, success: true },
      { status: 0, duration: 30000, success: false },
      { status: 200, duration: 43, success: true },
      { status: 429, duration: 8, success: true },
    ]);
    expect(breakdown).toEqual([
      { status: 0, count: 1, mean: 30000, success: false },
      { status: 200, count: 2, mean: 41.5, success: true },
      { status: 429, count: 2, mean: 6.5, success: true },
    ]);
  });
});
