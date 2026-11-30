<script lang="ts">
  import { describeRateLimitTest } from '@nouto/core';
  import type { RateLimitCheckState, RateLimitTestConfig, RateLimitTestVerdict } from '../../types';

  let { verdict, config }: {
    verdict: RateLimitTestVerdict;
    /** The settings the test ran with, shown under the summary */
    config?: RateLimitTestConfig;
  } = $props();

  // The word carries the state for screen readers and when colours are not visible
  const stateLabel: Record<RateLimitCheckState, string> = {
    pass: 'Pass',
    fail: 'Fail',
    warn: 'Warning',
    skipped: 'Skipped',
  };
</script>

<div class="verdict-section">
  <h3>Rate limit verdict</h3>
  <div class="verdict-header">
    <span class="verdict-badge" class:pass={verdict.passed} class:fail={!verdict.passed}>
      {verdict.passed ? 'PASS' : 'FAIL'}
    </span>
    <span class="verdict-summary">{verdict.summary}</span>
  </div>
  {#if config}
    <div class="verdict-settings">Tested: {describeRateLimitTest(config)}</div>
  {/if}
  {#if verdict.hint}
    <div class="verdict-hint">{verdict.hint}</div>
  {/if}

  <ul class="checks">
    {#each verdict.checks as check (check.id)}
      <li class="check {check.state}">
        <span class="check-state">{stateLabel[check.state]}</span>
        <div class="check-text">
          <div class="check-label">{check.label}</div>
          <div class="check-detail">{check.detail}</div>
        </div>
      </li>
    {/each}
  </ul>
</div>

<style>
  .verdict-section {
    margin-bottom: 2.154rem;
  }

  h3 {
    font-size: 1.154rem;
    font-weight: 600;
    margin: 0 0 0.923rem;
    padding-bottom: 0.615rem;
    border-bottom: 1px solid var(--hf-panel-border);
  }

  .verdict-header {
    display: flex;
    align-items: center;
    gap: 0.769rem;
    margin-bottom: 0.615rem;
  }

  .verdict-badge {
    font-size: 0.923rem;
    font-weight: 700;
    padding: 0.231rem 0.769rem;
    border-radius: 0.231rem;
  }

  .verdict-badge.pass {
    background: rgba(73, 204, 144, 0.2);
    color: #49cc90;
  }

  .verdict-badge.fail {
    background: rgba(249, 62, 62, 0.2);
    color: #f93e3e;
  }

  .verdict-summary {
    font-size: 1rem;
    font-variant-numeric: tabular-nums;
  }

  .verdict-settings {
    font-size: 0.923rem;
    color: var(--hf-descriptionForeground);
    margin-bottom: 0.923rem;
  }

  .verdict-hint {
    font-size: 0.923rem;
    line-height: 1.5;
    padding: 0.615rem 0.769rem;
    margin-bottom: 0.923rem;
    border-left: 0.231rem solid #fca130;
    background: rgba(252, 161, 48, 0.1);
    border-radius: 0 0.231rem 0.231rem 0;
  }

  .checks {
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--hf-panel-border);
    border-radius: 0.308rem;
  }

  .check {
    display: flex;
    align-items: baseline;
    gap: 0.769rem;
    padding: 0.615rem 0.769rem;
    border-bottom: 1px solid var(--hf-panel-border);
  }

  .check:last-child {
    border-bottom: none;
  }

  .check-state {
    flex: none;
    width: 5.385rem;
    font-size: 0.846rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }

  .check.pass .check-state { color: #49cc90; }
  .check.fail .check-state { color: #f93e3e; }
  .check.warn .check-state { color: #fca130; }
  .check.skipped .check-state { color: var(--hf-descriptionForeground); }

  .check-label {
    font-size: 1rem;
  }

  .check-detail {
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
    margin-top: 0.154rem;
  }

  .check.skipped .check-label {
    color: var(--hf-descriptionForeground);
  }
</style>
