import { findHeaderKey } from '../utils/headers';
import { elapsedMs } from './benchmarkStatus';
import { DETAILS_MAX_REQUESTS } from './benchmarkDetails';
import type {
  BenchmarkConfig,
  BenchmarkIteration,
  RateLimitCheck,
  RateLimitExpectation,
  RateLimitTestConfig,
  RateLimitTestVerdict,
} from '../types';

/** Response headers a rate limit test records for every request. */
export const RATE_LIMIT_HEADERS = [
  'X-RateLimit-Limit',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  'Retry-After',
  'RateLimit',
  'RateLimit-Policy',
];

export const DEFAULT_RATE_LIMIT_TEST: RateLimitTestConfig = {
  limit: 5,
  windowSeconds: 60,
  extraRequests: 2,
  intervalMs: 0,
  limitedStatus: 429,
  checkRecovery: false,
};

/**
 * The response headers a test records: the standard rate limit headers, then the
 * test's extra headers. A name already in the list, in any letter case, is not repeated.
 */
export function rateLimitCaptureHeaders(test: Pick<RateLimitTestConfig, 'extraHeaders'>): string[] {
  const names = [...RATE_LIMIT_HEADERS];
  for (const raw of test.extraHeaders ?? []) {
    const name = raw.trim();
    if (name && !names.some((existing) => existing.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  return names;
}

/** Added to the wait before the recovery request, so it lands after the reset and not on it. */
const RECOVERY_MARGIN_MS = 1000;

const isWholeNumber = (value: number) => Number.isInteger(value);

/** Returns what is wrong with the settings, or null when the test can run. */
export function validateRateLimitTest(test: RateLimitTestConfig): string | null {
  if (!isWholeNumber(test.limit) || test.limit < 1) return 'Limit must be a whole number, 1 or more';
  if (!isWholeNumber(test.windowSeconds) || test.windowSeconds < 1) return 'Window must be a whole number of seconds, 1 or more';
  if (!isWholeNumber(test.extraRequests) || test.extraRequests < 1) return 'Extra requests must be a whole number, 1 or more';
  if (!isWholeNumber(test.intervalMs) || test.intervalMs < 0) return 'Interval must be a whole number of milliseconds, 0 or more';
  if (!isWholeNumber(test.limitedStatus) || test.limitedStatus < 100 || test.limitedStatus > 599) {
    return 'Limited status must be a status code from 100 to 599';
  }
  if (test.limit + test.extraRequests > 10000) return 'Limit plus extra requests must be 10000 or less';

  // The last request starts (count - 1) intervals after the first
  const sendSpanMs = (test.limit + test.extraRequests - 1) * test.intervalMs;
  if (sendSpanMs >= test.windowSeconds * 1000) {
    return `Sending the requests takes ${formatSeconds(sendSpanMs)}, which is not shorter than the ${test.windowSeconds}s window. Lower the interval.`;
  }
  return null;
}

/**
 * Whether the test is small enough to keep each response's headers and body preview,
 * which the results show when a row is expanded.
 */
export function rateLimitKeepsDetails(test: Pick<RateLimitTestConfig, 'limit' | 'extraRequests'>): boolean {
  return test.limit + test.extraRequests <= DETAILS_MAX_REQUESTS;
}

/** The benchmark run that sends `limit + extraRequests` requests. */
export function buildBurstConfig(test: RateLimitTestConfig): BenchmarkConfig {
  return {
    iterations: test.limit + test.extraRequests,
    concurrency: 1,
    delayBetweenMs: 0,
    intervalMs: test.intervalMs,
    expectedStatus: `2xx, ${test.limitedStatus}`,
    captureHeaders: rateLimitCaptureHeaders(test),
    ...(rateLimitKeepsDetails(test) ? { captureDetails: true } : {}),
  };
}

/** The benchmark run that sends the one request after the wait. */
export function buildRecoveryConfig(test: RateLimitTestConfig): BenchmarkConfig {
  return {
    iterations: 1,
    concurrency: 1,
    delayBetweenMs: 0,
    captureHeaders: rateLimitCaptureHeaders(test),
    ...(rateLimitKeepsDetails(test) ? { captureDetails: true } : {}),
  };
}

function header(iteration: BenchmarkIteration, name: string): string | undefined {
  const key = findHeaderKey(iteration.headers, name);
  return key === undefined ? undefined : iteration.headers![key];
}

/**
 * The captured header that reports the requests left in the window. APIs spell it
 * several ways (X-RateLimit-Remaining, X-Rate-Limit-Remaining, RateLimit-Remaining),
 * so names are compared without hyphens and letter case.
 */
function findRemainingHeader(iterations: BenchmarkIteration[]): string | undefined {
  const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const wanted = ['xratelimitremaining', 'ratelimitremaining'];
  for (const target of wanted) {
    for (const iteration of iterations) {
      const key = Object.keys(iteration.headers ?? {}).find((name) => normalize(name) === target);
      if (key) return key;
    }
  }
  return undefined;
}

/**
 * A response the limiter let through: any status other than the limited one, below 500.
 * A 401 or a 409 counts, because the limiter counted that request like any other. This is
 * what makes routes such as /login and /register testable, where repeated requests are
 * rejected for their own reasons. A server error or no response says nothing about the limiter.
 */
function isAccepted(iteration: BenchmarkIteration, test: RateLimitTestConfig): boolean {
  return iteration.status > 0 && iteration.status < 500 && iteration.status !== test.limitedStatus;
}

/** Seconds of tolerance when comparing times reported by the server with the client's clock */
const CLOCK_TOLERANCE_SECONDS = 3;

/** A header value as a number, or undefined when the header is absent or not numeric */
function numericHeader(iteration: BenchmarkIteration, name: string): number | undefined {
  const value = header(iteration, name);
  if (value === undefined || value.trim() === '' || !Number.isFinite(Number(value))) return undefined;
  return Number(value);
}

/** A reset value this large is a Unix timestamp; a small one is a number of seconds from now */
const isEpochSeconds = (value: number) => value > 1_000_000_000;

/**
 * Find where the rate limit window restarted during the burst: the remaining count
 * went up from one request to the next, or the reset time jumped ahead by about a window.
 * A fixed window aligned to the clock restarts on its own schedule, so a test that
 * starts near the end of a window is counted in two.
 */
function findWindowRestart(
  test: RateLimitTestConfig,
  burst: BenchmarkIteration[],
  remainingHeader: string,
): { before: BenchmarkIteration; after: BenchmarkIteration; reason: string } | undefined {
  for (let i = 1; i < burst.length; i++) {
    const before = burst[i - 1];
    const after = burst[i];
    const remainingBefore = numericHeader(before, remainingHeader);
    const remainingAfter = numericHeader(after, remainingHeader);
    if (remainingBefore !== undefined && remainingAfter !== undefined && remainingAfter > remainingBefore) {
      return { before, after, reason: `${remainingHeader} went from ${remainingBefore} to ${remainingAfter}` };
    }
    const resetBefore = numericHeader(before, 'X-RateLimit-Reset');
    const resetAfter = numericHeader(after, 'X-RateLimit-Reset');
    if (
      resetBefore !== undefined &&
      resetAfter !== undefined &&
      isEpochSeconds(resetBefore) &&
      isEpochSeconds(resetAfter) &&
      resetAfter - resetBefore >= test.windowSeconds / 2
    ) {
      return { before, after, reason: `X-RateLimit-Reset moved from ${resetBefore} to ${resetAfter}` };
    }
  }
  return undefined;
}

function isLimited(iteration: BenchmarkIteration, test: RateLimitTestConfig): boolean {
  return iteration.status === test.limitedStatus;
}

/**
 * Parse a Retry-After value: a number of seconds, or an HTTP date.
 * Returns the delay in ms from `receivedAt`, or null when the value is neither.
 */
export function parseRetryAfterMs(value: string | undefined, receivedAt: number): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - receivedAt);
}

/**
 * How long to wait from `now` before sending the recovery request.
 * Uses the Retry-After of the last limited response. Without one, waits a full
 * window after the last request, which is long enough for fixed and sliding windows.
 */
export function recoveryWaitMs(
  test: RateLimitTestConfig,
  burstIterations: BenchmarkIteration[],
  now: number,
): { waitMs: number; source: 'retry-after' | 'window' } {
  const limited = burstIterations.filter((it) => isLimited(it, test));
  const lastLimited = limited[limited.length - 1];
  if (lastLimited) {
    const receivedAt = lastLimited.timestamp + lastLimited.duration;
    const retryAfterMs = parseRetryAfterMs(header(lastLimited, 'Retry-After'), receivedAt);
    if (retryAfterMs !== null) {
      return { waitMs: Math.max(0, receivedAt + retryAfterMs + RECOVERY_MARGIN_MS - now), source: 'retry-after' };
    }
  }
  let lastResponseAt = now;
  if (burstIterations.length > 0) {
    lastResponseAt = Math.max(...burstIterations.map((it) => it.timestamp + it.duration));
  }
  return {
    waitMs: Math.max(0, lastResponseAt + test.windowSeconds * 1000 + RECOVERY_MARGIN_MS - now),
    source: 'window',
  };
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  if (Number.isInteger(seconds)) return `${seconds}s`;
  // Keep short spans readable: 0.3s, but 0.05s and not 0.1s
  return `${seconds < 0.1 ? seconds.toFixed(2) : seconds.toFixed(1)}s`;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const describeStatus = (iteration: BenchmarkIteration) =>
  iteration.status === 0 ? 'got no response' : `returned ${iteration.status}`;

export interface RateLimitEvaluationOptions {
  /** The request sent after the wait, when the recovery check ran */
  recoveryIteration?: BenchmarkIteration;
  /** True when the user cancelled the wait or the recovery request */
  recoveryCancelled?: boolean;
}

/**
 * Judge a finished rate limit test from its responses.
 * The test passes when exactly `limit` requests are accepted, every later request
 * is limited, and the recovery request (when the check is on) is accepted.
 */
export function evaluateRateLimitTest(
  test: RateLimitTestConfig,
  burstIterations: BenchmarkIteration[],
  options: RateLimitEvaluationOptions = {},
): RateLimitTestVerdict {
  const burst = [...burstIterations].sort((a, b) => a.iteration - b.iteration);
  const elapsed = elapsedMs(burst);
  const limitedStatus = test.limitedStatus;

  const firstLimitedIndex = burst.findIndex((it) => isLimited(it, test));
  const beforeLimit = firstLimitedIndex === -1 ? burst : burst.slice(0, firstLimitedIndex);
  const afterLimit = firstLimitedIndex === -1 ? [] : burst.slice(firstLimitedIndex);
  const acceptedCount = beforeLimit.filter((it) => isAccepted(it, test)).length;
  const limited = burst.filter((it) => isLimited(it, test));
  const checks: RateLimitCheck[] = [];

  // 1. Exactly `limit` requests accepted before the first limited response
  const unexpected = beforeLimit.find((it) => !isAccepted(it, test));
  let acceptedDetail: string;
  let acceptedPass = false;
  if (unexpected) {
    acceptedDetail = `Request ${unexpected.iteration} ${describeStatus(unexpected)}, which is neither accepted nor limited`;
  } else if (firstLimitedIndex === -1) {
    acceptedDetail = `All ${plural(burst.length, 'request')} were accepted. No request returned ${limitedStatus}`;
  } else if (acceptedCount !== test.limit) {
    acceptedDetail = `${plural(acceptedCount, 'request')} accepted before the first ${limitedStatus}, expected ${test.limit}`;
  } else {
    acceptedPass = true;
    acceptedDetail = `${plural(acceptedCount, 'request')} accepted, then request ${burst[firstLimitedIndex].iteration} returned ${limitedStatus}`;
  }
  // A 4xx that is not the limited status passed the limiter. Say so, because the row shows an error status.
  const passedThrough = [...new Set(beforeLimit.filter((it) => it.status >= 400 && isAccepted(it, test)).map((it) => it.status))];
  if (passedThrough.length > 0 && !unexpected) {
    acceptedDetail += `. Responses with status ${passedThrough.join(', ')} count as accepted: the limiter let them through`;
  }
  checks.push({
    id: 'accepted',
    label: `Exactly ${plural(test.limit, 'request')} accepted before the first ${limitedStatus}`,
    state: acceptedPass ? 'pass' : 'fail',
    detail: acceptedDetail,
  });

  // 2. Every request after the first limited response is limited too
  const leaked = afterLimit.find((it) => !isLimited(it, test));
  let limitedPass = false;
  if (firstLimitedIndex === -1) {
    checks.push({
      id: 'limited',
      label: `Every later request returns ${limitedStatus}`,
      state: 'skipped',
      detail: 'No request was limited',
    });
  } else {
    limitedPass = !leaked;
    checks.push({
      id: 'limited',
      label: `Every later request returns ${limitedStatus}`,
      state: limitedPass ? 'pass' : 'fail',
      detail: leaked
        ? `Request ${leaked.iteration} ${describeStatus(leaked)} after the limit was reached`
        : `${plural(afterLimit.length, 'request')} returned ${limitedStatus}`,
    });
  }

  // 3. Retry-After on limited responses. The header is optional, so a missing one is a warning.
  const retryAfterValues = limited.map((it) => header(it, 'Retry-After'));
  const firstRetryAfter = retryAfterValues.find((value) => value !== undefined);
  if (limited.length === 0) {
    checks.push({ id: 'retryAfter', label: 'Retry-After on limited responses', state: 'skipped', detail: 'No request was limited' });
  } else if (retryAfterValues.every((value) => value !== undefined)) {
    checks.push({ id: 'retryAfter', label: 'Retry-After on limited responses', state: 'pass', detail: `Retry-After: ${firstRetryAfter}` });
  } else {
    const missing = retryAfterValues.filter((value) => value === undefined).length;
    checks.push({
      id: 'retryAfter',
      label: 'Retry-After on limited responses',
      state: 'warn',
      detail: `Missing on ${missing} of ${plural(limited.length, 'limited response')}. The header is optional, but clients use it to know when to retry`,
    });
  }

  // 4. The remaining-requests header falls with each accepted request and ends at 0
  const acceptedBeforeLimit = beforeLimit.filter((it) => isAccepted(it, test));
  const remainingHeader = findRemainingHeader(acceptedBeforeLimit) ?? 'X-RateLimit-Remaining';
  const remaining = acceptedBeforeLimit
    .map((it) => header(it, remainingHeader))
    .filter((value): value is string => value !== undefined);
  // Accepted responses without the header, such as a 409 that an error handler built
  const missingRemaining = acceptedBeforeLimit.filter((it) => header(it, remainingHeader) === undefined);
  if (remaining.length === 0) {
    checks.push({
      id: 'remaining',
      label: 'X-RateLimit-Remaining counts down to 0',
      state: 'skipped',
      detail:
        acceptedBeforeLimit.length === 0
          ? 'No request was accepted, so there is no countdown to check'
          : 'The accepted responses have no X-RateLimit-Remaining header',
    });
  } else if (missingRemaining.length > 0) {
    // The count can't be followed through requests that don't report it
    const numbers = remaining.map((value) => Number(value.trim()));
    const falling = numbers.every((n, i) => Number.isFinite(n) && (i === 0 || n < numbers[i - 1]));
    const statuses = [...new Set(missingRemaining.map((it) => it.status))].join(', ');
    checks.push({
      id: 'remaining',
      label: `${remainingHeader} counts down to 0`,
      state: falling ? 'warn' : 'fail',
      detail:
        `Missing on ${missingRemaining.length} of ${plural(acceptedBeforeLimit.length, 'accepted response')} ` +
        `(status ${statuses}), so the countdown can't be confirmed. Values present: ${remaining.join(', ')}` +
        (falling ? '' : '. The value does not fall with each request'),
    });
  } else {
    const numbers = remaining.map((value) => Number(value.trim()));
    const falling = numbers.every((n, i) => Number.isFinite(n) && (i === 0 || n < numbers[i - 1]));
    const endsAtZero = numbers[numbers.length - 1] === 0;
    const sequence = remaining.join(', ');
    let detail = `Values on accepted requests: ${sequence}`;
    if (!falling) detail += '. The value does not fall with each request';
    else if (!endsAtZero) detail += '. The last accepted request does not report 0';
    checks.push({
      id: 'remaining',
      label: `${remainingHeader} counts down to 0`,
      state: falling && endsAtZero ? 'pass' : 'fail',
      detail,
    });
  }

  // 5. X-RateLimit-Limit states the limit being tested. A different value usually means
  // the request hit another limit than intended, such as the one for another role.
  const limitValues = burst
    .map((it) => ({ it, value: header(it, 'X-RateLimit-Limit') }))
    .filter((entry): entry is { it: BenchmarkIteration; value: string } => entry.value !== undefined);
  if (limitValues.length === 0) {
    checks.push({
      id: 'limitHeader',
      label: `X-RateLimit-Limit is ${test.limit}`,
      state: 'skipped',
      detail: 'The responses have no X-RateLimit-Limit header',
    });
  } else {
    const wrong = limitValues.find((entry) => Number(entry.value.trim()) !== test.limit);
    checks.push({
      id: 'limitHeader',
      label: `X-RateLimit-Limit is ${test.limit}`,
      state: wrong ? 'fail' : 'pass',
      detail: wrong
        ? `Request ${wrong.it.iteration} reports a limit of ${wrong.value}, but the test expects ${test.limit}. The request may be counted under a different limit, such as the one for another role`
        : `Every response reports a limit of ${test.limit}`,
    });
  }

  // 6. X-RateLimit-Reset points inside the current window and agrees with Retry-After.
  // The comparison uses the client's clock, so a mismatch is a warning, not a failure.
  const withReset = burst
    .map((it) => ({ it, reset: numericHeader(it, 'X-RateLimit-Reset') }))
    .filter((entry): entry is { it: BenchmarkIteration; reset: number } => entry.reset !== undefined);
  if (withReset.length === 0) {
    checks.push({
      id: 'reset',
      label: 'X-RateLimit-Reset is within the window and agrees with Retry-After',
      state: 'skipped',
      detail: burst.some((it) => header(it, 'X-RateLimit-Reset') !== undefined)
        ? 'X-RateLimit-Reset is not a number'
        : 'The responses have no X-RateLimit-Reset header',
    });
  } else {
    let problem: string | undefined;
    for (const { it, reset } of withReset) {
      const receivedAtSeconds = (it.timestamp + it.duration) / 1000;
      const secondsLeft = isEpochSeconds(reset) ? reset - receivedAtSeconds : reset;
      if (secondsLeft < -CLOCK_TOLERANCE_SECONDS) {
        problem = `Request ${it.iteration}: X-RateLimit-Reset (${reset}) is in the past`;
        break;
      }
      if (secondsLeft > test.windowSeconds + CLOCK_TOLERANCE_SECONDS) {
        problem = `Request ${it.iteration}: X-RateLimit-Reset (${reset}) is ${Math.round(secondsLeft)}s away, longer than the ${test.windowSeconds}s window`;
        break;
      }
      const retryAfter = isLimited(it, test) ? numericHeader(it, 'Retry-After') : undefined;
      if (retryAfter !== undefined && Math.abs(secondsLeft - retryAfter) > CLOCK_TOLERANCE_SECONDS) {
        problem = `Request ${it.iteration}: X-RateLimit-Reset is ${Math.round(secondsLeft)}s away, but Retry-After says ${retryAfter}s`;
        break;
      }
    }
    checks.push({
      id: 'reset',
      label: 'X-RateLimit-Reset is within the window and agrees with Retry-After',
      state: problem ? 'warn' : 'pass',
      detail: problem
        ? `${problem}. This compares the server's time with this computer's clock`
        : `X-RateLimit-Reset: ${header(withReset[withReset.length - 1].it, 'X-RateLimit-Reset')}`,
    });
  }

  // 7. The requests were all counted in one window. Two things break that: sending took
  // as long as the window (slow responses with no interval), or the server's window
  // restarted on its own schedule while the test ran. Either way the limit reset
  // mid-test, and the checks above can't be trusted.
  const sendSpanMs = elapsed.length > 0 ? Math.max(...elapsed) : 0;
  const windowMs = test.windowSeconds * 1000;
  const insideWindow = sendSpanMs < windowMs;
  const restart = findWindowRestart(test, burst, remainingHeader);
  let windowDetail: string;
  if (restart) {
    windowDetail = `The window restarted between request ${restart.before.iteration} and request ${restart.after.iteration} (${restart.reason}), so the requests were counted in two windows. Run the test again`;
  } else if (!insideWindow) {
    windowDetail = `Sending took ${formatSeconds(sendSpanMs)}, not shorter than the ${test.windowSeconds}s window, so the limit may have reset during the test. Set an interval so requests are sent without waiting for responses, or test a longer window`;
  } else {
    windowDetail = `Sent over ${formatSeconds(sendSpanMs)}, inside the ${test.windowSeconds}s window`;
  }
  checks.push({
    id: 'window',
    label: 'All requests sent within one window',
    state: insideWindow && !restart ? 'pass' : 'warn',
    detail: windowDetail,
  });

  // 8. Recovery: the request sent after the wait is accepted
  const recovery = options.recoveryIteration;
  const recoveryLabel = 'The limit resets after the wait';
  let recoveryFailed = false;
  if (!test.checkRecovery) {
    checks.push({ id: 'recovery', label: recoveryLabel, state: 'skipped', detail: 'Check recovery is off' });
  } else if (recovery) {
    const accepted = isAccepted(recovery, test);
    recoveryFailed = !accepted;
    checks.push({
      id: 'recovery',
      label: recoveryLabel,
      state: accepted ? 'pass' : 'fail',
      detail: `The request sent after the wait ${describeStatus(recovery)}`,
    });
  } else if (options.recoveryCancelled) {
    checks.push({ id: 'recovery', label: recoveryLabel, state: 'skipped', detail: 'Cancelled before the recovery request finished' });
  } else {
    checks.push({ id: 'recovery', label: recoveryLabel, state: 'skipped', detail: 'Not run, because no request was limited' });
  }

  // Summary
  let summary: string;
  if (firstLimitedIndex === -1) {
    summary = `${plural(acceptedCount, 'request')} accepted, none limited`;
  } else {
    const first = burst[firstLimitedIndex];
    summary = `${plural(acceptedCount, 'request')} accepted, first ${limitedStatus} at request ${first.iteration} (+${elapsed[firstLimitedIndex]}ms)`;
    if (firstRetryAfter !== undefined) summary += `, Retry-After: ${firstRetryAfter}`;
  }

  // A hint for the results that most often have a cause outside the limiter's logic
  const mismatchedLimit = limitValues.find((entry) => Number(entry.value.trim()) !== test.limit);
  const reportedLimit = mismatchedLimit && !(acceptedPass && limitedPass) ? mismatchedLimit.value.trim() : undefined;
  const clientErrors = [...new Set(burst.filter((it) => it.status >= 400 && isAccepted(it, test)).map((it) => it.status))];
  const limitHint =
    `The API reports a limit of ${reportedLimit} in X-RateLimit-Limit, not ${test.limit}. Check the Limit you entered, ` +
    'or that the request is counted under the limit you mean to test, such as the one for its role.';
  let hint: string | undefined;
  if (restart) {
    hint =
      'The rate limit window restarted while the test was running, so the requests were counted in two windows ' +
      'and the result is not reliable. This happens when a test starts near the end of a window. Run the test again.';
  } else if (firstLimitedIndex === 0) {
    // The limit was used up before the test began, so the test says nothing about the limiter yet.
    // This comes before the limit mismatch: fixing the Limit alone would fail again.
    const retrySeconds = numericHeader(burst[0], 'Retry-After');
    const wait =
      retrySeconds !== undefined && retrySeconds > 0
        ? `Wait ${plural(Math.ceil(retrySeconds), 'second')} (the Retry-After value) for the window to reset`
        : 'Wait for the window to reset';
    hint =
      'The first request was already limited, so the limit was used up before the test started. ' +
      'Requests sent earlier in the same window count too, including a previous run of this test. ' +
      `${wait} and run the test again before concluding that the limit is wrong.`;
    if (reportedLimit !== undefined) hint += ` ${limitHint}`;
  } else if (reportedLimit !== undefined) {
    hint = limitHint;
  } else if (firstLimitedIndex === -1 && !unexpected && clientErrors.length > 0 && acceptedCount === burst.length && burst.every((it) => it.status >= 400)) {
    hint =
      `No request was limited, and every response was a ${clientErrors.join(' or ')}. The requests may be rejected ` +
      'before they reach the limiter, for example by an expired or missing token. Send the request once and check its response.';
  } else if (firstLimitedIndex === -1 && !unexpected) {
    hint =
      `No request was limited. Common causes: the real limit is higher than ${test.limit}, ` +
      'the limiter is not enabled on this route, or it counts requests per API key or user ' +
      'and this request does not send one.';
  } else if (firstLimitedIndex !== -1 && !unexpected && acceptedCount < test.limit) {
    hint =
      'Fewer requests were accepted than the limit. Requests sent earlier in the same window count too, ' +
      'including a previous run of this test. Wait for the window to reset and run the test again ' +
      'before concluding that the limit is wrong.';
  }

  return {
    passed: acceptedPass && limitedPass && !recoveryFailed,
    summary,
    checks,
    ...(hint ? { hint } : {}),
  };
}

/**
 * What the test expected of each request, in the order given: the first `limit`
 * requests accepted, the rest of the burst limited, and the recovery request
 * (any request after the burst) accepted.
 */
export function rateLimitExpectations(
  test: RateLimitTestConfig,
  iterations: BenchmarkIteration[],
  burstCount: number = iterations.length,
): RateLimitExpectation[] {
  return iterations.map((iteration) => {
    const inBurst = iteration.iteration <= burstCount;
    const expected: RateLimitExpectation['expected'] =
      inBurst && iteration.iteration > test.limit ? 'limited' : 'accepted';
    const met = expected === 'accepted' ? isAccepted(iteration, test) : isLimited(iteration, test);
    return { expected, met };
  });
}

/**
 * Set each iteration's `success` to whether it did what the test expected.
 * The benchmark run counts every 2xx and every limited status as success, which
 * would mark a request as fine when it was accepted but should have been limited.
 */
export function applyRateLimitExpectations(
  test: RateLimitTestConfig,
  iterations: BenchmarkIteration[],
  burstCount: number = iterations.length,
): BenchmarkIteration[] {
  const expectations = rateLimitExpectations(test, iterations, burstCount);
  return iterations.map((iteration, i) => ({ ...iteration, success: expectations[i].met }));
}

/** How many responses were accepted, limited, or neither (errors and other statuses). */
export function countRateLimitOutcomes(
  test: RateLimitTestConfig,
  iterations: BenchmarkIteration[],
): { accepted: number; limited: number; other: number } {
  const accepted = iterations.filter((it) => isAccepted(it, test)).length;
  const limited = iterations.filter((it) => isLimited(it, test)).length;
  return { accepted, limited, other: iterations.length - accepted - limited };
}

/** The settings of a test in one line, for the results view and reports. */
export function describeRateLimitTest(test: RateLimitTestConfig): string {
  const parts = [
    `limit of ${plural(test.limit, 'request')} per ${test.windowSeconds}s`,
    `${plural(test.limit + test.extraRequests, 'request')} sent`,
    test.intervalMs > 0 ? `${test.intervalMs}ms between request starts` : 'each request sent when the previous one finished',
    `limited status ${test.limitedStatus}`,
    `recovery check ${test.checkRecovery ? 'on' : 'off'}`,
  ];
  return parts.join(', ');
}

/** Whether the burst hit the limit, so there is a reset worth waiting for. */
export function hasLimitedResponse(test: RateLimitTestConfig, burstIterations: BenchmarkIteration[]): boolean {
  return burstIterations.some((it) => isLimited(it, test));
}
