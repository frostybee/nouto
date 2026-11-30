<script lang="ts">
  import { elapsedMs } from '@nouto/core';
  import type { BenchmarkIteration } from '../../types';

  let { iterations, captureHeaders = [], hideEmptyHeaders = false, separator, expected }: {
    iterations: BenchmarkIteration[];
    captureHeaders?: string[];
    /** Leave out a captured header's column when no iteration has a value for it */
    hideEmptyHeaders?: boolean;
    /** A full-width row shown before the iteration with this number */
    separator?: { beforeIteration: number; label: string };
    /** What a rate limit test expected of each iteration, by position; adds an Expected column */
    expected?: string[];
  } = $props();

  const headerColumns = $derived(
    hideEmptyHeaders
      ? captureHeaders.filter((name) => iterations.some((iter) => iter.headers?.[name] !== undefined))
      : captureHeaders,
  );
  const columnCount = $derived(7 + headerColumns.length + (expected ? 1 : 0));

  // Send time of each request, as an offset from the first one
  const elapsed = $derived(elapsedMs(iterations));
</script>

<div class="iteration-section">
  <h3>Iterations ({iterations.length})</h3>
  <div class="table-container">
    <table>
      <thead>
        <tr>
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
        {#each iterations as iter, i}
          {#if separator && iter.iteration === separator.beforeIteration}
            <tr class="separator">
              <td colspan={columnCount}>{separator.label}</td>
            </tr>
          {/if}
          <tr class:failed={!iter.success}>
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
                {iter.success ? 'OK' : 'FAIL'}
              </span>
            </td>
            <td class="error">{iter.error || ''}</td>
          </tr>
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
    font-size: 1.154rem;
    font-weight: 600;
    margin: 0 0 0.923rem;
    padding-bottom: 0.615rem;
    border-bottom: 1px solid var(--hf-panel-border);
  }

  .table-container {
    max-height: 38.462rem;
    overflow: auto;
    border: 1px solid var(--hf-panel-border);
    border-radius: 0.308rem;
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

  tbody tr:nth-child(even) {
    background: rgba(255, 255, 255, 0.04);
  }

  tbody tr:hover {
    background: var(--hf-list-hoverBackground);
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

  tr.failed {
    background: rgba(249, 62, 62, 0.08);
  }

  .badge {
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
