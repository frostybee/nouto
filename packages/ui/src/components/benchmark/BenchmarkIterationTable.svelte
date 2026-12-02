<script lang="ts">
  import { elapsedMs } from '@nouto/core';
  import type { BenchmarkIteration } from '../../types';
  import BenchmarkResponseDetails from './BenchmarkResponseDetails.svelte';
  import InfoPopover from '../shared/InfoPopover.svelte';

  let {
    iterations,
    captureHeaders = [],
    hideEmptyHeaders = false,
    separator,
    expected,
    highlightHeaders = [],
    maxRows,
    expandedRows = $bindable(new Set<number>()),
  }: {
    iterations: BenchmarkIteration[];
    captureHeaders?: string[];
    /** Leave out a captured header's column when no iteration has a value for it */
    hideEmptyHeaders?: boolean;
    /** A full-width row shown before the iteration with this number */
    separator?: { beforeIteration: number; label: string };
    /** What a rate limit test expected of each iteration, by position; adds an Expected column */
    expected?: string[];
    /** Header names to emphasise in an expanded row's response details */
    highlightHeaders?: string[];
    /**
     * Show only the most recent rows, at most this many. Used while a run is in
     * progress, when rendering every row of a large run would stall the panel.
     */
    maxRows?: number;
    /**
     * Iteration numbers of the open rows. Several can be open, to compare responses.
     * Bind it to keep rows open when the table is replaced, as happens when a run
     * finishes and the results view takes over from the live view.
     */
    expandedRows?: Set<number>;
  } = $props();

  // With expectations, a row is judged against what the test expected of it. "FAIL" on
  // a request that returned 200 would read as a failed request, so the wording differs.
  function resultLabel(success: boolean): string {
    if (expected) return success ? 'As expected' : 'Unexpected';
    return success ? 'OK' : 'FAIL';
  }

  // Rows can be expanded when the run kept response details (a rate limit test)
  const expandable = $derived(iterations.some((iter) => iter.details !== undefined));

  // Explains the Expected and Result columns, which only a rate limit test has
  const expectationsInfo = $derived(
    'Each row is one request. Expected shows what a correct rate limit does with that request: ' +
      'it accepts the first requests, up to the limit, rejects the rest with the limited status, ' +
      'and accepts the request sent after the wait. Accepted means the rate limit let the request through, ' +
      'so a response such as 401 or 409 counts as accepted. Result shows "As expected" when the response ' +
      'matched and "Unexpected" when it did not. A request can return 200 and still be Unexpected, ' +
      'because it should have been rejected.' +
      (expandable ? ' Click a row to see the headers and body of its response.' : ''),
  );

  function toggle(iteration: number) {
    const next = new Set(expandedRows);
    if (!next.delete(iteration)) next.add(iteration);
    expandedRows = next;
  }

  // A new run starts with no rows. Rows left open from the previous run would
  // otherwise open again on the new run's requests.
  $effect(() => {
    if (iterations.length === 0 && expandedRows.size > 0) expandedRows = new Set();
  });

  function handleRowClick(e: MouseEvent, iter: BenchmarkIteration) {
    if (!iter.details) return;
    // The toggle button handles its own click
    if ((e.target as HTMLElement).closest('button, a')) return;
    // Dragging to select text in a row ends with a click, which is not a toggle
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed) return;
    toggle(iter.iteration);
  }

  const headerColumns = $derived(
    hideEmptyHeaders
      ? captureHeaders.filter((name) => iterations.some((iter) => iter.headers?.[name] !== undefined))
      : captureHeaders,
  );
  const columnCount = $derived(7 + headerColumns.length + (expected ? 1 : 0) + (expandable ? 1 : 0));

  // Send time of each request, as an offset from the first one
  const elapsed = $derived(elapsedMs(iterations));

  // Index of the first row shown; rows before it are hidden by `maxRows`
  const offset = $derived(maxRows !== undefined && iterations.length > maxRows ? iterations.length - maxRows : 0);
  const visible = $derived(offset > 0 ? iterations.slice(offset) : iterations);
</script>

<div class="iteration-section">
  <h3>
    Iterations ({iterations.length})
    {#if offset > 0}
      <span class="showing">showing the latest {visible.length}</span>
    {/if}
    {#if expected}
      <InfoPopover label="the Expected and Result columns" text={expectationsInfo} />
    {/if}
  </h3>
  <div class="table-container" class:expandable>
    <table>
      <thead>
        <tr>
          {#if expandable}
            <th class="toggle-col"><span class="sr-only">Response details</span></th>
          {/if}
          <th>#</th>
          <th>Elapsed</th>
          <th>Status</th>
          <th>Duration</th>
          <th>Size</th>
          {#each headerColumns as name}
            <th class="header-col">{name}</th>
          {/each}
          {#if expected}
            <th>Expected</th>
          {/if}
          <th>Result</th>
          <th>Error</th>
        </tr>
      </thead>
      <tbody>
        {#each visible as iter, row (iter.iteration)}
          {@const i = offset + row}
          {#if separator && iter.iteration === separator.beforeIteration}
            <tr class="separator">
              <td colspan={columnCount}>{separator.label}</td>
            </tr>
          {/if}
          {@const isOpen = iter.details !== undefined && expandedRows.has(iter.iteration)}
          <tr
            class="data-row"
            class:alt={i % 2 === 1}
            class:failed={!iter.success}
            class:clickable={iter.details !== undefined}
            class:open={isOpen}
            onclick={(e) => handleRowClick(e, iter)}
          >
            {#if expandable}
              <td class="toggle-col">
                {#if iter.details}
                  <button
                    type="button"
                    class="toggle-btn"
                    aria-expanded={isOpen}
                    aria-controls="iteration-details-{iter.iteration}"
                    aria-label="{isOpen ? 'Hide' : 'Show'} response details for request {iter.iteration}"
                    onclick={() => toggle(iter.iteration)}
                  ><span class="chevron" class:open={isOpen} aria-hidden="true"></span></button>
                {/if}
              </td>
            {/if}
            <td class="num">{iter.iteration}</td>
            <td class="num">+{elapsed[i]}ms</td>
            <td>{iter.status || '-'}</td>
            <td class="num">{iter.duration}ms</td>
            <td class="num">{iter.size > 0 ? `${(iter.size / 1024).toFixed(1)}KB` : '-'}</td>
            {#each headerColumns as name}
              <td class="header-col">{iter.headers?.[name] ?? '-'}</td>
            {/each}
            {#if expected}
              <td class="expected">{expected[i] ?? ''}</td>
            {/if}
            <td>
              <span class="badge" class:pass={iter.success} class:fail={!iter.success}>
                {resultLabel(iter.success)}
              </span>
            </td>
            <td class="error">{iter.error || ''}</td>
          </tr>
          {#if isOpen}
            <tr class="detail-row" id="iteration-details-{iter.iteration}">
              <td colspan={columnCount}>
                <BenchmarkResponseDetails iteration={iter} highlight={highlightHeaders} />
              </td>
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
</div>

<style>
  .iteration-section {
    margin-bottom: 1.231rem;
  }

  h3 {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    font-size: 1.154rem;
    font-weight: 600;
    margin: 0 0 0.923rem;
    padding-bottom: 0.615rem;
    border-bottom: 1px solid var(--hf-panel-border);
  }

  .showing {
    font-size: 0.846rem;
    font-weight: 400;
    color: var(--hf-descriptionForeground);
  }

  .table-container {
    max-height: 38.462rem;
    overflow: auto;
    border: 1px solid var(--hf-panel-border);
    border-radius: 0.308rem;
  }

  /* Expanded rows hold their own scrolling body preview. A height cap here would
     nest that inside a second scroll area, so the page scrolls instead. Runs that
     keep details have at most 200 rows. */
  .table-container.expandable {
    max-height: none;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.923rem;
  }

  th, td {
    padding: 0.462rem 0.769rem;
    border-bottom: 1px solid var(--hf-panel-border);
    text-align: left;
  }

  th {
    background: var(--hf-editor-background);
    font-weight: 600;
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
    position: sticky;
    top: 0;
    z-index: 1;
  }

  /* Striped by row index: detail and separator rows would shift an nth-child rule */
  tr.data-row.alt {
    background: rgba(255, 255, 255, 0.04);
  }

  tr.data-row:hover {
    background: var(--hf-list-hoverBackground);
  }

  tr.data-row.clickable {
    cursor: pointer;
  }

  tr.data-row.open > td {
    border-bottom-color: transparent;
  }

  .toggle-col {
    width: 1.846rem;
    padding-right: 0;
  }

  .toggle-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.538rem;
    height: 1.538rem;
    padding: 0;
    border: none;
    border-radius: 0.231rem;
    background: transparent;
    color: var(--hf-foreground);
    cursor: pointer;
  }

  .toggle-btn:hover {
    background: var(--hf-list-hoverBackground);
  }

  .toggle-btn:focus-visible {
    outline: 1px solid var(--hf-focusBorder, var(--hf-button-background));
  }

  /* A CSS chevron, so the webview needs no icon font */
  .chevron {
    width: 0.462rem;
    height: 0.462rem;
    border-right: 0.154rem solid currentColor;
    border-bottom: 0.154rem solid currentColor;
    transform: rotate(-45deg);
    transition: transform 0.1s;
  }

  .chevron.open {
    transform: rotate(45deg);
  }

  tr.detail-row > td {
    padding: 0;
    background: var(--hf-editorWidget-background, var(--hf-editor-background));
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .num {
    font-variant-numeric: tabular-nums;
    text-align: right;
  }

  .header-col {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .expected {
    white-space: nowrap;
    color: var(--hf-descriptionForeground);
  }

  tr.separator td {
    text-align: center;
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
    background: var(--hf-editor-background);
  }

  /* Same specificity as the stripe rule and placed after it, so a failed row is
     tinted whether or not it is a striped one */
  tr.data-row.failed {
    background: rgba(249, 62, 62, 0.08);
  }

  .badge {
    white-space: nowrap;
    font-size: 0.846rem;
    font-weight: 700;
    padding: 0.154rem 0.615rem;
    border-radius: 0.231rem;
  }

  .badge.pass {
    background: rgba(73, 204, 144, 0.2);
    color: #49cc90;
  }

  .badge.fail {
    background: rgba(249, 62, 62, 0.2);
    color: #f93e3e;
  }

  .error {
    color: var(--hf-errorForeground);
    font-size: 0.846rem;
    max-width: 15.385rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
