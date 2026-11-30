<script lang="ts">
  import { parseExpectedStatus, isStatusSpecError } from '@nouto/core';
  import type { BenchmarkConfig } from '../../types';
  import InfoPopover from '../shared/InfoPopover.svelte';

  let { config, onUpdate, onStart }: {
    config: BenchmarkConfig;
    onUpdate: (updates: Partial<BenchmarkConfig>) => void;
    onStart: () => void;
  } = $props();

  const statusError = $derived.by(() => {
    const parsed = parseExpectedStatus(config.expectedStatus);
    return isStatusSpecError(parsed) ? parsed.error : null;
  });

  // Shown when the info button next to a field is clicked
  const info = {
    iterations: 'How many times the request is sent in this run. Each request adds a row to the results.',
    concurrency:
      'How many requests are in flight at once. With 1, they are sent one after another, which measures response time without contention. A higher value sends them in batches of that size, like several clients calling at the same time.',
    delay:
      'A pause after each response before the next request is sent. When Concurrency is above 1, the pause is between batches. Use it to space out requests or to stay under a rate limit.',
    captureHeaders:
      'Response headers to show for each request, as extra columns in the results and in the CSV export. Enter the names separated by commas. Names match in any letter case. A header the response does not have shows as "-".',
    expectedStatus:
      'Which response statuses count as success. Enter codes such as 429 or classes such as 2xx, separated by commas. When this has a value, only the listed statuses succeed. Leave it empty to count any status below 400 as success. A request that gets no response always fails.',
  };

  function parseHeaderNames(text: string): string[] {
    return text
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
  }
</script>

<div class="config-form">
  <div class="form-row">
    <div class="field-label">
      <label for="iterations">Iterations</label>
      <InfoPopover label="Iterations" text={info.iterations} />
    </div>
    <input
      id="iterations"
      type="number"
      min="1"
      max="10000"
      value={config.iterations}
      onchange={(e) => onUpdate({ iterations: parseInt((e.target as HTMLInputElement).value) || 10 })}
    />
  </div>

  <div class="form-row">
    <div class="field-label">
      <label for="concurrency">Concurrency</label>
      <InfoPopover label="Concurrency" text={info.concurrency} />
    </div>
    <input
      id="concurrency"
      type="number"
      min="1"
      max="100"
      value={config.concurrency}
      onchange={(e) => onUpdate({ concurrency: parseInt((e.target as HTMLInputElement).value) || 1 })}
    />
    <span class="hint">{config.concurrency <= 1 ? 'Sequential' : `${config.concurrency} concurrent`}</span>
  </div>

  <div class="form-row">
    <div class="field-label">
      <label for="delay">Delay between (ms)</label>
      <InfoPopover label="Delay between (ms)" text={info.delay} />
    </div>
    <input
      id="delay"
      type="number"
      min="0"
      max="60000"
      value={config.delayBetweenMs}
      onchange={(e) => onUpdate({ delayBetweenMs: parseInt((e.target as HTMLInputElement).value) || 0 })}
    />
    {#if config.concurrency > 1}
      <span class="hint">Between batches</span>
    {/if}
  </div>

  <div class="form-row">
    <div class="field-label">
      <label for="capture-headers">Capture headers</label>
      <InfoPopover label="Capture headers" text={info.captureHeaders} />
    </div>
    <input
      id="capture-headers"
      class="wide"
      type="text"
      placeholder="Cache-Control, X-Request-Id"
      value={(config.captureHeaders ?? []).join(', ')}
      onchange={(e) => onUpdate({ captureHeaders: parseHeaderNames((e.target as HTMLInputElement).value) })}
    />
  </div>

  <div class="form-row">
    <div class="field-label">
      <label for="expected-status">Expected status</label>
      <InfoPopover label="Expected status" text={info.expectedStatus} />
    </div>
    <input
      id="expected-status"
      class="wide"
      class:invalid={statusError !== null}
      type="text"
      placeholder="2xx, 429"
      aria-invalid={statusError !== null}
      aria-describedby="expected-status-hint"
      value={config.expectedStatus ?? ''}
      oninput={(e) => onUpdate({ expectedStatus: (e.target as HTMLInputElement).value })}
    />
  </div>
  <div id="expected-status-hint" class="field-hint" class:error={statusError !== null}>
    {statusError ?? 'Empty: status below 400 counts as success'}
  </div>

  <button class="start-btn" onclick={onStart} disabled={statusError !== null}>
    Run Benchmark
  </button>
</div>

<style>
  .config-form {
    display: flex;
    flex-direction: column;
    gap: 0.923rem;
    max-width: 32.308rem;
  }

  .form-row {
    display: flex;
    align-items: center;
    gap: 0.769rem;
  }

  /* The label and its info button share the first column */
  .field-label {
    display: flex;
    align-items: center;
    gap: 0.462rem;
    flex: none;
    width: 11.538rem;
  }

  .form-row label {
    font-size: 1rem;
    color: var(--hf-foreground);
  }

  .form-row input {
    flex: 1;
    max-width: 11.538rem;
    padding: 0.308rem 0.615rem;
    background: var(--hf-input-background);
    color: var(--hf-input-foreground);
    border: 1px solid var(--hf-input-border);
    border-radius: 0.308rem;
    font-size: 1rem;
  }

  .form-row input.wide {
    max-width: none;
  }

  .form-row input.invalid {
    border-color: var(--hf-errorForeground);
  }

  .hint,
  .field-hint {
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
  }

  .field-hint {
    margin: -0.615rem 0 0 12.307rem;
  }

  .field-hint.error {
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
