import {
  DEFAULT_RATE_LIMIT_TEST,
  applyRateLimitExpectations,
  buildBurstConfig,
  buildRecoveryConfig,
  evaluateRateLimitTest,
  hasLimitedResponse,
  recoveryWaitMs,
} from '@nouto/core';
import type {
  BenchmarkConfig,
  BenchmarkIteration,
  BenchmarkStatistics,
  BenchmarkResult,
  RateLimitTestConfig,
  RateLimitTestVerdict,
} from '../types';

export type BenchmarkStatus = 'idle' | 'running' | 'completed' | 'cancelled';

/** What the panel runs: a plain benchmark, or a rate limit test built on benchmark runs */
export type BenchmarkMode = 'benchmark' | 'rateLimit';

/**
 * Where a rate limit test is. `burst` and `recovery` are benchmark runs on the
 * backend; `waiting` is the pause between them, timed by the panel.
 */
export type RateLimitPhase = 'idle' | 'burst' | 'waiting' | 'recovery' | 'done';

interface BenchmarkState {
  status: BenchmarkStatus;
  requestId: string;
  requestName: string;
  requestMethod: string;
  requestUrl: string;
  collectionId?: string;
  config: BenchmarkConfig;
  progress: { current: number; total: number };
  /** Cancel was clicked and the backend has not confirmed yet */
  cancelRequested: boolean;
  iterations: BenchmarkIteration[];
  statistics: BenchmarkStatistics | null;
  distribution: { bucket: string; count: number }[];
  mode: BenchmarkMode;
  rateLimitConfig: RateLimitTestConfig;
  rateLimitPhase: RateLimitPhase;
  /** Epoch ms when the recovery request is due, while waiting */
  waitUntil: number | null;
  /** Epoch ms when the wait began */
  waitStartedAt: number | null;
  /** Whether the wait comes from a Retry-After header or from the window length */
  waitSource: 'retry-after' | 'window' | null;
  /** How long the test waited before the recovery request, once it was sent */
  waitedMs: number | null;
  /** Number of requests in the burst; the recovery request comes after them */
  burstCount: number;
  verdict: RateLimitTestVerdict | null;
}

const defaultConfig: BenchmarkConfig = {
  iterations: 10,
  concurrency: 1,
  delayBetweenMs: 0,
  captureHeaders: [],
  expectedStatus: '',
};

export const benchmarkState = $state<BenchmarkState>({
  status: 'idle',
  requestId: '',
  requestName: '',
  requestMethod: 'GET',
  requestUrl: '',
  config: { ...defaultConfig },
  progress: { current: 0, total: 0 },
  cancelRequested: false,
  iterations: [],
  statistics: null,
  distribution: [],
  mode: 'benchmark',
  rateLimitConfig: { ...DEFAULT_RATE_LIMIT_TEST },
  rateLimitPhase: 'idle',
  waitUntil: null,
  waitStartedAt: null,
  waitSource: null,
  waitedMs: null,
  burstCount: 0,
  verdict: null,
});

// Live updates arrive once or twice per request. Applying each one re-renders the
// panel, and on a run of thousands of requests the webview falls so far behind
// that a click on Cancel is never handled. They are collected here and applied
// together a few times a second.
const FLUSH_INTERVAL_MS = 100;
let pendingIterations: BenchmarkIteration[] = [];
let pendingProgress: { current: number; total: number } | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFlush() {
  // A timer, not requestAnimationFrame, which does not fire in a hidden webview
  if (flushTimer === null) flushTimer = setTimeout(flushBenchmarkUpdates, FLUSH_INTERVAL_MS);
}

function discardPending() {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  pendingIterations = [];
  pendingProgress = null;
}

/** Apply the buffered live updates now. Runs on a timer; exported for tests. */
export function flushBenchmarkUpdates() {
  const iterations = pendingIterations;
  const progress = pendingProgress;
  discardPending();
  if (progress) benchmarkState.progress = progress;
  if (iterations.length > 0) benchmarkState.iterations.push(...iterations);
}

export function benchmarkStatus() { return benchmarkState.status; }
export function benchmarkProgress() { return benchmarkState.progress; }
export function benchmarkIterations() { return benchmarkState.iterations; }
export function benchmarkStatistics() { return benchmarkState.statistics; }
export function benchmarkDistribution() { return benchmarkState.distribution; }

function clearRateLimitRun() {
  benchmarkState.rateLimitPhase = 'idle';
  benchmarkState.waitUntil = null;
  benchmarkState.waitStartedAt = null;
  benchmarkState.waitSource = null;
  benchmarkState.waitedMs = null;
  benchmarkState.burstCount = 0;
  benchmarkState.verdict = null;
}

export function initBenchmark(data: {
  requestId: string;
  requestName: string;
  requestMethod: string;
  requestUrl: string;
  collectionId?: string;
}) {
  discardPending();
  benchmarkState.cancelRequested = false;
  benchmarkState.status = 'idle';
  benchmarkState.requestId = data.requestId;
  benchmarkState.requestName = data.requestName;
  benchmarkState.requestMethod = data.requestMethod;
  benchmarkState.requestUrl = data.requestUrl;
  benchmarkState.collectionId = data.collectionId;
  benchmarkState.config = { ...defaultConfig };
  benchmarkState.iterations = [];
  benchmarkState.statistics = null;
  benchmarkState.distribution = [];
  benchmarkState.progress = { current: 0, total: 0 };
  benchmarkState.mode = 'benchmark';
  benchmarkState.rateLimitConfig = { ...DEFAULT_RATE_LIMIT_TEST };
  clearRateLimitRun();
}

export function setRunning() {
  discardPending();
  benchmarkState.cancelRequested = false;
  benchmarkState.status = 'running';
  benchmarkState.iterations = [];
  benchmarkState.statistics = null;
  benchmarkState.distribution = [];
}

export function updateProgress(current: number, total: number) {
  // The recovery run is one request; the burst's progress stays on screen
  if (benchmarkState.rateLimitPhase === 'recovery') return;
  if (benchmarkState.cancelRequested) return;
  pendingProgress = { current, total };
  scheduleFlush();
}

export function addIteration(iteration: BenchmarkIteration) {
  // The recovery request is added, renumbered, when its run completes
  if (benchmarkState.rateLimitPhase === 'recovery') return;
  if (benchmarkState.cancelRequested) return;
  pendingIterations.push(iteration);
  scheduleFlush();
}

/**
 * Cancel was clicked. The backend confirms with a completed or cancelled message,
 * which carries the finished iterations, so live updates still in flight are dropped.
 */
export function requestCancel() {
  if (benchmarkState.status !== 'running') return;
  discardPending();
  benchmarkState.cancelRequested = true;
}

export function setCompleted(result: BenchmarkResult) {
  discardPending();
  benchmarkState.cancelRequested = false;
  if (benchmarkState.rateLimitPhase === 'burst') {
    completeBurst(result);
    return;
  }
  if (benchmarkState.rateLimitPhase === 'recovery') {
    completeRecovery(result);
    return;
  }
  benchmarkState.status = result.cancelled ? 'cancelled' : 'completed';
  benchmarkState.statistics = result.statistics;
  benchmarkState.distribution = result.distribution;
  benchmarkState.iterations = result.iterations;
}

export function setCancelled() {
  // Keep the iterations received so far: this message carries no result
  flushBenchmarkUpdates();
  benchmarkState.cancelRequested = false;
  benchmarkState.status = 'cancelled';
  if (benchmarkState.rateLimitPhase !== 'idle') {
    benchmarkState.rateLimitPhase = 'done';
    benchmarkState.waitUntil = null;
  }
}

export function updateConfig(updates: Partial<BenchmarkConfig>) {
  benchmarkState.config = { ...benchmarkState.config, ...updates };
}

export function resetBenchmark() {
  discardPending();
  benchmarkState.cancelRequested = false;
  benchmarkState.status = 'idle';
  benchmarkState.iterations = [];
  benchmarkState.statistics = null;
  benchmarkState.distribution = [];
  benchmarkState.progress = { current: 0, total: 0 };
  clearRateLimitRun();
}

// --- Rate limit test ---

export function setMode(mode: BenchmarkMode) {
  if (benchmarkState.status !== 'idle') return;
  benchmarkState.mode = mode;
}

export function updateRateLimitConfig(updates: Partial<RateLimitTestConfig>) {
  benchmarkState.rateLimitConfig = { ...benchmarkState.rateLimitConfig, ...updates };
}

/** Start a rate limit test. Returns the benchmark run the caller must send to the backend. */
export function startRateLimitTest(): BenchmarkConfig {
  setRunning();
  clearRateLimitRun();
  benchmarkState.rateLimitPhase = 'burst';
  benchmarkState.progress = { current: 0, total: 0 };
  return buildBurstConfig(benchmarkState.rateLimitConfig);
}

/** End the wait and begin the recovery request. Returns the run the caller must send. */
export function startRecovery(): BenchmarkConfig {
  benchmarkState.rateLimitPhase = 'recovery';
  benchmarkState.waitedMs = benchmarkState.waitStartedAt === null ? null : Date.now() - benchmarkState.waitStartedAt;
  benchmarkState.waitUntil = null;
  return buildRecoveryConfig(benchmarkState.rateLimitConfig);
}

/** Stop waiting for the limit to reset. The burst is still judged; the recovery check is skipped. */
export function cancelRateLimitWait() {
  if (benchmarkState.rateLimitPhase !== 'waiting') return;
  benchmarkState.cancelRequested = false;
  finishRateLimitTest({ recoveryCancelled: true });
  benchmarkState.status = 'cancelled';
}

function finishRateLimitTest(options: { recoveryIteration?: BenchmarkIteration; recoveryCancelled?: boolean } = {}) {
  const test = benchmarkState.rateLimitConfig;
  const burst = benchmarkState.iterations.slice(0, benchmarkState.burstCount);
  benchmarkState.verdict = evaluateRateLimitTest(test, burst, options);
  // The run marks every 2xx and every limited response as a success. Mark each row
  // by what the test expected of it, so a request that should have been limited shows as failed.
  benchmarkState.iterations = applyRateLimitExpectations(test, benchmarkState.iterations, benchmarkState.burstCount);
  benchmarkState.rateLimitPhase = 'done';
  benchmarkState.waitUntil = null;
  benchmarkState.status = 'completed';
}

function completeBurst(result: BenchmarkResult) {
  const test = benchmarkState.rateLimitConfig;
  benchmarkState.statistics = result.statistics;
  benchmarkState.distribution = result.distribution;
  benchmarkState.iterations = result.iterations;
  benchmarkState.burstCount = result.iterations.length;

  if (result.cancelled) {
    // An incomplete burst can't be judged
    benchmarkState.rateLimitPhase = 'done';
    benchmarkState.status = 'cancelled';
    return;
  }
  if (test.checkRecovery && hasLimitedResponse(test, result.iterations)) {
    const now = Date.now();
    const { waitMs, source } = recoveryWaitMs(test, result.iterations, now);
    benchmarkState.rateLimitPhase = 'waiting';
    benchmarkState.waitStartedAt = now;
    benchmarkState.waitUntil = now + waitMs;
    benchmarkState.waitSource = source;
    return;
  }
  finishRateLimitTest();
}

function completeRecovery(result: BenchmarkResult) {
  const recovery = result.iterations[0];
  if (result.cancelled || !recovery) {
    finishRateLimitTest({ recoveryCancelled: true });
    benchmarkState.status = 'cancelled';
    return;
  }
  // The recovery run numbers its request 1; it follows the burst
  const recoveryIteration = { ...recovery, iteration: benchmarkState.burstCount + 1 };
  benchmarkState.iterations = [...benchmarkState.iterations.slice(0, benchmarkState.burstCount), recoveryIteration];
  finishRateLimitTest({ recoveryIteration });
}

/** The rate limit test part of an export, or undefined for a plain benchmark. */
export function rateLimitExportData() {
  if (benchmarkState.mode !== 'rateLimit' || benchmarkState.rateLimitPhase !== 'done') return undefined;
  return {
    config: benchmarkState.rateLimitConfig,
    verdict: benchmarkState.verdict,
    benchmarkConfig: buildBurstConfig(benchmarkState.rateLimitConfig),
    statistics: benchmarkState.statistics,
    iterations: benchmarkState.iterations,
  };
}
