import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type {
  BenchmarkConfig,
  BenchmarkIteration,
  BenchmarkStatistics,
  RateLimitTestConfig,
  RateLimitTestVerdict,
} from '../../types';
import BenchmarkConfigForm from './BenchmarkConfigForm.svelte';
import BenchmarkIterationTable from './BenchmarkIterationTable.svelte';
import BenchmarkStatisticsTable from './BenchmarkStatisticsTable.svelte';
import RateLimitTestForm from './RateLimitTestForm.svelte';
import RateLimitVerdict from './RateLimitVerdict.svelte';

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

describe('BenchmarkIterationTable in a rate limit test', () => {
  const rows = [
    iteration({ iteration: 1, headers: { 'X-RateLimit-Remaining': '0' } }),
    iteration({ iteration: 2, status: 429, headers: { 'X-RateLimit-Remaining': '0', 'Retry-After': '60' } }),
    iteration({ iteration: 3, timestamp: 62000, headers: { 'X-RateLimit-Remaining': '2' } }),
  ];
  const captureHeaders = ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'Retry-After', 'RateLimit'];

  it('hides captured header columns that are empty in every row', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows, captureHeaders, hideEmptyHeaders: true });
    expect(texts(root, 'thead th.header-col')).toEqual(['X-RateLimit-Remaining', 'Retry-After']);
    expect(texts(root, 'tbody tr:nth-child(1) td.header-col')).toEqual(['0', '-']);
  });

  it('keeps empty columns when hideEmptyHeaders is off', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows, captureHeaders });
    expect(texts(root, 'thead th.header-col')).toEqual(captureHeaders);
  });

  it('shows a separator row before the recovery request', () => {
    const root = render(BenchmarkIterationTable, {
      iterations: rows,
      captureHeaders,
      hideEmptyHeaders: true,
      separator: { beforeIteration: 3, label: 'Waited 61s for the limit to reset' },
    });
    const bodyRows = Array.from(root.querySelectorAll('tbody tr'));
    expect(bodyRows).toHaveLength(4);
    expect(bodyRows[2].classList.contains('separator')).toBe(true);
    expect(bodyRows[2].textContent?.trim()).toBe('Waited 61s for the limit to reset');
    // The separator spans every column: the 7 fixed ones plus the 2 visible headers
    expect(bodyRows[2].querySelector('td')?.getAttribute('colspan')).toBe('9');
  });
});

describe('RateLimitVerdict', () => {
  const verdict: RateLimitTestVerdict = {
    passed: false,
    summary: '4 requests accepted, first 429 at request 5 (+400ms)',
    checks: [
      { id: 'accepted', label: 'Exactly 3 requests accepted before the first 429', state: 'fail', detail: '4 requests accepted before the first 429, expected 3' },
      { id: 'limited', label: 'Every later request returns 429', state: 'pass', detail: '1 request returned 429' },
      { id: 'retryAfter', label: 'Retry-After on limited responses', state: 'warn', detail: 'Missing on 1 of 1 limited response' },
      { id: 'remaining', label: 'X-RateLimit-Remaining counts down to 0', state: 'skipped', detail: 'The responses have no X-RateLimit-Remaining header' },
      { id: 'recovery', label: 'The limit resets after the wait', state: 'skipped', detail: 'Check recovery is off' },
    ],
  };

  it('shows the overall result and the summary', () => {
    const root = render(RateLimitVerdict, { verdict });
    expect(texts(root, '.verdict-badge')).toEqual(['FAIL']);
    expect(root.querySelector('.verdict-badge')?.classList.contains('fail')).toBe(true);
    expect(texts(root, '.verdict-summary')).toEqual([verdict.summary]);
  });

  it('shows PASS for a passing verdict', () => {
    const root = render(RateLimitVerdict, { verdict: { ...verdict, passed: true } });
    expect(texts(root, '.verdict-badge')).toEqual(['PASS']);
  });

  it('lists every check with its state in words, its label and its detail', () => {
    const root = render(RateLimitVerdict, { verdict });
    expect(texts(root, '.check-state')).toEqual(['Fail', 'Pass', 'Warning', 'Skipped', 'Skipped']);
    expect(texts(root, '.check-label')).toEqual(verdict.checks.map((c) => c.label));
    expect(texts(root, '.check-detail')).toEqual(verdict.checks.map((c) => c.detail));
  });
});

describe('RateLimitTestForm', () => {
  const baseTest: RateLimitTestConfig = {
    limit: 3, windowSeconds: 60, extraRequests: 2, intervalMs: 0, limitedStatus: 429, checkRecovery: false,
  };

  function renderForm(config: Partial<RateLimitTestConfig> = {}) {
    const onUpdate = vi.fn();
    const onStart = vi.fn();
    const root = render(RateLimitTestForm, { config: { ...baseTest, ...config }, onUpdate, onStart });
    return { root, onUpdate, onStart };
  }

  const runButton = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('.start-btn')!;

  it('shows the total number of requests and enables the run button for valid settings', () => {
    const { root, onStart } = renderForm();
    expect(root.textContent).toContain('5 requests in total');
    expect(root.querySelector('.form-error')).toBeNull();
    runButton(root).click();
    expect(onStart).toHaveBeenCalled();
  });

  it('reports field changes as numbers', () => {
    const { root, onUpdate } = renderForm();
    const input = root.querySelector<HTMLInputElement>('#rl-limit')!;
    input.value = '10';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(onUpdate).toHaveBeenCalledWith({ limit: 10 });

    const recovery = root.querySelector<HTMLInputElement>('#rl-recovery')!;
    recovery.checked = true;
    recovery.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onUpdate).toHaveBeenCalledWith({ checkRecovery: true });
  });

  it('shows the error and disables the run button when the requests span the whole window', () => {
    const { root } = renderForm({ intervalMs: 15000 });
    expect(root.querySelector('.form-error')?.textContent).toBe(
      'Sending the requests takes 60s, which is not shorter than the 60s window. Lower the interval.',
    );
    expect(runButton(root).disabled).toBe(true);
  });

  it('disables the run button while a field is empty', () => {
    const { root } = renderForm({ limit: NaN });
    expect(root.querySelector('.form-error')?.textContent).toContain('Limit must be');
    expect(runButton(root).disabled).toBe(true);
  });
});

describe('form fields: info buttons and extra headers', () => {
  const baseTest: RateLimitTestConfig = {
    limit: 3, windowSeconds: 60, extraRequests: 2, intervalMs: 0, limitedStatus: 429, checkRecovery: false,
  };
  const baseConfig: BenchmarkConfig = {
    iterations: 10, concurrency: 1, delayBetweenMs: 0, captureHeaders: [], expectedStatus: '',
  };
  const infoNames = (root: HTMLElement) =>
    Array.from(root.querySelectorAll('button.info-btn')).map((b) => b.getAttribute('aria-label'));

  it('gives every benchmark field an info button', () => {
    const root = render(BenchmarkConfigForm, { config: baseConfig, onUpdate: vi.fn(), onStart: vi.fn() });
    expect(infoNames(root)).toEqual([
      'About Iterations',
      'About Concurrency',
      'About Delay between (ms)',
      'About Capture headers',
      'About Expected status',
    ]);
  });

  it('gives every rate limit field an info button', () => {
    const root = render(RateLimitTestForm, { config: baseTest, onUpdate: vi.fn(), onStart: vi.fn() });
    expect(infoNames(root)).toEqual([
      'About Limit',
      'About Window (s)',
      'About Extra requests',
      'About Interval (ms)',
      'About Limited status',
      'About Check recovery',
      'About Extra headers',
    ]);
  });

  it('opens the explanation for a field without starting a run', () => {
    const onStart = vi.fn();
    const root = render(RateLimitTestForm, { config: baseTest, onUpdate: vi.fn(), onStart });
    root.querySelector<HTMLButtonElement>('button[aria-label="About Limit"]')!.click();
    flushSync();

    expect(root.querySelector('[role="note"]')?.textContent).toContain(
      'The number of requests your API is meant to allow in one window',
    );
    expect(onStart).not.toHaveBeenCalled();
  });

  it('uses a placeholder for Capture headers that is not about rate limits', () => {
    const root = render(BenchmarkConfigForm, { config: baseConfig, onUpdate: vi.fn(), onStart: vi.fn() });
    expect(root.querySelector<HTMLInputElement>('#capture-headers')!.placeholder).toBe('Cache-Control, X-Request-Id');
  });

  it('stores extra header names trimmed, without empty entries', () => {
    const onUpdate = vi.fn();
    const root = render(RateLimitTestForm, { config: baseTest, onUpdate, onStart: vi.fn() });
    const input = root.querySelector<HTMLInputElement>('#rl-extra-headers')!;
    input.value = ' X-Rate-Limit-Remaining ,, X-Quota-Used ';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onUpdate).toHaveBeenCalledWith({ extraHeaders: ['X-Rate-Limit-Remaining', 'X-Quota-Used'] });
  });

  it('shows the extra headers already set', () => {
    const root = render(RateLimitTestForm, {
      config: { ...baseTest, extraHeaders: ['X-Quota-Used', 'X-Plan'] },
      onUpdate: vi.fn(),
      onStart: vi.fn(),
    });
    expect(root.querySelector<HTMLInputElement>('#rl-extra-headers')!.value).toBe('X-Quota-Used, X-Plan');
  });
});

describe('RateLimitTestForm: response details limit', () => {
  const baseTest: RateLimitTestConfig = {
    limit: 3, windowSeconds: 60, extraRequests: 2, intervalMs: 0, limitedStatus: 429, checkRecovery: false,
  };
  const note = (root: HTMLElement) => root.querySelector('.form-note')?.textContent?.replace(/\s+/g, ' ').trim();

  it('says nothing for a test of up to 200 requests', () => {
    expect(note(render(RateLimitTestForm, { config: baseTest, onUpdate: vi.fn(), onStart: vi.fn() }))).toBeUndefined();
    const atLimit = render(RateLimitTestForm, {
      config: { ...baseTest, limit: 198 }, onUpdate: vi.fn(), onStart: vi.fn(),
    });
    expect(note(atLimit)).toBeUndefined();
  });

  it('explains that a larger test keeps no response details, without blocking it', () => {
    const root = render(RateLimitTestForm, {
      config: { ...baseTest, limit: 199 }, onUpdate: vi.fn(), onStart: vi.fn(),
    });
    expect(note(root)).toBe(
      'Response details (the headers and body of each response) are kept only for tests of up to 200 requests.',
    );
    expect(root.querySelector<HTMLButtonElement>('.start-btn')!.disabled).toBe(false);
  });
});
