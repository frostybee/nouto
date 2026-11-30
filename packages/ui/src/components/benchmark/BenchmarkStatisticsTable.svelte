<script lang="ts">
  import type { BenchmarkStatistics } from '../../types';

  let { statistics, outcomes }: {
    statistics: BenchmarkStatistics;
    /**
     * Shown in place of the Success and Failed cards. A rate limit test counts
     * accepted and limited responses; "failed" would be the wrong word for a correct 429.
     */
    outcomes?: { accepted: number; limited: number };
  } = $props();

  function fmt(ms: number): string {
    if (ms < 1) return '<1ms';
    return `${Math.round(ms)}ms`;
  }

  // Results from a backend without the breakdown still render
  const breakdown = $derived(statistics.statusBreakdown ?? []);
</script>

<div class="stats-section">
  <h3>Statistics</h3>
  <div class="stats-grid">
    <div class="stat-card">
      <div class="stat-label">Total</div>
      <div class="stat-value">{statistics.totalIterations}</div>
    </div>
    {#if outcomes}
      <div class="stat-card accepted">
        <div class="stat-label">Accepted</div>
        <div class="stat-value">{outcomes.accepted}</div>
      </div>
      <div class="stat-card limited">
        <div class="stat-label">Limited</div>
        <div class="stat-value">{outcomes.limited}</div>
      </div>
    {:else}
      <div class="stat-card success">
        <div class="stat-label">Success</div>
        <div class="stat-value">{statistics.successCount}</div>
      </div>
      <div class="stat-card fail">
        <div class="stat-label">Failed</div>
        <div class="stat-value">{statistics.failCount}</div>
      </div>
    {/if}
    <div class="stat-card">
      <div class="stat-label">Req/s</div>
      <div class="stat-value">{statistics.requestsPerSecond.toFixed(2)}</div>
    </div>
  </div>

  {#if breakdown.length > 0}
    <div class="status-codes">
      <span class="status-codes-label">Status codes</span>
      {#each breakdown as stat}
        <span
          class="status-chip"
          class:pass={stat.success}
          class:fail={!stat.success}
          title="{stat.count} {stat.count === 1 ? 'response' : 'responses'}, mean {fmt(stat.mean)}, counted as {stat.success ? 'success' : 'failure'}"
        >
          <span class="status-code">{stat.status === 0 ? 'Error' : stat.status}</span>
          <span>× {stat.count}</span>
          <span class="status-mean">{fmt(stat.mean)}</span>
        </span>
      {/each}
    </div>
  {/if}

  <table class="stats-table">
    <thead>
      <tr>
        <th>Min</th>
        <th>Max</th>
        <th>Mean</th>
        <th>Median</th>
        <th>P75</th>
        <th>P90</th>
        <th>P95</th>
        <th>P99</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>{fmt(statistics.min)}</td>
        <td>{fmt(statistics.max)}</td>
        <td>{fmt(statistics.mean)}</td>
        <td>{fmt(statistics.median)}</td>
        <td>{fmt(statistics.p75)}</td>
        <td>{fmt(statistics.p90)}</td>
        <td>{fmt(statistics.p95)}</td>
        <td>{fmt(statistics.p99)}</td>
      </tr>
    </tbody>
  </table>
</div>

<style>
  .stats-section {
    margin-bottom: 2.154rem;
  }

  h3 {
    font-size: 1.154rem;
    font-weight: 600;
    margin: 0 0 0.923rem;
    padding-bottom: 0.615rem;
    border-bottom: 1px solid var(--hf-panel-border);
  }

  .stats-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 0.769rem;
    margin-bottom: 0.769rem;
  }

  .stat-card {
    background: var(--hf-editor-background);
    border: 1px solid var(--hf-panel-border);
    border-radius: 0.308rem;
    padding: 1.077rem 0.769rem;
    text-align: center;
  }

  .stat-card.success {
    border-top: 0.231rem solid #49cc90;
  }

  .stat-card.fail {
    border-top: 0.231rem solid #f93e3e;
  }

  /* Neither outcome is good or bad on its own, so these cards avoid green and red */
  .stat-card.accepted {
    border-top: 0.231rem solid #61affe;
  }

  .stat-card.limited {
    border-top: 0.231rem solid #fca130;
  }

  .stat-label {
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
    margin-bottom: 0.462rem;
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }

  .stat-value {
    font-size: 1.385rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .stat-card.success .stat-value { color: #49cc90; }
  .stat-card.fail .stat-value { color: #f93e3e; }

  .status-codes {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.615rem;
    margin-bottom: 0.769rem;
  }

  .status-codes-label {
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }

  .status-chip {
    display: inline-flex;
    align-items: baseline;
    gap: 0.462rem;
    padding: 0.231rem 0.769rem;
    border-radius: 0.231rem;
    font-size: 0.923rem;
    font-variant-numeric: tabular-nums;
  }

  .status-chip.pass {
    background: rgba(73, 204, 144, 0.2);
    color: #49cc90;
  }

  .status-chip.fail {
    background: rgba(249, 62, 62, 0.2);
    color: #f93e3e;
  }

  .status-code {
    font-weight: 700;
  }

  .status-mean {
    color: var(--hf-descriptionForeground);
    font-size: 0.846rem;
  }

  .stats-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.923rem;
  }

  .stats-table th,
  .stats-table td {
    padding: 0.615rem 0.769rem;
    border: 1px solid var(--hf-panel-border);
    text-align: center;
  }

  .stats-table th {
    background: var(--hf-editor-background);
    font-weight: 600;
    font-size: 0.923rem;
    color: var(--hf-descriptionForeground);
  }

  .stats-table td {
    font-variant-numeric: tabular-nums;
  }

  .stats-table tbody tr:hover {
    background: var(--hf-list-hoverBackground);
  }
</style>
