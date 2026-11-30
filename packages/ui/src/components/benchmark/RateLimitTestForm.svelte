<script lang="ts">
  import { validateRateLimitTest } from '@nouto/core';
  import type { RateLimitTestConfig } from '../../types';

  let { config, onUpdate, onStart }: {
    config: RateLimitTestConfig;
    onUpdate: (updates: Partial<RateLimitTestConfig>) => void;
    onStart: () => void;
  } = $props();

  const error = $derived(validateRateLimitTest(config));
  const requestCount = $derived(config.limit + config.extraRequests);

  // An empty or non-numeric field becomes NaN, which validation reports
  function numberFrom(e: Event): number {
    const value = (e.target as HTMLInputElement).value.trim();
    return value === '' ? NaN : Number(value);
  }

  const shown = (value: number) => (Number.isNaN(value) ? '' : value);
</script>

<div class="config-form">
  <div class="form-row">
    <label for="rl-limit">Limit</label>
    <input
      id="rl-limit"
      type="number"
      min="1"
      value={shown(config.limit)}
      oninput={(e) => onUpdate({ limit: numberFrom(e) })}
    />
    <span class="hint">Requests allowed per window</span>
  </div>

  <div class="form-row">
    <label for="rl-window">Window (s)</label>
    <input
      id="rl-window"
      type="number"
      min="1"
      value={shown(config.windowSeconds)}
      oninput={(e) => onUpdate({ windowSeconds: numberFrom(e) })}
    />
  </div>

  <div class="form-row">
    <label for="rl-extra">Extra requests</label>
    <input
      id="rl-extra"
      type="number"
      min="1"
      value={shown(config.extraRequests)}
      oninput={(e) => onUpdate({ extraRequests: numberFrom(e) })}
    />
    {#if !Number.isNaN(requestCount)}
      <span class="hint">{requestCount} requests in total</span>
    {/if}
  </div>

  <div class="form-row">
    <label for="rl-interval">Interval (ms)</label>
    <input
      id="rl-interval"
      type="number"
      min="0"
      value={shown(config.intervalMs)}
      oninput={(e) => onUpdate({ intervalMs: numberFrom(e) })}
    />
    <span class="hint">
      {config.intervalMs > 0 ? 'Between request starts' : 'Each request is sent when the previous one finishes'}
    </span>
  </div>

  <div class="form-row">
    <label for="rl-status">Limited status</label>
    <input
      id="rl-status"
      type="number"
      min="100"
      max="599"
      value={shown(config.limitedStatus)}
      oninput={(e) => onUpdate({ limitedStatus: numberFrom(e) })}
    />
  </div>

  <div class="form-row">
    <label for="rl-recovery">Check recovery</label>
    <input
      id="rl-recovery"
      class="checkbox"
      type="checkbox"
      checked={config.checkRecovery}
      onchange={(e) => onUpdate({ checkRecovery: (e.target as HTMLInputElement).checked })}
    />
    <span class="hint">Wait for the limit to reset, then send one more request</span>
  </div>

  {#if error}
    <div class="form-error" role="alert">{error}</div>
  {/if}

  <button class="start-btn" onclick={onStart} disabled={error !== null}>
    Run test
  </button>
</div>

<style>
  .config-form {
    display: flex;
    flex-direction: column;
    gap: 0.923rem;
    max-width: 46.154rem;
  }

  .form-row {
    display: flex;
    align-items: center;
    gap: 0.769rem;
  }

  .form-row label {
    min-width: 10rem;
    font-size: 1rem;
    color: var(--hf-foreground);
  }

  .form-row input {
    width: 8.462rem;
    padding: 0.308rem 0.615rem;
    background: var(--hf-input-background);
    color: var(--hf-input-foreground);
    border: 1px solid var(--hf-input-border);
    border-radius: 0.308rem;
    font-size: 1rem;
  }

  .form-row input.checkbox {
    width: auto;
    margin: 0;
  }

  .hint {
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
  }

  .form-error {
    font-size: 0.923rem;
    color: var(--hf-errorForeground);
  }

  .start-btn {
    margin-top: 0.615rem;
    background: var(--hf-button-background);
    color: var(--hf-button-foreground);
    border: none;
    padding: 0.615rem 1.538rem;
    border-radius: 0.308rem;
    cursor: pointer;
    font-size: 1rem;
    font-weight: 600;
    align-self: flex-start;
    transition: background 0.15s;
  }

  .start-btn:hover:not(:disabled) {
    background: var(--hf-button-hoverBackground);
  }

  .start-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
</style>
