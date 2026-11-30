import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { RATE_LIMIT_HEADERS } from '@nouto/core';
import type { BenchmarkIteration, BenchmarkResult } from '../../types';
import BenchmarkPanel from './BenchmarkPanel.svelte';
import { benchmarkState, initBenchmark, setCompleted, updateRateLimitConfig } from '../../stores/benchmark.svelte';

const START = 1_000_000;

function runResult(iterations: BenchmarkIteration[]): BenchmarkResult {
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
      totalDuration: 500, requestsPerSecond: 10,
      statusBreakdown: [],
    },
    iterations,
    distribution: [],
  };
}

const burst = (statuses: number[]): BenchmarkIteration[] =>
  statuses.map((status, i): BenchmarkIteration => ({
    iteration: i + 1, status, statusText: '', duration: 10, size: 0, success: true,
    timestamp: START + i * 100,
    headers: status === 429 ? { 'Retry-After': '5' } : {},
  }));

describe('BenchmarkPanel: rate limit test', () => {
  let target: HTMLElement;
  let instance: Record<string, unknown> | undefined;
  let postMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START + 410);
    initBenchmark({ requestId: 'r1', requestName: 'Req', requestMethod: 'GET', requestUrl: 'https://api.example.com' });
    postMessage = vi.fn();
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(BenchmarkPanel, { target, props: { postMessage } });
    flushSync();
  });

  afterEach(() => {
    if (instance) unmount(instance);
    instance = undefined;
    target.remove();
    vi.useRealTimers();
  });

  const button = (label: string) =>
    Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

  function click(label: string) {
    const el = button(label);
    if (!el) throw new Error(`no "${label}" button`);
    el.click();
    flushSync();
  }

  const startMessages = () => postMessage.mock.calls.map((c) => c[0]).filter((m) => m.type === 'startBenchmark');

  it('switches between the benchmark form and the rate limit form', () => {
    expect(button('Run Benchmark')).toBeDefined();
    click('Rate limit test');
    expect(button('Run test')).toBeDefined();
    expect(button('Run Benchmark')).toBeUndefined();
    click('Benchmark');
    expect(button('Run Benchmark')).toBeDefined();
  });

  it('sends the burst as a benchmark run', () => {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2 });
    flushSync();
    click('Run test');

    expect(startMessages()).toEqual([
      {
        type: 'startBenchmark',
        data: {
          config: {
            iterations: 5, concurrency: 1, delayBetweenMs: 0, intervalMs: 0,
            expectedStatus: '2xx, 429', captureHeaders: RATE_LIMIT_HEADERS,
          },
        },
      },
    ]);
  });

  it('shows the verdict when the burst completes with recovery off', () => {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2 });
    click('Run test');
    setCompleted(runResult(burst([200, 200, 200, 429, 429])));
    flushSync();

    expect(target.querySelector('.verdict-badge')?.textContent?.trim()).toBe('PASS');
    expect(target.textContent).toContain('3 requests accepted, first 429 at request 4');
    expect(button('New Test')).toBeDefined();
    expect(startMessages()).toHaveLength(1);
  });

  it('counts down, then sends the recovery request and shows it after a separator', () => {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2, checkRecovery: true });
    click('Run test');
    setCompleted(runResult(burst([200, 200, 200, 429, 429])));
    flushSync();

    // Retry-After: 5, plus the one second margin
    expect(target.textContent).toContain('Waiting 6s for the limit to reset');
    expect(target.textContent).toContain('from Retry-After');
    expect(startMessages()).toHaveLength(1);

    vi.advanceTimersByTime(3000);
    flushSync();
    expect(target.textContent).toContain('Waiting 3s for the limit to reset');
    expect(startMessages()).toHaveLength(1);

    vi.advanceTimersByTime(3000);
    flushSync();
    expect(startMessages()).toHaveLength(2);
    expect(startMessages()[1].data.config.iterations).toBe(1);
    expect(target.textContent).toContain('Sending the recovery request...');

    // The timer does not send it twice
    vi.advanceTimersByTime(5000);
    flushSync();
    expect(startMessages()).toHaveLength(2);

    setCompleted(runResult([
      { iteration: 1, status: 200, statusText: '', duration: 10, size: 0, success: true, timestamp: START + 6500 },
    ]));
    flushSync();

    expect(target.querySelector('.verdict-badge')?.textContent?.trim()).toBe('PASS');
    expect(target.querySelector('tr.separator')?.textContent?.trim()).toBe('Waited 6s for the limit to reset');
    expect(target.querySelectorAll('.iteration-section tbody tr:not(.separator)')).toHaveLength(6);
  });

  it('cancelling the wait keeps the burst verdict and sends nothing to the backend', () => {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2, checkRecovery: true });
    click('Run test');
    setCompleted(runResult(burst([200, 200, 200, 429, 429])));
    flushSync();
    click('Cancel');

    expect(postMessage.mock.calls.map((c) => c[0].type)).not.toContain('cancelBenchmark');
    expect(benchmarkState.status).toBe('cancelled');
    expect(target.textContent).toContain('Cancelled before the recovery request finished');

    // The cancelled wait never sends the recovery request
    vi.advanceTimersByTime(10_000);
    flushSync();
    expect(startMessages()).toHaveLength(1);
  });

  it('sends the combined results with an export request', () => {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2 });
    click('Run test');
    setCompleted(runResult(burst([200, 200, 200, 429, 429])));
    flushSync();
    click('Export JSON');

    const message = postMessage.mock.calls.map((c) => c[0]).find((m) => m.type === 'exportBenchmarkResults');
    expect(message.data.format).toBe('json');
    expect(message.data.rateLimitTest.config.limit).toBe(3);
    expect(message.data.rateLimitTest.verdict.passed).toBe(true);
    expect(message.data.rateLimitTest.iterations).toHaveLength(5);
  });

  it('sends a plain export request after a benchmark', () => {
    click('Run Benchmark');
    setCompleted(runResult(burst([200, 200])));
    flushSync();
    click('Export CSV');

    const message = postMessage.mock.calls.map((c) => c[0]).find((m) => m.type === 'exportBenchmarkResults');
    expect(message.data).toEqual({ format: 'csv' });
  });
});

describe('BenchmarkPanel: extra headers in a rate limit test', () => {
  let target: HTMLElement;
  let instance: Record<string, unknown> | undefined;
  let postMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    initBenchmark({ requestId: 'r1', requestName: 'Req', requestMethod: 'GET', requestUrl: 'https://api.example.com' });
    postMessage = vi.fn();
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(BenchmarkPanel, { target, props: { postMessage } });
    flushSync();
  });

  afterEach(() => {
    if (instance) unmount(instance);
    instance = undefined;
    target.remove();
  });

  const click = (label: string) => {
    Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)!.click();
    flushSync();
  };

  it('captures them in the run and shows their column next to the standard ones', () => {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 1, extraRequests: 1, extraHeaders: ['X-Quota-Used'] });
    flushSync();
    click('Run test');

    const start = postMessage.mock.calls.map((c) => c[0]).find((m) => m.type === 'startBenchmark');
    expect(start.data.config.captureHeaders).toEqual([...RATE_LIMIT_HEADERS, 'X-Quota-Used']);

    setCompleted(runResult([
      { iteration: 1, status: 200, statusText: '', duration: 10, size: 0, success: true, timestamp: 1000, headers: { 'X-Quota-Used': '1' } },
      { iteration: 2, status: 429, statusText: '', duration: 10, size: 0, success: true, timestamp: 1100, headers: { 'X-Quota-Used': '1', 'Retry-After': '5' } },
    ]));
    flushSync();

    const columns = Array.from(target.querySelectorAll('.iteration-section thead th.header-col')).map((th) => th.textContent);
    expect(columns).toEqual(['Retry-After', 'X-Quota-Used']);
  });
});
