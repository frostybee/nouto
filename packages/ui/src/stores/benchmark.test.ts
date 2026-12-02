import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  benchmarkState,
  benchmarkStatus,
  benchmarkProgress,
  benchmarkIterations,
  benchmarkStatistics,
  benchmarkDistribution,
  initBenchmark,
  setRunning,
  updateProgress,
  addIteration,
  setCompleted,
  setCancelled,
  requestCancel,
  flushBenchmarkUpdates,
  updateConfig,
  resetBenchmark,
} from './benchmark.svelte';

describe('benchmark store', () => {
  beforeEach(() => {
    resetBenchmark();
    benchmarkState.requestId = '';
    benchmarkState.requestName = '';
    benchmarkState.requestMethod = 'GET';
    benchmarkState.requestUrl = '';
    benchmarkState.collectionId = undefined;
    benchmarkState.config = { iterations: 10, concurrency: 1, delayBetweenMs: 0, captureHeaders: [], expectedStatus: '' };
  });

  describe('initial state', () => {
    it('should have idle status', () => {
      expect(benchmarkStatus()).toBe('idle');
    });

    it('should have empty progress', () => {
      expect(benchmarkProgress()).toEqual({ current: 0, total: 0 });
    });

    it('should have empty iterations', () => {
      expect(benchmarkIterations()).toEqual([]);
    });

    it('should have null statistics', () => {
      expect(benchmarkStatistics()).toBeNull();
    });

    it('should have empty distribution', () => {
      expect(benchmarkDistribution()).toEqual([]);
    });

    it('should have default config', () => {
      expect(benchmarkState.config).toEqual({
        iterations: 10,
        concurrency: 1,
        delayBetweenMs: 0,
        captureHeaders: [],
        expectedStatus: '',
      });
    });
  });

  describe('initBenchmark', () => {
    it('should set request details', () => {
      initBenchmark({
        requestId: 'req-1',
        requestName: 'Test Request',
        requestMethod: 'POST',
        requestUrl: 'https://api.example.com',
        collectionId: 'col-1',
      });

      expect(benchmarkState.requestId).toBe('req-1');
      expect(benchmarkState.requestName).toBe('Test Request');
      expect(benchmarkState.requestMethod).toBe('POST');
      expect(benchmarkState.requestUrl).toBe('https://api.example.com');
      expect(benchmarkState.collectionId).toBe('col-1');
    });

    it('should reset status to idle', () => {
      benchmarkState.status = 'running';
      initBenchmark({
        requestId: 'req-1',
        requestName: 'Test',
        requestMethod: 'GET',
        requestUrl: 'http://localhost',
      });

      expect(benchmarkStatus()).toBe('idle');
    });

    it('should reset config to defaults', () => {
      updateConfig({ iterations: 50 });
      initBenchmark({
        requestId: 'req-1',
        requestName: 'Test',
        requestMethod: 'GET',
        requestUrl: 'http://localhost',
      });

      expect(benchmarkState.config).toEqual({
        iterations: 10,
        concurrency: 1,
        delayBetweenMs: 0,
        captureHeaders: [],
        expectedStatus: '',
      });
    });

    it('should clear iterations, statistics, and distribution', () => {
      initBenchmark({
        requestId: 'req-1',
        requestName: 'Test',
        requestMethod: 'GET',
        requestUrl: 'http://localhost',
      });

      expect(benchmarkIterations()).toEqual([]);
      expect(benchmarkStatistics()).toBeNull();
      expect(benchmarkDistribution()).toEqual([]);
      expect(benchmarkProgress()).toEqual({ current: 0, total: 0 });
    });
  });

  describe('setRunning', () => {
    it('should set status to running', () => {
      setRunning();
      expect(benchmarkStatus()).toBe('running');
    });

    it('should clear iterations', () => {
      addIteration({ iteration: 0, status: 200, statusText: 'OK', duration: 100, size: 0, success: true, timestamp: Date.now() });
      setRunning();
      expect(benchmarkIterations()).toEqual([]);
    });

    it('should clear statistics and distribution', () => {
      setRunning();
      expect(benchmarkStatistics()).toBeNull();
      expect(benchmarkDistribution()).toEqual([]);
    });
  });

  describe('updateProgress', () => {
    it('should update progress values', () => {
      updateProgress(5, 10);
      flushBenchmarkUpdates();
      expect(benchmarkProgress()).toEqual({ current: 5, total: 10 });
    });
  });

  describe('live update batching', () => {
    const iter = (n: number) => ({ iteration: n, status: 200, statusText: 'OK', duration: 100, size: 0, success: true, timestamp: n });

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('applies the updates of a burst together, after a short delay', () => {
      setRunning();
      for (let n = 1; n <= 500; n++) {
        addIteration(iter(n));
        updateProgress(n, 5000);
      }
      expect(benchmarkIterations()).toHaveLength(0);
      expect(benchmarkProgress()).toEqual({ current: 0, total: 0 });

      vi.advanceTimersByTime(100);
      expect(benchmarkIterations()).toHaveLength(500);
      expect(benchmarkIterations()[499].iteration).toBe(500);
      expect(benchmarkProgress()).toEqual({ current: 500, total: 5000 });

      addIteration(iter(501));
      vi.advanceTimersByTime(100);
      expect(benchmarkIterations()).toHaveLength(501);
    });

    it('drops buffered updates when the result arrives', () => {
      setRunning();
      addIteration(iter(1));
      setCompleted({
        requestName: 'Test', url: 'http://localhost', method: 'GET' as const,
        config: { iterations: 1, concurrency: 1, delayBetweenMs: 0 },
        startedAt: '', completedAt: '',
        statistics: null as any,
        distribution: [],
        iterations: [iter(1)],
      });
      vi.advanceTimersByTime(1000);
      expect(benchmarkIterations()).toHaveLength(1);
    });

    it('ignores live updates once cancel is requested, until the run ends', () => {
      setRunning();
      addIteration(iter(1));
      vi.advanceTimersByTime(100);
      addIteration(iter(2));

      requestCancel();
      expect(benchmarkState.cancelRequested).toBe(true);
      addIteration(iter(3));
      updateProgress(3, 10);
      vi.advanceTimersByTime(1000);
      expect(benchmarkIterations()).toHaveLength(1);
      expect(benchmarkProgress()).toEqual({ current: 0, total: 0 });

      setCompleted({
        requestName: 'Test', url: 'http://localhost', method: 'GET' as const,
        config: { iterations: 10, concurrency: 1, delayBetweenMs: 0 },
        startedAt: '', completedAt: '',
        statistics: null as any,
        distribution: [],
        iterations: [iter(1), iter(2), iter(3)],
        cancelled: true,
      });
      expect(benchmarkState.cancelRequested).toBe(false);
      expect(benchmarkStatus()).toBe('cancelled');
      expect(benchmarkIterations()).toHaveLength(3);
    });

    it('does not request a cancel when nothing is running', () => {
      requestCancel();
      expect(benchmarkState.cancelRequested).toBe(false);
    });

    it('keeps the buffered iterations when the run is cancelled without a result', () => {
      setRunning();
      addIteration(iter(1));
      setCancelled();
      expect(benchmarkIterations()).toHaveLength(1);
    });
  });

  describe('addIteration', () => {
    it('should append an iteration', () => {
      const iter = { iteration: 0, status: 200, statusText: 'OK', duration: 100, size: 0, success: true, timestamp: Date.now() };
      addIteration(iter);
      flushBenchmarkUpdates();
      expect(benchmarkIterations()).toHaveLength(1);
      expect(benchmarkIterations()[0]).toEqual(iter);
    });

    it('should append multiple iterations', () => {
      const now = Date.now();
      addIteration({ iteration: 0, status: 200, statusText: 'OK', duration: 100, size: 0, success: true, timestamp: now });
      addIteration({ iteration: 1, status: 200, statusText: 'OK', duration: 150, size: 0, success: true, timestamp: now });
      addIteration({ iteration: 2, status: 500, statusText: 'Internal Server Error', duration: 50, size: 0, success: false, timestamp: now, error: 'Server error' });
      flushBenchmarkUpdates();

      expect(benchmarkIterations()).toHaveLength(3);
      expect(benchmarkIterations()[2].error).toBe('Server error');
    });
  });

  describe('setCompleted', () => {
    it('should set status to completed', () => {
      const now = new Date().toISOString();
      const result = {
        requestName: 'Test Request',
        url: 'https://api.example.com',
        method: 'GET' as const,
        config: { iterations: 10, concurrency: 1, delayBetweenMs: 0 },
        startedAt: now,
        completedAt: now,
        statistics: {
          totalIterations: 10,
          successCount: 9,
          failCount: 1,
          min: 50,
          max: 200,
          mean: 100,
          median: 95,
          p50: 95,
          p75: 150,
          p90: 175,
          p95: 180,
          p99: 195,
          totalDuration: 1000,
          requestsPerSecond: 10, statusBreakdown: [],
        },
        distribution: [
          { bucket: '0-100ms', count: 5 },
          { bucket: '100-200ms', count: 5 },
        ],
        iterations: [
          { iteration: 0, status: 200, statusText: 'OK', duration: 100, size: 0, success: true, timestamp: Date.now() },
          { iteration: 1, status: 200, statusText: 'OK', duration: 150, size: 0, success: true, timestamp: Date.now() },
        ],
      };

      setCompleted(result);
      expect(benchmarkStatus()).toBe('completed');
      expect(benchmarkStatistics()).toEqual(result.statistics);
      expect(benchmarkDistribution()).toEqual(result.distribution);
      expect(benchmarkIterations()).toEqual(result.iterations);
    });
  });

  describe('setCancelled', () => {
    it('should set status to cancelled', () => {
      setRunning();
      setCancelled();
      expect(benchmarkStatus()).toBe('cancelled');
    });
  });

  describe('cancelled result', () => {
    it('keeps the cancelled status and shows the statistics of the finished iterations', () => {
      const now = new Date().toISOString();
      const statistics = {
        totalIterations: 3, successCount: 3, failCount: 0,
        min: 50, max: 90, mean: 70, median: 70, p50: 70, p75: 80, p90: 90, p95: 90, p99: 90,
        totalDuration: 300, requestsPerSecond: 10, statusBreakdown: [],
      };
      setRunning();
      setCancelled();
      setCompleted({
        requestName: 'Test Request',
        url: 'https://api.example.com',
        method: 'GET' as const,
        config: { iterations: 10, concurrency: 1, delayBetweenMs: 0 },
        startedAt: now,
        completedAt: now,
        statistics,
        distribution: [{ bucket: '0-100ms', count: 3 }],
        iterations: [],
        cancelled: true,
      });
      expect(benchmarkStatus()).toBe('cancelled');
      expect(benchmarkStatistics()).toEqual(statistics);
    });
  });

  describe('updateConfig', () => {
    it('should partially update config', () => {
      updateConfig({ iterations: 50 });
      expect(benchmarkState.config.iterations).toBe(50);
      expect(benchmarkState.config.concurrency).toBe(1);
      expect(benchmarkState.config.delayBetweenMs).toBe(0);
    });

    it('should update multiple config fields', () => {
      updateConfig({ iterations: 100, concurrency: 5, delayBetweenMs: 200 });
      expect(benchmarkState.config).toEqual({
        iterations: 100,
        concurrency: 5,
        delayBetweenMs: 200,
        captureHeaders: [],
        expectedStatus: '',
      });
    });
  });

  describe('resetBenchmark', () => {
    it('should reset to idle status', () => {
      setRunning();
      resetBenchmark();
      expect(benchmarkStatus()).toBe('idle');
    });

    it('should clear iterations, statistics, distribution, and progress', () => {
      addIteration({ iteration: 0, status: 200, statusText: 'OK', duration: 100, size: 0, success: true, timestamp: Date.now() });
      updateProgress(5, 10);
      resetBenchmark();

      expect(benchmarkIterations()).toEqual([]);
      expect(benchmarkStatistics()).toBeNull();
      expect(benchmarkDistribution()).toEqual([]);
      expect(benchmarkProgress()).toEqual({ current: 0, total: 0 });
    });
  });
});
