<script lang="ts">
  import { rateLimitCaptureHeaders, rateLimitExpectations, countRateLimitOutcomes } from '@nouto/core';
  import {
    benchmarkState,
    setRunning,
    updateConfig,
    resetBenchmark,
    setMode,
    updateRateLimitConfig,
    startRateLimitTest,
    startRecovery,
    cancelRateLimitWait,
    requestCancel,
    rateLimitExportData,
  } from '../../stores/benchmark.svelte';
  import BenchmarkConfigForm from './BenchmarkConfigForm.svelte';
  import RateLimitTestForm from './RateLimitTestForm.svelte';
  import RateLimitVerdict from './RateLimitVerdict.svelte';
  import BenchmarkStatisticsTable from './BenchmarkStatisticsTable.svelte';
  import BenchmarkDistributionChart from './BenchmarkDistributionChart.svelte';
  import BenchmarkIterationTable from './BenchmarkIterationTable.svelte';
  import EnvironmentSelector from '../shared/EnvironmentSelector.svelte';
  import { postMessage as defaultPostMessage } from '../../lib/vscode';

  let { postMessage = defaultPostMessage }: { postMessage?: (message: any) => void } = $props();

  const bench = $derived(benchmarkState);

  // Open rows of the iteration table. Held here because the live table and the
  // results table are separate instances, and a row should stay open across the switch.
  let expandedRows = $state(new Set<number>());

  function handleStart() {
    expandedRows = new Set();
    setRunning();
    postMessage({
      type: 'startBenchmark',
      data: { config: $state.snapshot(bench.config) },
    });
  }

  // A rate limit test is one or two benchmark runs: the burst, then one request after a wait
  function handleStartRateLimit() {
    expandedRows = new Set();
    const config = startRateLimitTest();
    postMessage({ type: 'startBenchmark', data: { config } });
  }

  function handleCancel() {
    if (bench.rateLimitPhase === 'waiting') {
      // Nothing is running on the backend during the wait
      cancelRateLimitWait();
      return;
    }
    if (bench.cancelRequested) return;
    requestCancel();
    postMessage({ type: 'cancelBenchmark' });
  }

  // Rows shown while a run is in progress. The results view lists every iteration.
  const LIVE_TABLE_ROWS = 200;

  function handleExport(format: string) {
    const rateLimitTest = rateLimitExportData();
    postMessage({
      type: 'exportBenchmarkResults',
      data: rateLimitTest ? { format, rateLimitTest: $state.snapshot(rateLimitTest) } : { format },
    });
  }

  const isRateLimit = $derived(bench.mode === 'rateLimit');

  // Count down the wait, then send the recovery request
  let now = $state(Date.now());
  $effect(() => {
    if (bench.rateLimitPhase !== 'waiting') return;
    now = Date.now();
    const timer = setInterval(() => {
      now = Date.now();
      if (bench.waitUntil !== null && now >= bench.waitUntil) {
        clearInterval(timer);
        const config = startRecovery();
        postMessage({ type: 'startBenchmark', data: { config } });
      }
    }, 250);
    return () => clearInterval(timer);
  });

  const waitSecondsLeft = $derived(
    bench.waitUntil === null ? 0 : Math.max(0, Math.ceil((bench.waitUntil - now) / 1000)),
  );
  const waitPercent = $derived.by(() => {
    if (bench.waitUntil === null || bench.waitStartedAt === null) return 0;
    const total = bench.waitUntil - bench.waitStartedAt;
    return total > 0 ? Math.min(100, Math.round(((now - bench.waitStartedAt) / total) * 100)) : 100;
  });

  const recoverySeparator = $derived(
    isRateLimit && bench.waitedMs !== null && bench.iterations.length > bench.burstCount
      ? {
          beforeIteration: bench.burstCount + 1,
          label: `Waited ${Math.round(bench.waitedMs / 1000)}s for the limit to reset`,
        }
      : undefined,
  );
  // Results of a finished rate limit test: what each request was expected to do, and the totals
  const showExpectations = $derived(isRateLimit && bench.rateLimitPhase === 'done' && bench.verdict !== null);
  const expectedLabels = $derived(
    showExpectations
      ? rateLimitExpectations(bench.rateLimitConfig, bench.iterations, bench.burstCount).map((e) =>
          e.expected === 'accepted' ? 'Accepted' : String(bench.rateLimitConfig.limitedStatus),
        )
      : undefined,
  );
  const outcomes = $derived(
    showExpectations
      ? countRateLimitOutcomes(bench.rateLimitConfig, bench.iterations.slice(0, bench.burstCount))
      : undefined,
  );
  const tableHeaders = $derived(isRateLimit ? rateLimitCaptureHeaders(bench.rateLimitConfig) : (bench.config.captureHeaders ?? []));

  function handleReset() {
    resetBenchmark();
  }

  const progressPercent = $derived(
    bench.progress.total > 0 ? Math.round((bench.progress.current / bench.progress.total) * 100) : 0
  );
</script>

<div class="benchmark-panel">
  <div class="panel-toolbar">
    <div class="toolbar-left"></div>
    <div class="toolbar-right">
      <span class="toolbar-label">Environment</span>
      <EnvironmentSelector />
    </div>
  </div>
  <div class="panel-content">
    <div class="header">
      <h2>Performance Benchmark</h2>
      {#if bench.requestName}
        <div class="request-info">
          <span class="method method-{bench.requestMethod.toLowerCase()}">{bench.requestMethod}</span>
          <span class="url">{bench.requestUrl}</span>
        </div>
      {/if}
    </div>

    {#if bench.status === 'idle'}
      <div class="mode-switch" role="tablist" aria-label="Mode">
        <button
          class="mode-btn"
          class:active={!isRateLimit}
          role="tab"
          aria-selected={!isRateLimit}
          onclick={() => setMode('benchmark')}
        >Benchmark</button>
        <button
          class="mode-btn"
          class:active={isRateLimit}
          role="tab"
          aria-selected={isRateLimit}
          onclick={() => setMode('rateLimit')}
        >Rate limit test</button>
      </div>
      {#if isRateLimit}
        <RateLimitTestForm
          config={bench.rateLimitConfig}
          onUpdate={(updates) => updateRateLimitConfig(updates)}
          onStart={handleStartRateLimit}
        />
      {:else}
        <BenchmarkConfigForm
          config={bench.config}
          onUpdate={(updates) => updateConfig(updates)}
          onStart={handleStart}
        />
      {/if}
    {:else if bench.status === 'running'}
      <div class="progress-section">
        <div class="progress-header">
          {#if bench.rateLimitPhase === 'waiting'}
            <span>
              Waiting {waitSecondsLeft}s for the limit to reset
              ({bench.waitSource === 'retry-after' ? 'from Retry-After' : 'one full window'})
            </span>
          {:else if bench.rateLimitPhase === 'recovery'}
            <span>Sending the recovery request...</span>
          {:else}
            <span>Running... {bench.progress.current} / {bench.progress.total} ({progressPercent}%)</span>
          {/if}
          <button class="cancel-btn" onclick={handleCancel} disabled={bench.cancelRequested}>
            {bench.cancelRequested ? 'Cancelling...' : 'Cancel'}
          </button>
        </div>
        <div class="progress-bar">
          <div
            class="progress-fill"
            style="width: {bench.rateLimitPhase === 'waiting' ? waitPercent : progressPercent}%"
          ></div>
        </div>
      </div>
      {#if bench.iterations.length > 0}
        <BenchmarkIterationTable
          iterations={bench.iterations}
          captureHeaders={tableHeaders}
          hideEmptyHeaders={isRateLimit}
          highlightHeaders={isRateLimit ? tableHeaders : []}
          maxRows={LIVE_TABLE_ROWS}
          bind:expandedRows
        />
      {/if}
    {:else if bench.status === 'completed' || bench.status === 'cancelled'}
      <div class="results-actions">
        <button class="action-btn" onclick={handleReset}>{isRateLimit ? 'New Test' : 'New Benchmark'}</button>
        <button class="action-btn" onclick={() => handleExport('json')}>Export JSON</button>
        <button class="action-btn" onclick={() => handleExport('csv')}>Export CSV</button>
        {#if bench.status === 'cancelled'}
          <span class="cancelled-badge">Cancelled</span>
        {/if}
      </div>
      {#if isRateLimit && bench.verdict}
        <RateLimitVerdict verdict={bench.verdict} config={bench.rateLimitConfig} />
      {/if}
      {#if bench.statistics}
        <BenchmarkStatisticsTable statistics={bench.statistics} {outcomes} />
      {/if}
      {#if bench.distribution.length > 0 && !isRateLimit}
        <BenchmarkDistributionChart distribution={bench.distribution} />
      {/if}
      <BenchmarkIterationTable
        iterations={bench.iterations}
        captureHeaders={tableHeaders}
        hideEmptyHeaders={isRateLimit}
        separator={recoverySeparator}
        expected={expectedLabels}
        highlightHeaders={isRateLimit ? tableHeaders : []}
        bind:expandedRows
      />
    {/if}
  </div>
</div>

<style>
  /* The page itself doesn't scroll (html and body are overflow: hidden, and so is
     the desktop content area), so the panel is the scroll container. */
  .benchmark-panel {
    padding: 0;
    color: var(--hf-foreground);
    font-family: var(--hf-font-family);
    height: 100%;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    box-sizing: border-box;
  }

  /* Keep the content at a readable width while the scrollbar stays at the window edge */
  .panel-toolbar,
  .panel-content {
    max-width: 900px;
  }

  .panel-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.308rem 1.231rem;
    background: var(--hf-editor-background);
    border-bottom: 1px solid var(--hf-panel-border);
    min-height: 2.462rem;
    gap: 0.615rem;
  }

  .toolbar-left,
  .toolbar-right {
    display: flex;
    align-items: center;
    gap: 0.308rem;
  }

  .toolbar-label {
    font-size: 0.769rem;
    color: var(--hf-descriptionForeground);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    white-space: nowrap;
    user-select: none;
  }

  .panel-content {
    padding: 1.231rem;
  }

  .header h2 {
    margin: 0 0 0.615rem;
    font-size: 1.231rem;
    font-weight: 600;
  }

  .request-info {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    margin-bottom: 1.231rem;
    font-size: 1rem;
  }

  .method {
    font-weight: 700;
    padding: 0.154rem 0.462rem;
    border-radius: 0.231rem;
    font-size: 0.846rem;
    background: var(--hf-badge-background);
    color: var(--hf-badge-foreground);
  }

  .method-get { color: #61affe; }
  .method-post { color: #49cc90; }
  .method-put { color: #fca130; }
  .method-delete { color: #f93e3e; }
  .method-patch { color: #50e3c2; }

  .url {
    color: var(--hf-descriptionForeground);
    word-break: break-all;
  }

  .mode-switch {
    display: inline-flex;
    margin-bottom: 1.231rem;
    border: 1px solid var(--hf-panel-border);
    border-radius: 0.308rem;
    overflow: hidden;
  }

  .mode-btn {
    background: transparent;
    color: var(--hf-foreground);
    border: none;
    padding: 0.462rem 1.077rem;
    cursor: pointer;
    font-size: 0.923rem;
  }

  .mode-btn:hover:not(.active) {
    background: var(--hf-list-hoverBackground);
  }

  .mode-btn.active {
    background: var(--hf-button-background);
    color: var(--hf-button-foreground);
    font-weight: 600;
  }

  .progress-section {
    margin-bottom: 1.231rem;
  }

  .progress-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 0.615rem;
    font-size: 1rem;
  }

  .progress-bar {
    height: 0.462rem;
    background: var(--hf-progressBar-background);
    border-radius: 0.154rem;
    overflow: hidden;
  }

  .progress-fill {
    height: 100%;
    background: var(--hf-focusBorder, var(--hf-button-background));
    transition: width 0.2s;
  }

  .cancel-btn {
    background: var(--hf-button-secondaryBackground);
    color: var(--hf-button-secondaryForeground);
    border: none;
    padding: 0.308rem 0.923rem;
    border-radius: 0.154rem;
    cursor: pointer;
    font-size: 0.923rem;
  }

  .cancel-btn:hover:not(:disabled) {
    background: var(--hf-button-secondaryHoverBackground);
  }

  .cancel-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .results-actions {
    display: flex;
    gap: 0.615rem;
    align-items: center;
    margin-bottom: 1.231rem;
  }

  .action-btn {
    background: var(--hf-button-background);
    color: var(--hf-button-foreground);
    border: none;
    padding: 0.538rem 1.231rem;
    border-radius: 0.308rem;
    cursor: pointer;
    font-size: 0.923rem;
    transition: background 0.15s;
  }

  .action-btn:hover {
    background: var(--hf-button-hoverBackground);
  }

  .cancelled-badge {
    font-size: 0.923rem;
    color: var(--hf-errorForeground);
    font-weight: 600;
  }
</style>
