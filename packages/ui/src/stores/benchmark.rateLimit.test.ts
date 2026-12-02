import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RATE_LIMIT_HEADERS } from '@nouto/core';
import type { BenchmarkIteration, BenchmarkResult } from '../types';
import {
  benchmarkState,
  initBenchmark,
  resetBenchmark,
  addIteration,
  updateProgress,
  setCompleted,
  setCancelled,
  setMode,
  updateRateLimitConfig,
  startRateLimitTest,
  startRecovery,
  cancelRateLimitWait,
  rateLimitExportData,
} from './benchmark.svelte';

const START = 1_000_000;

/** A burst that starts at START: each request starts 100ms after the previous one and takes 10ms. */
function burst(statuses: number[], retryAfter?: string): BenchmarkIteration[] {
  return statuses.map((status, i): BenchmarkIteration => ({
    iteration: i + 1,
    status,
    statusText: '',
    duration: 10,
    size: 0,
    success: true,
    timestamp: START + i * 100,
    headers: status === 429 && retryAfter ? { 'Retry-After': retryAfter } : {},
  }));
}

function result(iterations: BenchmarkIteration[], cancelled = false): BenchmarkResult {
  return {
    requestName: 'Req',
    url: 'https://api.example.com',
    method: 'GET',
    config: { iterations: iterations.length, concurrency: 1, delayBetweenMs: 0 },
    startedAt: '',
    completedAt: '',
    statistics: {
      totalIterations: iterations.length, successCount: iterations.length, failCount: 0,
      min: 10, max: 10, mean: 10, median: 10, p50: 10, p75: 10, p90: 10, p95: 10, p99: 10,
      totalDuration: 500, requestsPerSecond: 10, statusBreakdown: [],
    },
    iterations,
    distribution: [],
    ...(cancelled ? { cancelled: true } : {}),
  };
}

const recoveryRun = (status: number) =>
  result([{ iteration: 1, status, statusText: '', duration: 10, size: 0, success: status < 400, timestamp: START + 70_000 }]);

describe('benchmark store: rate limit test', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START + 410); // when the burst's last response arrives
    initBenchmark({ requestId: 'r1', requestName: 'Req', requestMethod: 'GET', requestUrl: 'https://api.example.com' });
    setMode('rateLimit');
    updateRateLimitConfig({ limit: 3, extraRequests: 2, windowSeconds: 60 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts in benchmark mode with the default test settings', () => {
    initBenchmark({ requestId: 'r1', requestName: 'Req', requestMethod: 'GET', requestUrl: '' });
    expect(benchmarkState.mode).toBe('benchmark');
    expect(benchmarkState.rateLimitPhase).toBe('idle');
    expect(benchmarkState.rateLimitConfig).toEqual({
      limit: 5, windowSeconds: 60, extraRequests: 2, intervalMs: 0, limitedStatus: 429, checkRecovery: false,
    });
  });

  it('does not change mode while a run is in progress', () => {
    startRateLimitTest();
    setMode('benchmark');
    expect(benchmarkState.mode).toBe('rateLimit');
  });

  it('starts the burst with a run built from the test settings', () => {
    const config = startRateLimitTest();
    expect(config).toEqual({
      iterations: 5, concurrency: 1, delayBetweenMs: 0, intervalMs: 0,
      expectedStatus: '2xx, 429', captureHeaders: RATE_LIMIT_HEADERS, captureDetails: true,
    });
    expect(benchmarkState.status).toBe('running');
    expect(benchmarkState.rateLimitPhase).toBe('burst');
  });

  it('goes from burst to done with a verdict when recovery is off', () => {
    startRateLimitTest();
    setCompleted(result(burst([200, 200, 200, 429, 429], '60')));

    expect(benchmarkState.rateLimitPhase).toBe('done');
    expect(benchmarkState.status).toBe('completed');
    expect(benchmarkState.verdict?.passed).toBe(true);
    expect(benchmarkState.verdict?.summary).toBe('3 requests accepted, first 429 at request 4 (+300ms), Retry-After: 60');
  });

  it('fails the verdict when nothing was limited', () => {
    startRateLimitTest();
    setCompleted(result(burst([200, 200, 200, 200, 200])));
    expect(benchmarkState.verdict?.passed).toBe(false);
  });

  it('leaves a cancelled burst without a verdict', () => {
    startRateLimitTest();
    setCompleted(result(burst([200, 200]), true));

    expect(benchmarkState.status).toBe('cancelled');
    expect(benchmarkState.rateLimitPhase).toBe('done');
    expect(benchmarkState.verdict).toBeNull();
    expect(benchmarkState.iterations).toHaveLength(2);
  });

  describe('with recovery on', () => {
    beforeEach(() => {
      updateRateLimitConfig({ checkRecovery: true });
    });

    it('waits for Retry-After plus a second after the burst', () => {
      startRateLimitTest();
      setCompleted(result(burst([200, 200, 200, 429, 429], '60')));

      expect(benchmarkState.rateLimitPhase).toBe('waiting');
      expect(benchmarkState.status).toBe('running');
      expect(benchmarkState.waitSource).toBe('retry-after');
      expect(benchmarkState.waitUntil).toBe(START + 410 + 61_000);
      expect(benchmarkState.verdict).toBeNull();
    });

    it('waits one full window when the API sends no Retry-After', () => {
      startRateLimitTest();
      setCompleted(result(burst([200, 200, 200, 429, 429])));

      expect(benchmarkState.waitSource).toBe('window');
      expect(benchmarkState.waitUntil).toBe(START + 410 + 61_000);
    });

    it('skips the wait when nothing was limited', () => {
      startRateLimitTest();
      setCompleted(result(burst([200, 200, 200, 200, 200])));

      expect(benchmarkState.rateLimitPhase).toBe('done');
      expect(benchmarkState.verdict?.checks.find((c) => c.id === 'recovery')?.state).toBe('skipped');
    });

    it('goes from waiting to recovery to done, and appends the recovery request after the burst', () => {
      startRateLimitTest();
      setCompleted(result(burst([200, 200, 200, 429, 429], '60')));
      vi.setSystemTime(START + 410 + 61_000);

      const config = startRecovery();
      expect(config.iterations).toBe(1);
      expect(benchmarkState.rateLimitPhase).toBe('recovery');
      expect(benchmarkState.waitedMs).toBe(61_000);

      // Live events from the recovery run don't disturb the burst's rows
      addIteration(recoveryRun(200).iterations[0]);
      updateProgress(1, 1);
      vi.advanceTimersByTime(1000);
      expect(benchmarkState.iterations).toHaveLength(5);

      setCompleted(recoveryRun(200));
      expect(benchmarkState.rateLimitPhase).toBe('done');
      expect(benchmarkState.status).toBe('completed');
      expect(benchmarkState.iterations.map((i) => i.iteration)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(benchmarkState.verdict?.passed).toBe(true);
      expect(benchmarkState.verdict?.checks.find((c) => c.id === 'recovery')?.state).toBe('pass');
      // The statistics stay those of the burst
      expect(benchmarkState.statistics?.totalIterations).toBe(5);
    });

    it('fails the verdict when the recovery request is still limited', () => {
      startRateLimitTest();
      setCompleted(result(burst([200, 200, 200, 429, 429], '60')));
      startRecovery();
      setCompleted(recoveryRun(429));

      expect(benchmarkState.verdict?.passed).toBe(false);
      expect(benchmarkState.verdict?.checks.find((c) => c.id === 'recovery')?.state).toBe('fail');
    });

    it('judges the burst and skips recovery when the wait is cancelled', () => {
      startRateLimitTest();
      setCompleted(result(burst([200, 200, 200, 429, 429], '60')));
      cancelRateLimitWait();

      expect(benchmarkState.status).toBe('cancelled');
      expect(benchmarkState.rateLimitPhase).toBe('done');
      expect(benchmarkState.waitUntil).toBeNull();
      expect(benchmarkState.verdict?.checks.find((c) => c.id === 'recovery')).toMatchObject({
        state: 'skipped',
        detail: 'Cancelled before the recovery request finished',
      });
      expect(benchmarkState.verdict?.checks.find((c) => c.id === 'accepted')?.state).toBe('pass');
    });

    it('treats a cancelled recovery request like a cancelled wait', () => {
      startRateLimitTest();
      setCompleted(result(burst([200, 200, 200, 429, 429], '60')));
      startRecovery();
      setCompleted(result([], true));

      expect(benchmarkState.status).toBe('cancelled');
      expect(benchmarkState.iterations).toHaveLength(5);
      expect(benchmarkState.verdict?.checks.find((c) => c.id === 'recovery')?.state).toBe('skipped');
    });

    it('cancelRateLimitWait does nothing outside the wait', () => {
      startRateLimitTest();
      cancelRateLimitWait();
      expect(benchmarkState.rateLimitPhase).toBe('burst');
      expect(benchmarkState.status).toBe('running');
    });
  });

  it('ends the test when the backend reports a cancelled run', () => {
    startRateLimitTest();
    setCancelled();
    expect(benchmarkState.status).toBe('cancelled');
    expect(benchmarkState.rateLimitPhase).toBe('done');
  });

  it('clears the run but keeps the mode and settings on reset', () => {
    startRateLimitTest();
    setCompleted(result(burst([200, 200, 200, 429, 429])));
    resetBenchmark();

    expect(benchmarkState.status).toBe('idle');
    expect(benchmarkState.rateLimitPhase).toBe('idle');
    expect(benchmarkState.verdict).toBeNull();
    expect(benchmarkState.mode).toBe('rateLimit');
    expect(benchmarkState.rateLimitConfig.limit).toBe(3);
  });

  it('offers export data only for a finished rate limit test', () => {
    expect(rateLimitExportData()).toBeUndefined();
    startRateLimitTest();
    expect(rateLimitExportData()).toBeUndefined();
    setCompleted(result(burst([200, 200, 200, 429, 429])));

    const data = rateLimitExportData()!;
    expect(data.config.limit).toBe(3);
    expect(data.verdict?.passed).toBe(true);
    expect(data.benchmarkConfig.captureHeaders).toEqual(RATE_LIMIT_HEADERS);
    expect(data.iterations).toHaveLength(5);
  });

  it('a plain benchmark is unaffected by the rate limit phases', () => {
    resetBenchmark();
    setMode('benchmark');
    setCompleted(result(burst([200, 200])));
    expect(benchmarkState.status).toBe('completed');
    expect(benchmarkState.verdict).toBeNull();
    expect(rateLimitExportData()).toBeUndefined();
  });
});

describe('benchmark store: rows of a finished rate limit test', () => {
  beforeEach(() => {
    initBenchmark({ requestId: 'r1', requestName: 'Req', requestMethod: 'GET', requestUrl: 'https://api.example.com' });
    setMode('rateLimit');
    updateRateLimitConfig({ limit: 3, extraRequests: 2 });
  });

  it('marks each row by what the test expected of it, not by the status alone', () => {
    startRateLimitTest();
    // Every response is a 200, which the run itself counts as a success
    setCompleted(result(burst([200, 200, 200, 200, 200])));
    expect(benchmarkState.iterations.map((i) => i.success)).toEqual([true, true, true, false, false]);
  });

  it('marks a recovery request that is still limited as failed', () => {
    vi.useFakeTimers();
    updateRateLimitConfig({ checkRecovery: true });
    startRateLimitTest();
    setCompleted(result(burst([200, 200, 200, 429, 429], '60')));
    startRecovery();
    setCompleted(recoveryRun(429));
    vi.useRealTimers();

    expect(benchmarkState.iterations.map((i) => i.success)).toEqual([true, true, true, true, true, false]);
  });

  it('exports the rows with those marks', () => {
    startRateLimitTest();
    setCompleted(result(burst([200, 200, 200, 200, 429])));
    expect(rateLimitExportData()!.iterations.map((i) => i.success)).toEqual([true, true, true, false, true]);
  });
});
