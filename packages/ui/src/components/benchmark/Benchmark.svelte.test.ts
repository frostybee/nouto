import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { BenchmarkConfig, BenchmarkIteration, BenchmarkStatistics } from '../../types';
import BenchmarkConfigForm from './BenchmarkConfigForm.svelte';
import BenchmarkIterationTable from './BenchmarkIterationTable.svelte';
import BenchmarkStatisticsTable from './BenchmarkStatisticsTable.svelte';

let target: HTMLElement | undefined;
let instance: Record<string, unknown> | undefined;

function render<P extends Record<string, unknown>>(component: any, props: P): HTMLElement {
  target = document.createElement('div');
  document.body.appendChild(target);
  instance = mount(component, { target, props });
  flushSync();
  return target;
}

afterEach(() => {
  if (instance) unmount(instance);
  instance = undefined;
  target?.remove();
  target = undefined;
});

const texts = (root: HTMLElement, selector: string) =>
  Array.from(root.querySelectorAll(selector)).map((el) => el.textContent?.replace(/\s+/g, ' ').trim());

const iteration = (overrides: Partial<BenchmarkIteration>): BenchmarkIteration => ({
  iteration: 1,
  status: 200,
  statusText: 'OK',
  duration: 40,
  size: 0,
  success: true,
  timestamp: 1000,
  ...overrides,
});

describe('BenchmarkIterationTable', () => {
  it('shows each send time as an offset from the first request', () => {
    const root = render(BenchmarkIterationTable, {
      iterations: [
        iteration({ iteration: 1, timestamp: 5000 }),
        iteration({ iteration: 2, timestamp: 5212 }),
      ],
    });

    expect(texts(root, 'thead th')).toEqual(['#', 'Elapsed', 'Status', 'Duration', 'Size', 'Result', 'Error']);
    expect(texts(root, 'tbody tr td:nth-child(2)')).toEqual(['+0ms', '+212ms']);
  });

  it('adds one column per captured header, with a dash for a missing value', () => {
    const root = render(BenchmarkIterationTable, {
      captureHeaders: ['X-RateLimit-Remaining', 'Retry-After'],
      iterations: [
        iteration({ iteration: 1, headers: { 'X-RateLimit-Remaining': '0' } }),
        iteration({
          iteration: 2,
          status: 429,
          headers: { 'X-RateLimit-Remaining': '0', 'Retry-After': '60' },
        }),
      ],
    });

    expect(texts(root, 'thead th.header-col')).toEqual(['X-RateLimit-Remaining', 'Retry-After']);
    expect(texts(root, 'tbody tr:nth-child(1) td.header-col')).toEqual(['0', '-']);
    expect(texts(root, 'tbody tr:nth-child(2) td.header-col')).toEqual(['0', '60']);
  });
});

describe('BenchmarkStatisticsTable', () => {
  const statistics: BenchmarkStatistics = {
    totalIterations: 6,
    successCount: 5,
    failCount: 1,
    min: 5,
    max: 30000,
    mean: 100,
    median: 40,
    p50: 40,
    p75: 41,
    p90: 43,
    p95: 43,
    p99: 43,
    totalDuration: 1000,
    requestsPerSecond: 6,
    statusBreakdown: [
      { status: 0, count: 1, mean: 30000, success: false },
      { status: 200, count: 3, mean: 41.4, success: true },
      { status: 429, count: 2, mean: 6, success: true },
    ],
  };

  it('shows one chip per status with its count and mean', () => {
    const root = render(BenchmarkStatisticsTable, { statistics });
    expect(texts(root, '.status-chip')).toEqual(['Error × 1 30000ms', '200 × 3 41ms', '429 × 2 6ms']);
  });

  it('colours each chip by whether the status counts as success', () => {
    const root = render(BenchmarkStatisticsTable, { statistics });
    const chips = Array.from(root.querySelectorAll('.status-chip'));
    expect(chips.map((chip) => chip.classList.contains('pass'))).toEqual([false, true, true]);
    expect(chips.map((chip) => chip.classList.contains('fail'))).toEqual([true, false, false]);
  });

  it('renders no status row when the result has no breakdown', () => {
    const { statusBreakdown: _omitted, ...legacy } = statistics;
    const root = render(BenchmarkStatisticsTable, { statistics: legacy as BenchmarkStatistics });
    expect(root.querySelector('.status-codes')).toBeNull();
  });
});

describe('BenchmarkConfigForm', () => {
  const baseConfig: BenchmarkConfig = {
    iterations: 10,
    concurrency: 1,
    delayBetweenMs: 0,
    captureHeaders: [],
    expectedStatus: '',
  };

  function renderForm(config: Partial<BenchmarkConfig> = {}) {
    const onUpdate = vi.fn();
    const onStart = vi.fn();
    const root = render(BenchmarkConfigForm, { config: { ...baseConfig, ...config }, onUpdate, onStart });
    return { root, onUpdate, onStart };
  }

  function setValue(root: HTMLElement, id: string, value: string, event: 'input' | 'change') {
    const input = root.querySelector<HTMLInputElement>(`#${id}`)!;
    input.value = value;
    input.dispatchEvent(new Event(event, { bubbles: true }));
    flushSync();
  }

  const runButton = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('.start-btn')!;

  it('keeps the delay field for concurrent runs and says it applies between batches', () => {
    const sequential = renderForm({ concurrency: 1 });
    expect(sequential.root.querySelector('#delay')).not.toBeNull();
    expect(sequential.root.textContent).not.toContain('Between batches');
    unmount(instance!);
    instance = undefined;

    const concurrent = renderForm({ concurrency: 4 });
    expect(concurrent.root.querySelector('#delay')).not.toBeNull();
    expect(concurrent.root.textContent).toContain('Between batches');
  });

  it('stores captured header names trimmed, without empty entries', () => {
    const { root, onUpdate } = renderForm();
    setValue(root, 'capture-headers', ' X-RateLimit-Remaining ,, Retry-After ,', 'change');
    expect(onUpdate).toHaveBeenCalledWith({ captureHeaders: ['X-RateLimit-Remaining', 'Retry-After'] });
  });

  it('passes the expected status through as typed', () => {
    const { root, onUpdate } = renderForm();
    setValue(root, 'expected-status', '2xx, 429', 'input');
    expect(onUpdate).toHaveBeenCalledWith({ expectedStatus: '2xx, 429' });
  });

  it('shows the default rule as the hint for an empty or valid expected status', () => {
    for (const expectedStatus of ['', '2xx, 429']) {
      const { root } = renderForm({ expectedStatus });
      expect(root.querySelector('#expected-status-hint')?.textContent).toContain(
        'Empty: status below 400 counts as success',
      );
      expect(runButton(root).disabled).toBe(false);
      unmount(instance!);
      instance = undefined;
    }
  });

  it('shows the parser error and disables the run button for an invalid expected status', () => {
    const { root } = renderForm({ expectedStatus: '2xx, abc' });
    expect(root.querySelector('#expected-status-hint')?.textContent).toContain(
      '"abc" is not a status code (429) or a class (2xx)',
    );
    expect(runButton(root).disabled).toBe(true);
  });
});
