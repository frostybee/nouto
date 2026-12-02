import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { RATE_LIMIT_HEADERS } from '@nouto/core';
import type { BenchmarkIteration, BenchmarkResult } from '../../types';
import BenchmarkPanel from './BenchmarkPanel.svelte';
import {
  benchmarkState,
  initBenchmark,
  setCompleted,
  addIteration,
  flushBenchmarkUpdates,
  updateRateLimitConfig,
} from '../../stores/benchmark.svelte';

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
            expectedStatus: '2xx, 429', captureHeaders: RATE_LIMIT_HEADERS, captureDetails: true,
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

  it('cancelling a run tells the backend once and shows that the cancel is pending', () => {
    click('Run Benchmark');
    click('Cancel');

    const pending = button('Cancelling...');
    expect(pending?.disabled).toBe(true);
    pending?.click();
    flushSync();
    expect(postMessage.mock.calls.map((c) => c[0].type).filter((t) => t === 'cancelBenchmark')).toHaveLength(1);

    setCompleted({ ...runResult(burst([200, 200])), cancelled: true });
    flushSync();
    expect(benchmarkState.status).toBe('cancelled');
    expect(button('New Benchmark')).toBeDefined();
  });

  it('shows only the latest rows of a large run while it is in progress', () => {
    click('Run Benchmark');
    const rows = burst(Array.from({ length: 450 }, () => 200));
    for (const row of rows) addIteration(row);
    flushBenchmarkUpdates();
    flushSync();

    const live = Array.from(target.querySelectorAll('.iteration-section tbody tr.data-row'));
    expect(live).toHaveLength(200);
    expect(target.querySelector('.iteration-section h3')?.textContent).toContain('Iterations (450)');
    expect(target.querySelector('.iteration-section h3')?.textContent).toContain('showing the latest 200');
    // Row 251 is the first one shown; its elapsed time still counts from request 1
    const first = Array.from(live[0].querySelectorAll('td')).map((td) => td.textContent?.trim());
    expect(first.slice(0, 2)).toEqual(['251', '+25000ms']);

    // The results list every iteration
    setCompleted(runResult(rows));
    flushSync();
    expect(target.querySelectorAll('.iteration-section tbody tr.data-row')).toHaveLength(450);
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

describe('BenchmarkPanel: rate limit results', () => {
  let target: HTMLElement;
  let instance: Record<string, unknown> | undefined;

  beforeEach(() => {
    initBenchmark({ requestId: 'r1', requestName: 'Req', requestMethod: 'GET', requestUrl: 'https://api.example.com' });
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(BenchmarkPanel, { target, props: { postMessage: vi.fn() } });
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
  const cells = (selector: string) =>
    Array.from(target.querySelectorAll(selector)).map((el) => el.textContent?.replace(/\s+/g, ' ').trim());

  function runTest(statuses: number[]) {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2 });
    flushSync();
    click('Run test');
    setCompleted(runResult(burst(statuses)));
    flushSync();
  }

  it('marks the requests that should have been limited as failed when the API has no limit', () => {
    runTest([200, 200, 200, 200, 200]);

    expect(cells('.iteration-section thead th')).toContain('Expected');
    expect(cells('.iteration-section td.expected')).toEqual(['Accepted', 'Accepted', 'Accepted', '429', '429']);
    expect(cells('.iteration-section .badge')).toEqual([
      'As expected', 'As expected', 'As expected', 'Unexpected', 'Unexpected',
    ]);
    expect(target.querySelectorAll('.iteration-section tr.failed')).toHaveLength(2);
  });

  it('marks every request as fine for a correct limiter', () => {
    runTest([200, 200, 200, 429, 429]);
    expect(cells('.iteration-section td.expected')).toEqual(['Accepted', 'Accepted', 'Accepted', '429', '429']);
    expect(cells('.iteration-section .badge')).toEqual(Array(5).fill('As expected'));
  });

  it('shows Accepted and Limited counts in place of Success and Failed', () => {
    runTest([200, 200, 200, 429, 429]);
    expect(cells('.stat-card .stat-label')).toEqual(['Total', 'Accepted', 'Limited', 'Req/s']);
    expect(cells('.stat-card.accepted .stat-value')).toEqual(['3']);
    expect(cells('.stat-card.limited .stat-value')).toEqual(['2']);
  });

  it('states the settings the test ran with', () => {
    runTest([200, 200, 200, 429, 429]);
    expect(cells('.verdict-settings')).toEqual([
      'Tested: limit of 3 requests per 60s, 5 requests sent, each request sent when the previous one finished, limited status 429, recovery check off',
    ]);
  });

  it('shows a hint when nothing was limited, and none when the test passes', () => {
    runTest([200, 200, 200, 200, 200]);
    expect(cells('.verdict-hint')[0]).toContain('No request was limited. Common causes');
    click('New Test');
    click('Run test');
    setCompleted(runResult(burst([200, 200, 200, 429, 429])));
    flushSync();
    expect(target.querySelector('.verdict-hint')).toBeNull();
  });

  it('keeps Success and Failed, and no Expected column, for a plain benchmark', () => {
    click('Run Benchmark');
    setCompleted(runResult(burst([200, 200])));
    flushSync();
    expect(cells('.stat-card .stat-label')).toEqual(['Total', 'Success', 'Failed', 'Req/s']);
    expect(cells('.iteration-section thead th')).not.toContain('Expected');
    expect(cells('.iteration-section .badge')).toEqual(['OK', 'OK']);
  });
});

describe('BenchmarkPanel: response details', () => {
  let target: HTMLElement;
  let instance: Record<string, unknown> | undefined;

  beforeEach(() => {
    initBenchmark({ requestId: 'r1', requestName: 'Req', requestMethod: 'GET', requestUrl: 'https://api.example.com' });
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(BenchmarkPanel, { target, props: { postMessage: vi.fn() } });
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
  const toggles = () => Array.from(target.querySelectorAll<HTMLButtonElement>('button.toggle-btn'));
  const openRows = () => Array.from(target.querySelectorAll('tr.detail-row')).map((r) => r.id);

  const withDetails = (statuses: number[]): BenchmarkIteration[] =>
    burst(statuses).map((it) => ({
      ...it,
      details: {
        headers: { 'content-type': 'application/json', ...(it.status === 429 ? { 'retry-after': '5' } : {}) },
        bodyKind: 'json' as const,
        body: `{"request":${it.iteration}}`,
      },
    }));

  function runTest(iterations: BenchmarkIteration[]) {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2 });
    flushSync();
    click('Run test');
    setCompleted(runResult(iterations));
    flushSync();
  }

  it('lets a row of a finished rate limit test be expanded to its headers and body', () => {
    runTest(withDetails([200, 200, 200, 429, 429]));
    expect(toggles()).toHaveLength(5);

    toggles()[3].click();
    flushSync();
    expect(openRows()).toEqual(['iteration-details-4']);
    expect(target.querySelector('tr.detail-row pre.body')?.textContent).toBe('{"request":4}');
    // The rate limit headers are the emphasised ones
    const bold = Array.from(target.querySelectorAll('dl.headers dt.highlight')).map((el) => el.textContent);
    expect(bold).toEqual(['retry-after']);
  });

  it('keeps a row open when the final result replaces the live rows', () => {
    click('Rate limit test');
    updateRateLimitConfig({ limit: 3, extraRequests: 2 });
    flushSync();
    click('Run test');
    const live = withDetails([200, 200, 200, 429, 429]);
    for (const row of live.slice(0, 2)) addIteration(row);
    flushBenchmarkUpdates();
    flushSync();

    toggles()[1].click();
    flushSync();
    expect(openRows()).toEqual(['iteration-details-2']);

    setCompleted(runResult(live));
    flushSync();
    expect(openRows()).toEqual(['iteration-details-2']);
  });

  it('closes the open rows when a new test starts', () => {
    runTest(withDetails([200, 200, 200, 429, 429]));
    toggles()[0].click();
    flushSync();
    expect(openRows()).toHaveLength(1);

    click('New Test');
    click('Run test');
    setCompleted(runResult(withDetails([200, 200, 200, 429, 429])));
    flushSync();
    expect(openRows()).toHaveLength(0);
  });

  it('has no expand column when the run kept no details', () => {
    runTest(burst([200, 200, 200, 429, 429]));
    expect(toggles()).toHaveLength(0);
  });

  it('has no expand column after a plain benchmark', () => {
    click('Run Benchmark');
    setCompleted(runResult(burst([200, 200])));
    flushSync();
    expect(toggles()).toHaveLength(0);
  });

  it('sends the details with an export request, for the host to mask and write', () => {
    const postMessage = vi.fn();
    unmount(instance!);
    instance = mount(BenchmarkPanel, { target, props: { postMessage } });
    flushSync();
    runTest(withDetails([200, 200, 200, 429, 429]));
    click('Export JSON');

    const message = postMessage.mock.calls.map((c) => c[0]).find((m) => m.type === 'exportBenchmarkResults');
    expect(message.data.rateLimitTest.iterations[3].details.body).toBe('{"request":4}');
  });
});
