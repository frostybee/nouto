import {
  RATE_LIMIT_HEADERS,
  DEFAULT_RATE_LIMIT_TEST,
  validateRateLimitTest,
  buildBurstConfig,
  buildRecoveryConfig,
  recoveryWaitMs,
  parseRetryAfterMs,
  evaluateRateLimitTest,
  hasLimitedResponse,
  rateLimitCaptureHeaders,
  rateLimitExpectations,
  applyRateLimitExpectations,
  countRateLimitOutcomes,
  describeRateLimitTest,
  rateLimitKeepsDetails,
} from './rateLimitTest';
import type { BenchmarkIteration, RateLimitTestConfig, RateLimitTestVerdict } from '../types';

const test3: RateLimitTestConfig = { ...DEFAULT_RATE_LIMIT_TEST, limit: 3, extraRequests: 2 };

/** Build a burst from statuses. Each request starts 100ms after the previous one and takes 10ms. */
function burst(statuses: number[], headers: (i: number, status: number) => Record<string, string> = () => ({})): BenchmarkIteration[] {
  return statuses.map((status, i) => ({
    iteration: i + 1,
    status,
    statusText: '',
    duration: 10,
    size: 0,
    success: true,
    timestamp: 1000 + i * 100,
    headers: headers(i, status),
  }));
}

/** A limiter that allows `limit` requests and sends the usual headers. */
const limiterHeaders = (limit: number) => (i: number, status: number) => ({
  'X-RateLimit-Remaining': String(Math.max(0, limit - 1 - i)),
  ...(status === 429 ? { 'Retry-After': '60' } : {}),
});

const check = (verdict: RateLimitTestVerdict, id: string) => verdict.checks.find((c) => c.id === id)!;
const states = (verdict: RateLimitTestVerdict) => verdict.checks.map((c) => `${c.id}:${c.state}`);

describe('validateRateLimitTest', () => {
  it('accepts the defaults', () => {
    expect(validateRateLimitTest(DEFAULT_RATE_LIMIT_TEST)).toBeNull();
  });

  it.each([
    [{ limit: 0 }, 'Limit must be'],
    [{ limit: 2.5 }, 'Limit must be'],
    [{ windowSeconds: 0 }, 'Window must be'],
    [{ extraRequests: 0 }, 'Extra requests must be'],
    [{ intervalMs: -1 }, 'Interval must be'],
    [{ limitedStatus: 99 }, 'Limited status must be'],
    [{ limit: 9999, extraRequests: 2 }, 'must be 10000 or less'],
  ])('rejects %j', (overrides, message) => {
    expect(validateRateLimitTest({ ...DEFAULT_RATE_LIMIT_TEST, ...overrides })).toContain(message);
  });

  it('rejects an interval that spreads the requests over a whole window', () => {
    // 5 requests, 15s apart: the last starts 60s after the first
    const error = validateRateLimitTest({ ...test3, windowSeconds: 60, intervalMs: 15000 });
    expect(error).toBe('Sending the requests takes 60s, which is not shorter than the 60s window. Lower the interval.');
  });

  it('accepts an interval that keeps the requests inside the window', () => {
    expect(validateRateLimitTest({ ...test3, windowSeconds: 60, intervalMs: 14000 })).toBeNull();
  });
});

describe('buildBurstConfig and buildRecoveryConfig', () => {
  it('sends limit plus extra requests and counts the limited status as success', () => {
    expect(buildBurstConfig({ ...test3, intervalMs: 200 })).toEqual({
      iterations: 5,
      concurrency: 1,
      delayBetweenMs: 0,
      intervalMs: 200,
      expectedStatus: '2xx, 429',
      captureHeaders: RATE_LIMIT_HEADERS,
      captureDetails: true,
    });
  });

  it('keeps response details for a test of up to 200 requests, and not above', () => {
    const atLimit = { ...test3, limit: 198, extraRequests: 2 };
    const over = { ...test3, limit: 199, extraRequests: 2 };

    expect(rateLimitKeepsDetails(atLimit)).toBe(true);
    expect(buildBurstConfig(atLimit).captureDetails).toBe(true);
    expect(buildRecoveryConfig(atLimit).captureDetails).toBe(true);

    expect(rateLimitKeepsDetails(over)).toBe(false);
    expect(buildBurstConfig(over)).not.toHaveProperty('captureDetails');
    expect(buildRecoveryConfig(over)).not.toHaveProperty('captureDetails');
  });

  it('uses the configured limited status', () => {
    expect(buildBurstConfig({ ...test3, limitedStatus: 503 }).expectedStatus).toBe('2xx, 503');
  });

  it('sends one request for recovery, where a limited response is a failure', () => {
    const config = buildRecoveryConfig(test3);
    expect(config.iterations).toBe(1);
    expect(config.expectedStatus).toBeUndefined();
    expect(config.captureHeaders).toEqual(RATE_LIMIT_HEADERS);
  });
});

describe('extra headers', () => {
  it('captures the standard headers when there are no extra ones', () => {
    expect(rateLimitCaptureHeaders({})).toEqual(RATE_LIMIT_HEADERS);
    expect(rateLimitCaptureHeaders({ extraHeaders: [] })).toEqual(RATE_LIMIT_HEADERS);
  });

  it('adds extra headers after the standard ones, trimmed and without repeats', () => {
    const names = rateLimitCaptureHeaders({
      extraHeaders: [' X-Rate-Limit-Remaining ', 'retry-after', '', 'X-Quota-Used', 'x-quota-used'],
    });
    expect(names).toEqual([...RATE_LIMIT_HEADERS, 'X-Rate-Limit-Remaining', 'X-Quota-Used']);
  });

  it('records them in both the burst and the recovery request', () => {
    const withExtra = { ...test3, extraHeaders: ['X-Quota-Used'] };
    expect(buildBurstConfig(withExtra).captureHeaders).toEqual([...RATE_LIMIT_HEADERS, 'X-Quota-Used']);
    expect(buildRecoveryConfig(withExtra).captureHeaders).toEqual([...RATE_LIMIT_HEADERS, 'X-Quota-Used']);
  });

  it('checks the countdown on a remaining header spelled another way', () => {
    const verdict = evaluateRateLimitTest(
      { ...test3, extraHeaders: ['X-Rate-Limit-Remaining'] },
      burst([200, 200, 200, 429, 429], (i) => ({ 'X-Rate-Limit-Remaining': String(Math.max(0, 2 - i)) })),
    );
    expect(check(verdict, 'remaining')).toMatchObject({
      label: 'X-Rate-Limit-Remaining counts down to 0',
      state: 'pass',
      detail: 'Values on accepted requests: 2, 1, 0',
    });
  });

  it('prefers X-RateLimit-Remaining when both spellings are present', () => {
    const verdict = evaluateRateLimitTest(
      test3,
      burst([200, 200, 200, 429, 429], (i) => ({
        'RateLimit-Remaining': '9',
        'X-RateLimit-Remaining': String(Math.max(0, 2 - i)),
      })),
    );
    expect(check(verdict, 'remaining')).toMatchObject({ label: 'X-RateLimit-Remaining counts down to 0', state: 'pass' });
  });
});

describe('parseRetryAfterMs', () => {
  it('reads a number of seconds', () => {
    expect(parseRetryAfterMs('60', 0)).toBe(60000);
    expect(parseRetryAfterMs(' 1.5 ', 0)).toBe(1500);
  });

  it('reads an HTTP date relative to when the response arrived', () => {
    const receivedAt = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:30 GMT', receivedAt)).toBe(30000);
  });

  it('returns 0 for a date in the past', () => {
    const receivedAt = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:00 GMT', receivedAt)).toBe(0);
  });

  it('returns null for a missing or unreadable value', () => {
    expect(parseRetryAfterMs(undefined, 0)).toBeNull();
    expect(parseRetryAfterMs('soon', 0)).toBeNull();
  });
});

describe('recoveryWaitMs', () => {
  it('waits for the Retry-After of the last limited response, plus a one second margin', () => {
    const iterations = burst([200, 200, 200, 429, 429], limiterHeaders(3));
    // The last response arrived at 1000 + 400 + 10 = 1410
    expect(recoveryWaitMs(test3, iterations, 1410)).toEqual({ waitMs: 61000, source: 'retry-after' });
    expect(recoveryWaitMs(test3, iterations, 2410)).toEqual({ waitMs: 60000, source: 'retry-after' });
  });

  it('matches the Retry-After header in any letter case', () => {
    const iterations = burst([200, 429], (_i, status): Record<string, string> => (status === 429 ? { 'retry-after': '5' } : {}));
    expect(recoveryWaitMs(test3, iterations, 1110)).toEqual({ waitMs: 6000, source: 'retry-after' });
  });

  it('waits a full window after the last response when there is no Retry-After', () => {
    const iterations = burst([200, 200, 200, 429, 429]);
    expect(recoveryWaitMs({ ...test3, windowSeconds: 10 }, iterations, 1410)).toEqual({ waitMs: 11000, source: 'window' });
  });

  it('never returns a negative wait', () => {
    const iterations = burst([200, 429], limiterHeaders(1));
    expect(recoveryWaitMs(test3, iterations, 10_000_000).waitMs).toBe(0);
  });
});

describe('evaluateRateLimitTest', () => {
  it('passes a correct limiter', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429], limiterHeaders(3)));
    expect(verdict.passed).toBe(true);
    expect(verdict.summary).toBe('3 requests accepted, first 429 at request 4 (+300ms), Retry-After: 60');
    expect(states(verdict)).toEqual([
      'accepted:pass',
      'limited:pass',
      'retryAfter:pass',
      'remaining:pass',
      'limitHeader:skipped',
      'reset:skipped',
      'window:pass',
      'recovery:skipped',
    ]);
    expect(check(verdict, 'window').detail).toBe('Sent over 0.4s, inside the 60s window');
    expect(check(verdict, 'remaining').detail).toBe('Values on accepted requests: 2, 1, 0');
  });

  it('fails an API with no limiter', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 200, 200]));
    expect(verdict.passed).toBe(false);
    expect(verdict.summary).toBe('5 requests accepted, none limited');
    expect(check(verdict, 'accepted')).toMatchObject({
      state: 'fail',
      detail: 'All 5 requests were accepted. No request returned 429',
    });
    expect(check(verdict, 'limited').state).toBe('skipped');
    expect(check(verdict, 'retryAfter').state).toBe('skipped');
  });

  it('fails a limiter that allows one request too many', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 200, 429]));
    expect(verdict.passed).toBe(false);
    expect(check(verdict, 'accepted').detail).toBe('4 requests accepted before the first 429, expected 3');
  });

  it('fails a limiter that allows one request too few', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 429, 429, 429]));
    expect(verdict.passed).toBe(false);
    expect(check(verdict, 'accepted').detail).toBe('2 requests accepted before the first 429, expected 3');
  });

  it('fails when the first request is already limited', () => {
    const verdict = evaluateRateLimitTest(test3, burst([429, 429, 429, 429, 429]));
    expect(verdict.passed).toBe(false);
    expect(verdict.summary).toBe('0 requests accepted, first 429 at request 1 (+0ms)');
  });

  it('fails when a request is accepted after the limit was reached', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 200]));
    expect(verdict.passed).toBe(false);
    expect(check(verdict, 'accepted').state).toBe('pass');
    expect(check(verdict, 'limited')).toMatchObject({
      state: 'fail',
      detail: 'Request 5 returned 200 after the limit was reached',
    });
  });

  it('fails when a request errors before the limit', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 500, 200, 429, 429]));
    expect(verdict.passed).toBe(false);
    expect(check(verdict, 'accepted').detail).toBe('Request 2 returned 500, which is neither accepted nor limited');
  });

  it('reports a request that got no response', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 0, 200, 429, 429]));
    expect(check(verdict, 'accepted').detail).toBe('Request 2 got no response, which is neither accepted nor limited');
  });

  it('warns, without failing, when Retry-After is missing', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429]));
    expect(verdict.passed).toBe(true);
    expect(check(verdict, 'retryAfter').state).toBe('warn');
    expect(check(verdict, 'retryAfter').detail).toContain('Missing on 2 of 2 limited responses');
    expect(verdict.summary).toBe('3 requests accepted, first 429 at request 4 (+300ms)');
  });

  it('skips the remaining check when the header is absent', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429]));
    expect(check(verdict, 'remaining')).toMatchObject({
      state: 'skipped',
      detail: 'The accepted responses have no X-RateLimit-Remaining header',
    });
  });

  it('warns, and does not fail, when some accepted responses lack the remaining header', () => {
    // An error handler builds the 409s, so only the 201 and the 429s carry the header
    const verdict = evaluateRateLimitTest(
      test3,
      burst([201, 409, 409, 429, 429], (i, status): Record<string, string> => (status === 409 ? {} : { 'X-RateLimit-Remaining': i === 0 ? '2' : '0' })),
    );
    expect(verdict.passed).toBe(true);
    expect(check(verdict, 'remaining')).toMatchObject({
      state: 'warn',
      detail: "Missing on 2 of 3 accepted responses (status 409), so the countdown can't be confirmed. Values present: 2",
    });
  });

  it('still fails when the values that are present do not fall', () => {
    const verdict = evaluateRateLimitTest(
      test3,
      burst([200, 409, 200, 429, 429], (_i, status): Record<string, string> => (status === 409 ? {} : { 'X-RateLimit-Remaining': '2' })),
    );
    expect(check(verdict, 'remaining').state).toBe('fail');
    expect(check(verdict, 'remaining').detail).toContain('The value does not fall with each request');
  });

  it('fails the remaining check when the value does not fall, without failing the test', () => {
    const verdict = evaluateRateLimitTest(
      test3,
      burst([200, 200, 200, 429, 429], (i) => ({ 'X-RateLimit-Remaining': ['2', '2', '0', '0', '0'][i] })),
    );
    expect(check(verdict, 'remaining')).toMatchObject({
      state: 'fail',
      detail: 'Values on accepted requests: 2, 2, 0. The value does not fall with each request',
    });
    expect(verdict.passed).toBe(true);
  });

  it('fails the remaining check when the last accepted request does not report 0', () => {
    const verdict = evaluateRateLimitTest(
      test3,
      burst([200, 200, 200, 429, 429], (i) => ({ 'X-RateLimit-Remaining': String(3 - i) })),
    );
    expect(check(verdict, 'remaining').detail).toBe(
      'Values on accepted requests: 3, 2, 1. The last accepted request does not report 0',
    );
  });

  it('warns, without changing the verdict, when sending took as long as the window', () => {
    // Slow responses, no interval: 7 requests spread over 10.5 seconds
    const iterations = burst([200, 200, 200, 200, 200, 200, 200]).map((it, i) => ({ ...it, timestamp: 1000 + i * 1750 }));
    const verdict = evaluateRateLimitTest({ ...DEFAULT_RATE_LIMIT_TEST, windowSeconds: 10 }, iterations);

    expect(check(verdict, 'window')).toMatchObject({
      state: 'warn',
      detail:
        'Sending took 10.5s, not shorter than the 10s window, so the limit may have reset during the test. ' +
        'Set an interval so requests are sent without waiting for responses, or test a longer window',
    });
    expect(verdict.passed).toBe(false);

    // A passing burst still passes; the warning tells the reader not to rely on it
    const slowLimiter = burst([200, 200, 200, 429, 429]).map((it, i) => ({ ...it, timestamp: 1000 + i * 3000 }));
    const passing = evaluateRateLimitTest({ ...test3, windowSeconds: 10 }, slowLimiter);
    expect(check(passing, 'window').state).toBe('warn');
    expect(passing.passed).toBe(true);
  });

  it('measures the send time from the first request start to the last', () => {
    // Starts are 100ms apart, so 5 requests span 400ms: inside a 1s window
    const verdict = evaluateRateLimitTest({ ...test3, windowSeconds: 1 }, burst([200, 200, 200, 429, 429]));
    expect(check(verdict, 'window')).toMatchObject({ state: 'pass', detail: 'Sent over 0.4s, inside the 1s window' });
  });

  it('uses the configured limited status', () => {
    const verdict = evaluateRateLimitTest({ ...test3, limitedStatus: 503 }, burst([200, 200, 200, 503, 503]));
    expect(verdict.passed).toBe(true);
    expect(verdict.summary).toContain('first 503 at request 4');
  });

  it('judges responses in send order, whatever order they arrived in', () => {
    const iterations = burst([200, 200, 200, 429, 429]).reverse();
    expect(evaluateRateLimitTest(test3, iterations).passed).toBe(true);
  });

  describe('recovery', () => {
    const recoveryTest = { ...test3, checkRecovery: true };
    const limiterBurst = () => burst([200, 200, 200, 429, 429], limiterHeaders(3));
    const recovery = (status: number): BenchmarkIteration => ({
      iteration: 6, status, statusText: '', duration: 10, size: 0, success: status < 400, timestamp: 70000,
    });

    it('passes when the request after the wait is accepted', () => {
      const verdict = evaluateRateLimitTest(recoveryTest, limiterBurst(), { recoveryIteration: recovery(200) });
      expect(verdict.passed).toBe(true);
      expect(check(verdict, 'recovery')).toMatchObject({
        state: 'pass',
        detail: 'The request sent after the wait returned 200',
      });
    });

    it('fails when the request after the wait is still limited', () => {
      const verdict = evaluateRateLimitTest(recoveryTest, limiterBurst(), { recoveryIteration: recovery(429) });
      expect(verdict.passed).toBe(false);
      expect(check(verdict, 'recovery').state).toBe('fail');
    });

    it('is skipped when the wait was cancelled', () => {
      const verdict = evaluateRateLimitTest(recoveryTest, limiterBurst(), { recoveryCancelled: true });
      expect(check(verdict, 'recovery')).toMatchObject({
        state: 'skipped',
        detail: 'Cancelled before the recovery request finished',
      });
    });

    it('is skipped when no request was limited', () => {
      const verdict = evaluateRateLimitTest(recoveryTest, burst([200, 200, 200, 200, 200]));
      expect(check(verdict, 'recovery').detail).toBe('Not run, because no request was limited');
      expect(verdict.passed).toBe(false);
    });
  });
});

describe('responses the limiter lets through', () => {
  it('counts a 401 or 409 as accepted, so /login and /register can be tested', () => {
    // Repeated registration: the first succeeds, the rest are duplicates, then the limit applies
    const verdict = evaluateRateLimitTest(test3, burst([201, 409, 409, 429, 429]));
    expect(verdict.passed).toBe(true);
    expect(check(verdict, 'accepted')).toMatchObject({
      state: 'pass',
      detail:
        '3 requests accepted, then request 4 returned 429. Responses with status 409 count as accepted: the limiter let them through',
    });
  });

  it('still treats a server error or no response as neither accepted nor limited', () => {
    expect(check(evaluateRateLimitTest(test3, burst([200, 500, 200, 429, 429])), 'accepted').state).toBe('fail');
    expect(check(evaluateRateLimitTest(test3, burst([200, 0, 200, 429, 429])), 'accepted').state).toBe('fail');
  });

  it('marks a 401 before the limit as meeting the expectation, and counts it as accepted', () => {
    const rows = burst([401, 401, 401, 429, 429]);
    expect(rateLimitExpectations(test3, rows).map((e) => e.met)).toEqual([true, true, true, true, true]);
    expect(countRateLimitOutcomes(test3, rows)).toEqual({ accepted: 3, limited: 2, other: 0 });
  });

  it('points at the token when every response is a 401 and nothing is limited', () => {
    const verdict = evaluateRateLimitTest(test3, burst([401, 401, 401, 401, 401]));
    expect(verdict.passed).toBe(false);
    expect(verdict.hint).toBe(
      'No request was limited, and every response was a 401. The requests may be rejected before they reach ' +
        'the limiter, for example by an expired or missing token. Send the request once and check its response.',
    );
  });
});

describe('window restart during the test', () => {
  // A fixed window aligned to the clock: the test starts with one request left in the old window
  const straddling = (extra: (i: number) => Record<string, string> = () => ({})) =>
    burst([200, 200, 200, 200, 429], (i) => ({
      'X-RateLimit-Remaining': ['0', '2', '1', '0', '0'][i],
      ...extra(i),
    }));

  it('warns and explains when the remaining count goes back up', () => {
    const verdict = evaluateRateLimitTest(test3, straddling());
    expect(check(verdict, 'window')).toMatchObject({
      state: 'warn',
      detail:
        'The window restarted between request 1 and request 2 (X-RateLimit-Remaining went from 0 to 2), ' +
        'so the requests were counted in two windows. Run the test again',
    });
    expect(verdict.hint).toContain('The rate limit window restarted while the test was running');
    expect(verdict.passed).toBe(false);
  });

  it('detects it from X-RateLimit-Reset when there is no remaining header', () => {
    const rows = burst([200, 200, 200, 200, 429], (i) => ({ 'X-RateLimit-Reset': i === 0 ? '1762700400' : '1762700460' }));
    expect(check(evaluateRateLimitTest(test3, rows), 'window').detail).toContain(
      'between request 1 and request 2 (X-RateLimit-Reset moved from 1762700400 to 1762700460)',
    );
  });

  it('does not mistake a reset that creeps forward, as a sliding window does, for a restart', () => {
    const rows = burst([200, 200, 200, 429, 429], (i) => ({ 'X-RateLimit-Reset': String(1762700460 + i) }));
    expect(check(evaluateRateLimitTest(test3, rows), 'window').state).toBe('pass');
  });

  it('does not report a restart for a normal countdown', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429], limiterHeaders(3)));
    expect(check(verdict, 'window').state).toBe('pass');
    expect(verdict).not.toHaveProperty('hint');
  });
});

describe('X-RateLimit-Limit and X-RateLimit-Reset checks', () => {
  // Responses arrive 10ms after they start; the first starts at 1000ms
  const resetAt = (secondsAfterStart: number) => String(1_800_000_000 + secondsAfterStart);
  const at = (rows: BenchmarkIteration[]) => rows.map((it, i) => ({ ...it, timestamp: 1_800_000_000_000 + i * 100 }));

  it('passes when the limit header matches the tested limit', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429], () => ({ 'X-RateLimit-Limit': '3' })));
    expect(check(verdict, 'limitHeader')).toMatchObject({ label: 'X-RateLimit-Limit is 3', state: 'pass' });
  });

  it('fails, without changing the verdict, when the limit header differs', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429], () => ({ 'X-RateLimit-Limit': '60' })));
    expect(check(verdict, 'limitHeader')).toMatchObject({
      state: 'fail',
      detail:
        'Request 1 reports a limit of 60, but the test expects 3. The request may be counted under a different limit, such as the one for another role',
    });
    expect(verdict.passed).toBe(true);
  });

  it('hints at the reported limit when the test fails and the header disagrees', () => {
    // The API limits at 3 and says so; the test was run with a limit of 5
    const verdict = evaluateRateLimitTest(
      { ...test3, limit: 5 },
      burst([200, 200, 200, 429, 429, 429, 429], () => ({ 'X-RateLimit-Limit': '3' })),
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.hint).toBe(
      'The API reports a limit of 3 in X-RateLimit-Limit, not 5. Check the Limit you entered, or that the ' +
        'request is counted under the limit you mean to test, such as the one for its role.',
    );
  });

  it('gives no such hint when the test passes despite a wrong limit header', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429], () => ({ 'X-RateLimit-Limit': '60' })));
    expect(verdict).not.toHaveProperty('hint');
  });

  it('passes when the reset time is inside the window and matches Retry-After', () => {
    const rows = at(burst([200, 200, 200, 429, 429], (_i, status) => ({
      'X-RateLimit-Reset': resetAt(42),
      ...(status === 429 ? { 'Retry-After': '42' } : {}),
    })));
    expect(check(evaluateRateLimitTest(test3, rows), 'reset')).toMatchObject({
      state: 'pass',
      detail: `X-RateLimit-Reset: ${resetAt(42)}`,
    });
  });

  it('warns when the reset time is in the past', () => {
    const rows = at(burst([200, 200, 200, 429, 429], () => ({ 'X-RateLimit-Reset': resetAt(-30) })));
    expect(check(evaluateRateLimitTest(test3, rows), 'reset')).toMatchObject({ state: 'warn' });
    expect(check(evaluateRateLimitTest(test3, rows), 'reset').detail).toContain('is in the past');
  });

  it('warns when the reset time is further away than one window', () => {
    const rows = at(burst([200, 200, 200, 429, 429], () => ({ 'X-RateLimit-Reset': resetAt(600) })));
    expect(check(evaluateRateLimitTest(test3, rows), 'reset').detail).toContain('is 600s away, longer than the 60s window');
  });

  it('warns when the reset time and Retry-After disagree', () => {
    const rows = at(burst([200, 200, 200, 429, 429], (_i, status) => ({
      'X-RateLimit-Reset': resetAt(42),
      ...(status === 429 ? { 'Retry-After': '10' } : {}),
    })));
    const detail = check(evaluateRateLimitTest(test3, rows), 'reset').detail;
    expect(detail).toContain('Request 4: X-RateLimit-Reset is 42s away, but Retry-After says 10s');
    expect(detail).toContain("compares the server's time with this computer's clock");
  });

  it('accepts a reset given as seconds from now', () => {
    const rows = at(burst([200, 200, 200, 429, 429], (_i, status) => ({
      'X-RateLimit-Reset': '42',
      ...(status === 429 ? { 'Retry-After': '42' } : {}),
    })));
    expect(check(evaluateRateLimitTest(test3, rows), 'reset').state).toBe('pass');
  });

  it('allows a few seconds of clock difference', () => {
    const rows = at(burst([200, 200, 200, 429, 429], (_i, status) => ({
      'X-RateLimit-Reset': resetAt(44),
      ...(status === 429 ? { 'Retry-After': '42' } : {}),
    })));
    expect(check(evaluateRateLimitTest(test3, rows), 'reset').state).toBe('pass');
  });

  it('skips both checks when the headers are absent, and the reset check when it is not a number', () => {
    const none = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429]));
    expect(check(none, 'limitHeader').state).toBe('skipped');
    expect(check(none, 'reset').detail).toBe('The responses have no X-RateLimit-Reset header');

    const text = evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429], () => ({ 'X-RateLimit-Reset': 'soon' })));
    expect(check(text, 'reset')).toMatchObject({ state: 'skipped', detail: 'X-RateLimit-Reset is not a number' });
  });
});

describe('hints', () => {
  it('lists common causes when no request was limited', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 200, 200, 200, 200]));
    expect(verdict.hint).toBe(
      'No request was limited. Common causes: the real limit is higher than 3, the limiter is not enabled ' +
        'on this route, or it counts requests per API key or user and this request does not send one.',
    );
  });

  it('points at earlier requests in the window when too few were accepted', () => {
    const verdict = evaluateRateLimitTest(test3, burst([200, 429, 429, 429, 429]));
    expect(verdict.hint).toContain('Requests sent earlier in the same window count too');
    expect(evaluateRateLimitTest(test3, burst([429, 429, 429, 429, 429])).hint).toContain('run the test again');
  });

  it('says the limit was used up before the test when the first request is limited', () => {
    const verdict = evaluateRateLimitTest(
      test3,
      burst([429, 429, 429, 429, 429], () => ({ 'Retry-After': '8', 'X-RateLimit-Remaining': '0' })),
    );
    expect(verdict.hint).toBe(
      'The first request was already limited, so the limit was used up before the test started. ' +
        'Requests sent earlier in the same window count too, including a previous run of this test. ' +
        'Wait 8 seconds (the Retry-After value) for the window to reset and run the test again ' +
        'before concluding that the limit is wrong.',
    );
    // No accepted response exists, so the header is not what is missing
    expect(check(verdict, 'remaining')).toMatchObject({
      state: 'skipped',
      detail: 'No request was accepted, so there is no countdown to check',
    });
  });

  it('reports a used-up window and a wrong limit together', () => {
    // A /login route limited to 5, tested with a limit of 12 right after another run
    const verdict = evaluateRateLimitTest(
      { ...test3, limit: 12 },
      burst(Array(14).fill(429), () => ({ 'Retry-After': '8', 'X-RateLimit-Limit': '5', 'X-RateLimit-Remaining': '0' })),
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.hint).toContain('The first request was already limited');
    expect(verdict.hint).toContain('Wait 8 seconds');
    expect(verdict.hint).toContain('The API reports a limit of 5 in X-RateLimit-Limit, not 12.');
  });

  it('gives the wait without a number when Retry-After is missing', () => {
    const verdict = evaluateRateLimitTest(test3, burst([429, 429, 429, 429, 429]));
    expect(verdict.hint).toContain('Wait for the window to reset and run the test again');
  });

  it('gives no hint for a passing test, a limit that is too high, or an error', () => {
    expect(evaluateRateLimitTest(test3, burst([200, 200, 200, 429, 429]))).not.toHaveProperty('hint');
    expect(evaluateRateLimitTest(test3, burst([200, 200, 200, 200, 429]))).not.toHaveProperty('hint');
    expect(evaluateRateLimitTest(test3, burst([200, 500, 200, 429, 429]))).not.toHaveProperty('hint');
    expect(evaluateRateLimitTest(test3, burst([500, 500, 500, 500, 500]))).not.toHaveProperty('hint');
  });
});

describe('rateLimitExpectations', () => {
  const summary = (statuses: number[], burstCount?: number) =>
    rateLimitExpectations(test3, burst(statuses), burstCount).map((e) => `${e.expected}:${e.met ? 'met' : 'missed'}`);

  it('expects the first limit requests accepted and the rest limited', () => {
    expect(summary([200, 200, 200, 429, 429])).toEqual([
      'accepted:met', 'accepted:met', 'accepted:met', 'limited:met', 'limited:met',
    ]);
  });

  it('flags requests that were accepted but should have been limited', () => {
    expect(summary([200, 200, 200, 200, 200])).toEqual([
      'accepted:met', 'accepted:met', 'accepted:met', 'limited:missed', 'limited:missed',
    ]);
  });

  it('flags requests that were limited too early, and errors', () => {
    expect(summary([200, 429, 0, 429, 500])).toEqual([
      'accepted:met', 'accepted:missed', 'accepted:missed', 'limited:met', 'limited:missed',
    ]);
  });

  it('expects a request after the burst, the recovery request, to be accepted', () => {
    expect(summary([200, 200, 200, 429, 429, 200], 5)[5]).toBe('accepted:met');
    expect(summary([200, 200, 200, 429, 429, 429], 5)[5]).toBe('accepted:missed');
  });

  it('applyRateLimitExpectations sets success to whether the expectation was met', () => {
    const applied = applyRateLimitExpectations(test3, burst([200, 200, 200, 200, 429]));
    expect(applied.map((it) => it.success)).toEqual([true, true, true, false, true]);
    expect(applied[3].status).toBe(200);
  });

  it('applyRateLimitExpectations keeps the response details of each row', () => {
    const details = { headers: { 'retry-after': '60' }, bodyKind: 'empty' as const };
    const rows = burst([200, 200, 200, 200, 429]).map((it) => ({ ...it, details }));
    expect(applyRateLimitExpectations(test3, rows).every((it) => it.details === details)).toBe(true);
  });
});

describe('countRateLimitOutcomes', () => {
  it('counts accepted, limited and other responses', () => {
    expect(countRateLimitOutcomes(test3, burst([200, 201, 429, 500, 0, 429]))).toEqual({ accepted: 2, limited: 2, other: 2 });
  });
});

describe('describeRateLimitTest', () => {
  it('states the settings in one line', () => {
    expect(describeRateLimitTest(test3)).toBe(
      'limit of 3 requests per 60s, 5 requests sent, each request sent when the previous one finished, ' +
        'limited status 429, recovery check off',
    );
    expect(describeRateLimitTest({ ...test3, limit: 1, intervalMs: 200, checkRecovery: true })).toBe(
      'limit of 1 request per 60s, 3 requests sent, 200ms between request starts, limited status 429, recovery check on',
    );
  });
});

describe('hasLimitedResponse', () => {
  it('tells whether the burst hit the limit', () => {
    expect(hasLimitedResponse(test3, burst([200, 429]))).toBe(true);
    expect(hasLimitedResponse(test3, burst([200, 200]))).toBe(false);
  });
});
