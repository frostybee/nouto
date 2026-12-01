import { describe, it, expect, afterEach } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { BenchmarkIteration, BenchmarkResponseDetails as Details } from '../../types';
import BenchmarkIterationTable from './BenchmarkIterationTable.svelte';
import BenchmarkResponseDetails from './BenchmarkResponseDetails.svelte';

let target: HTMLElement | undefined;
let instance: Record<string, unknown> | undefined;

function render(component: any, props: Record<string, unknown>): HTMLElement {
  cleanup();
  target = document.createElement('div');
  document.body.appendChild(target);
  instance = mount(component, { target, props });
  flushSync();
  return target;
}

function cleanup() {
  if (instance) unmount(instance);
  instance = undefined;
  target?.remove();
  target = undefined;
}

afterEach(() => {
  cleanup();
});

const texts = (root: HTMLElement, selector: string) =>
  Array.from(root.querySelectorAll(selector)).map((el) => el.textContent?.replace(/\s+/g, ' ').trim());

const jsonDetails: Details = {
  headers: { 'retry-after': '60', 'content-type': 'application/json', 'x-ratelimit-remaining': '0' },
  contentType: 'application/json',
  bodyKind: 'json',
  body: '{\n  "error": "Too Many Requests"\n}',
};

const iteration = (overrides: Partial<BenchmarkIteration> = {}): BenchmarkIteration => ({
  iteration: 1,
  status: 429,
  statusText: 'Too Many Requests',
  duration: 4,
  size: 62,
  success: true,
  timestamp: 1000,
  details: jsonDetails,
  ...overrides,
});

describe('BenchmarkResponseDetails', () => {
  it('shows the status line, the headers sorted by name, and the body', () => {
    const root = render(BenchmarkResponseDetails, { iteration: iteration() });

    expect(texts(root, '.status-line')).toEqual(['429 Too Many Requests']);
    expect(texts(root, 'dl.headers dt')).toEqual(['content-type', 'retry-after', 'x-ratelimit-remaining']);
    expect(texts(root, 'dl.headers dd')).toEqual(['application/json', '60', '0']);
    expect(root.querySelector('pre.body')?.textContent).toBe('{\n  "error": "Too Many Requests"\n}');
    expect(root.textContent).toContain('JSON');
    expect(root.textContent).toContain('62 B');
  });

  it('emphasises the highlighted headers, matching names in any letter case', () => {
    const root = render(BenchmarkResponseDetails, {
      iteration: iteration(),
      highlight: ['Retry-After', 'X-RateLimit-Remaining'],
    });
    const bold = Array.from(root.querySelectorAll('dl.headers dt.highlight')).map((el) => el.textContent);
    expect(bold).toEqual(['retry-after', 'x-ratelimit-remaining']);
  });

  it('shows several cookies one per line', () => {
    const root = render(BenchmarkResponseDetails, {
      iteration: iteration({
        details: { ...jsonDetails, headers: { 'set-cookie': 'session=abc; Path=/; HttpOnly, theme=dark; Path=/' } },
      }),
    });
    expect(texts(root, 'dl.headers dd div')).toEqual(['session=abc; Path=/; HttpOnly', 'theme=dark; Path=/']);
  });

  it('renders a body with markup as text, never as HTML', () => {
    const hostile = '<script>window.__pwned = true</script><img src=x onerror="window.__pwned = true">';
    const root = render(BenchmarkResponseDetails, {
      iteration: iteration({
        details: { headers: { 'x-html': '<b>bold</b>' }, bodyKind: 'text', body: hostile },
      }),
    });

    expect(root.querySelector('pre.body')?.textContent).toBe(hostile);
    expect(root.querySelector('pre.body script')).toBeNull();
    expect(root.querySelector('pre.body img')).toBeNull();
    expect(root.querySelector('dl.headers b')).toBeNull();
    expect(texts(root, 'dl.headers dd')).toEqual(['<b>bold</b>']);
    expect((window as any).__pwned).toBeUndefined();
  });

  it('says so when the body is empty', () => {
    const root = render(BenchmarkResponseDetails, {
      iteration: iteration({ status: 204, statusText: 'No Content', size: 0, details: { headers: {}, bodyKind: 'empty' } }),
    });
    expect(root.querySelector('pre.body')).toBeNull();
    expect(root.textContent).toContain('No body');
    expect(root.textContent).toContain('No headers');
  });

  it('does not show a binary body, and states its type and size', () => {
    const root = render(BenchmarkResponseDetails, {
      iteration: iteration({
        size: 12595,
        details: { headers: { 'content-type': 'image/png' }, contentType: 'image/png', bodyKind: 'binary' },
      }),
    });
    expect(root.querySelector('pre.body')).toBeNull();
    expect(root.textContent).toContain('Binary response (image/png), 12.3 KB, not shown');
  });

  it('says how much of a cut body is shown', () => {
    const root = render(BenchmarkResponseDetails, {
      iteration: iteration({ size: 428032, details: { ...jsonDetails, bodyTruncated: true } }),
    });
    expect(root.textContent).toContain('Showing the first 8,000 characters of 418.0 KB');
  });

  it('says when headers were cut', () => {
    const root = render(BenchmarkResponseDetails, {
      iteration: iteration({ details: { ...jsonDetails, headersTruncated: true } }),
    });
    expect(root.textContent).toContain('Some headers were cut');
  });

  it('offers to copy the headers and the body, and not an absent body', () => {
    const withBody = render(BenchmarkResponseDetails, { iteration: iteration() });
    expect(withBody.textContent).toContain('Copy headers');
    expect(withBody.textContent).toContain('Copy body');

    const empty = render(BenchmarkResponseDetails, {
      iteration: iteration({ details: { headers: { a: '1' }, bodyKind: 'empty' } }),
    });
    expect(empty.textContent).toContain('Copy headers');
    expect(empty.textContent).not.toContain('Copy body');
  });

  it('renders nothing for an iteration without details', () => {
    const root = render(BenchmarkResponseDetails, { iteration: iteration({ details: undefined }) });
    expect(root.querySelector('.response-details')).toBeNull();
  });
});

describe('BenchmarkIterationTable: expandable rows', () => {
  const rows = (): BenchmarkIteration[] => [
    iteration({ iteration: 1, status: 200, statusText: 'OK', details: { headers: { a: '1' }, bodyKind: 'text', body: 'first' } }),
    iteration({ iteration: 2 }),
    // A request that got no response has no details
    iteration({ iteration: 3, status: 0, statusText: 'Error', success: false, error: 'timeout', details: undefined }),
  ];

  const toggles = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLButtonElement>('button.toggle-btn'));
  const dataRows = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('tr.data-row'));
  const detailRows = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('tr.detail-row'));

  function click(el: HTMLElement) {
    el.click();
    flushSync();
  }

  it('has no expand column when no row has details', () => {
    const root = render(BenchmarkIterationTable, {
      iterations: rows().map((r) => ({ ...r, details: undefined })),
    });
    expect(root.querySelector('.toggle-col')).toBeNull();
    expect(texts(root, 'thead th')).toEqual(['#', 'Elapsed', 'Status', 'Duration', 'Size', 'Result', 'Error']);
    click(dataRows(root)[0]);
    expect(detailRows(root)).toHaveLength(0);
  });

  it('gives each row with details a labelled, collapsed toggle button', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    const buttons = toggles(root);

    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute('type')).toBe('button');
    expect(buttons[0].getAttribute('aria-expanded')).toBe('false');
    expect(buttons[0].getAttribute('aria-label')).toBe('Show response details for request 1');
    expect(detailRows(root)).toHaveLength(0);
    // The row without details has an empty cell in the toggle column
    expect(dataRows(root)[2].querySelector('button')).toBeNull();
    expect(dataRows(root)[2].classList.contains('clickable')).toBe(false);
  });

  it('opens and closes a row from its button, and links the button to the details', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    click(toggles(root)[1]);

    const button = toggles(root)[1];
    const details = detailRows(root);
    expect(details).toHaveLength(1);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('Hide response details for request 2');
    expect(button.getAttribute('aria-controls')).toBe(details[0].id);
    expect(details[0].textContent).toContain('429 Too Many Requests');
    // The details follow their own row
    expect(dataRows(root)[1].nextElementSibling).toBe(details[0]);

    click(toggles(root)[1]);
    expect(detailRows(root)).toHaveLength(0);
  });

  it('spans the details across every column', () => {
    const root = render(BenchmarkIterationTable, {
      iterations: rows().map((r) => ({ ...r, headers: { 'Retry-After': '60' } })),
      captureHeaders: ['Retry-After'],
      expected: ['Accepted', '429', '429'],
    });
    click(toggles(root)[0]);
    const columns = root.querySelectorAll('thead th').length;
    expect(columns).toBe(10);
    expect(detailRows(root)[0].querySelector('td')?.getAttribute('colspan')).toBe(String(columns));
  });

  it('toggles when the row itself is clicked', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    click(dataRows(root)[0].querySelector('td.num') as HTMLElement);
    expect(detailRows(root)).toHaveLength(1);
    click(dataRows(root)[0].querySelector('td.num') as HTMLElement);
    expect(detailRows(root)).toHaveLength(0);
  });

  it('does not toggle twice when the button inside the row is clicked', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    // The click bubbles from the button to the row; only the button should act on it
    click(toggles(root)[0]);
    expect(detailRows(root)).toHaveLength(1);
  });

  it('does not toggle a row that has no details', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    click(dataRows(root)[2]);
    expect(detailRows(root)).toHaveLength(0);
  });

  it('does not toggle when the click ends a text selection', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    const cell = dataRows(root)[0].querySelector('td.num') as HTMLElement;
    const original = window.getSelection;
    window.getSelection = () => ({ isCollapsed: false }) as Selection;
    try {
      click(cell);
      expect(detailRows(root)).toHaveLength(0);

      // With nothing selected, the same click toggles the row
      window.getSelection = () => ({ isCollapsed: true }) as Selection;
      click(cell);
      expect(detailRows(root)).toHaveLength(1);
    } finally {
      window.getSelection = original;
    }
  });

  it('still toggles where the page cannot report a selection', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    const original = window.getSelection;
    (window as any).getSelection = undefined;
    try {
      click(dataRows(root)[0].querySelector('td.num') as HTMLElement);
      expect(detailRows(root)).toHaveLength(1);
    } finally {
      window.getSelection = original;
    }
  });

  it('keeps the details open when something inside them is clicked', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    click(toggles(root)[0]);
    click(detailRows(root)[0].querySelector('pre.body') as HTMLElement);
    expect(detailRows(root)).toHaveLength(1);
  });

  it('lets several rows be open at once', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    click(toggles(root)[0]);
    click(toggles(root)[1]);
    expect(detailRows(root).map((r) => r.id)).toEqual(['iteration-details-1', 'iteration-details-2']);
  });

  it('stripes by row index, whatever detail rows sit in between', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows() });
    const striped = () => dataRows(root).map((r) => r.classList.contains('alt'));
    expect(striped()).toEqual([false, true, false]);
    click(toggles(root)[0]);
    expect(striped()).toEqual([false, true, false]);
  });

  it('passes the header names to emphasise to the details', () => {
    const root = render(BenchmarkIterationTable, { iterations: rows(), highlightHeaders: ['Retry-After'] });
    click(toggles(root)[1]);
    expect(texts(root, 'dl.headers dt.highlight')).toEqual(['retry-after']);
  });
});

describe('BenchmarkIterationTable: result wording', () => {
  const row = (n: number, success: boolean): BenchmarkIteration => ({
    iteration: n, status: 200, statusText: 'OK', duration: 5, size: 0, success, timestamp: 1000 + n,
  });

  it('says OK and FAIL in a plain benchmark', () => {
    const root = render(BenchmarkIterationTable, { iterations: [row(1, true), row(2, false)] });
    expect(texts(root, '.badge')).toEqual(['OK', 'FAIL']);
  });

  it('says As expected and Unexpected when rows are judged against an expectation', () => {
    const root = render(BenchmarkIterationTable, {
      iterations: [row(1, true), row(2, false)],
      expected: ['Accepted', '429'],
    });
    expect(texts(root, '.badge')).toEqual(['As expected', 'Unexpected']);
    // The colours still follow pass and fail
    const badges = Array.from(root.querySelectorAll('.badge'));
    expect(badges.map((b) => b.classList.contains('fail'))).toEqual([false, true]);
  });
});

describe('BenchmarkIterationTable: explanation of the Expected and Result columns', () => {
  const row = (n: number, details = false): BenchmarkIteration => ({
    iteration: n, status: 200, statusText: 'OK', duration: 5, size: 0, success: true, timestamp: 1000 + n,
    ...(details ? { details: { headers: {}, bodyKind: 'empty' as const } } : {}),
  });
  const infoButton = (root: HTMLElement) =>
    root.querySelector<HTMLButtonElement>('h3 button[aria-label="About the Expected and Result columns"]');

  it('has no info button in a plain benchmark, which has no such columns', () => {
    const root = render(BenchmarkIterationTable, { iterations: [row(1)] });
    expect(infoButton(root)).toBeNull();
    expect(texts(root, 'h3')).toEqual(['Iterations (1)']);
  });

  it('explains the columns next to the heading when rows are judged against an expectation', () => {
    const root = render(BenchmarkIterationTable, { iterations: [row(1)], expected: ['Accepted'] });
    infoButton(root)!.click();
    flushSync();

    const note = root.querySelector('h3 [role="note"]')?.textContent ?? '';
    expect(note).toContain('Expected shows what a correct rate limit does with that request');
    expect(note).toContain('A request can return 200 and still be Unexpected');
    expect(note).not.toContain('Click a row');
  });

  it('mentions expanding a row only when rows can be expanded', () => {
    const root = render(BenchmarkIterationTable, { iterations: [row(1, true)], expected: ['Accepted'] });
    infoButton(root)!.click();
    flushSync();
    expect(root.querySelector('h3 [role="note"]')?.textContent).toContain(
      'Click a row to see the headers and body of its response.',
    );
  });
});
