<script lang="ts">
  import { splitSetCookieHeader, DETAILS_BODY_PREVIEW_CHARS } from '@nouto/core';
  import type { BenchmarkIteration } from '../../types';
  import CopyButton from '../shared/CopyButton.svelte';

  /**
   * The headers and body preview of one response, shown when a row of the
   * iteration table is expanded. Header values and the body are untrusted
   * content from a server: they are rendered as text and never as HTML.
   */
  let { iteration, highlight = [] }: {
    iteration: BenchmarkIteration;
    /** Header names to emphasise, such as the rate limit headers, in any letter case */
    highlight?: string[];
  } = $props();

  const details = $derived(iteration.details);
  const highlighted = $derived(new Set(highlight.map((name) => name.toLowerCase())));

  // Sorted by name, so VS Code and the desktop app list them in the same order.
  // Several cookies arrive joined in one set-cookie value; show one per line.
  const headerRows = $derived(
    Object.entries(details?.headers ?? {})
      .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
      .map(([name, value]) => ({
        name,
        values: name.toLowerCase() === 'set-cookie' ? splitSetCookieHeader(value) : [value],
        highlight: highlighted.has(name.toLowerCase()),
      })),
  );

  const headersText = $derived(
    headerRows.flatMap((row) => row.values.map((value) => `${row.name}: ${value}`)).join('\n'),
  );

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const kindLabel = $derived(details?.bodyKind === 'json' ? 'JSON' : 'Text');
  const previewLimit = DETAILS_BODY_PREVIEW_CHARS.toLocaleString('en-US');
</script>

{#if details}
  <div class="response-details">
    <div class="status-line">{iteration.status} {iteration.statusText}</div>

    <div class="section-header">
      <span class="section-title">Response headers</span>
      {#if headerRows.length > 0}
        <CopyButton text={headersText} label="Copy headers" size="sm" />
      {/if}
    </div>
    {#if headerRows.length === 0}
      <div class="note">No headers</div>
    {:else}
      <dl class="headers">
        {#each headerRows as row (row.name)}
          <dt class:highlight={row.highlight}>{row.name}</dt>
          <dd class:highlight={row.highlight}>
            {#each row.values as value}
              <div>{value}</div>
            {/each}
          </dd>
        {/each}
      </dl>
    {/if}
    {#if details.headersTruncated}
      <div class="note">Some headers were cut to keep the results small</div>
    {/if}

    <div class="section-header">
      <span class="section-title">
        Body
        {#if details.body !== undefined}
          <span class="section-meta">· {kindLabel} · {formatBytes(iteration.size)}</span>
        {/if}
      </span>
      {#if details.body !== undefined}
        <CopyButton text={details.body} label="Copy body" size="sm" />
      {/if}
    </div>
    {#if details.bodyKind === 'empty'}
      <div class="note">No body</div>
    {:else if details.bodyKind === 'binary'}
      <div class="note">
        Binary response{details.contentType ? ` (${details.contentType})` : ''}, {formatBytes(iteration.size)}, not shown
      </div>
    {:else}
      <pre class="body">{details.body}</pre>
      {#if details.bodyTruncated}
        <div class="note">Showing the first {previewLimit} characters of {formatBytes(iteration.size)}</div>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .response-details {
    padding: 0.615rem 0.769rem 0.923rem;
    text-align: left;
    white-space: normal;
  }

  .status-line {
    font-size: 1rem;
    font-weight: 600;
    margin-bottom: 0.615rem;
  }

  .section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.769rem;
    margin: 0.769rem 0 0.462rem;
    padding-bottom: 0.308rem;
    border-bottom: 1px solid var(--hf-panel-border);
  }

  .section-title {
    font-size: 0.846rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.3px;
    color: var(--hf-descriptionForeground);
  }

  .section-meta {
    font-weight: 400;
    text-transform: none;
    letter-spacing: 0;
  }

  .headers {
    display: grid;
    grid-template-columns: max-content 1fr;
    column-gap: 1.231rem;
    row-gap: 0.154rem;
    margin: 0;
    font-family: var(--hf-editor-font-family, monospace);
    font-size: 0.923rem;
  }

  .headers dt {
    color: var(--hf-descriptionForeground);
  }

  .headers dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .headers dt.highlight,
  .headers dd.highlight {
    font-weight: 700;
    color: var(--hf-foreground);
  }

  .body {
    margin: 0;
    padding: 0.615rem 0.769rem;
    max-height: 23.077rem;
    overflow: auto;
    background: var(--hf-editor-background);
    border: 1px solid var(--hf-panel-border);
    border-radius: 0.308rem;
    font-family: var(--hf-editor-font-family, monospace);
    font-size: 0.923rem;
    line-height: 1.45;
    /* A minified one-line body wraps; indentation of formatted JSON is kept */
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .note {
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
    margin-top: 0.308rem;
  }
</style>
