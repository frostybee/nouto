<script lang="ts">
  import { validateRateLimitTest, rateLimitKeepsDetails, DETAILS_MAX_REQUESTS } from '@nouto/core';
  import type { RateLimitTestConfig } from '../../types';
  import InfoPopover from '../shared/InfoPopover.svelte';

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

  function parseHeaderNames(text: string): string[] {
    return text
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
  }

  // Shown when the info button next to a field is clicked
  const info = {
    limit:
      'The number of requests your API is meant to allow in one window. The test passes only when exactly this many requests are accepted before the first limited response.',
    window:
      'How long one rate limit window lasts, in seconds. For a limit of "N requests per minute", enter 60. All the requests of the test must be sent within one window. With Check recovery on, this is also how long the test waits when the API sends no Retry-After header.',
    extraRequests:
      'Requests sent after the limit is reached. The API should reject every one of them. The test sends Limit plus Extra requests in total, and 2 is enough to confirm the API keeps rejecting.',
    interval:
      'The time from the start of one request to the start of the next. With 0, each request waits for the previous response, which keeps the requests in a predictable order. Set a value when responses are slow, so that all the requests still fit inside one window.',
    limitedStatus:
      'The status your API returns when it rejects a request for going over the limit. For most APIs this is 429 Too Many Requests.',
    checkRecovery:
      'After the last request, the test waits for the limit to reset and sends one more request, which the API should accept. The wait comes from the Retry-After header, or is one full window when the API does not send that header.',
    extraHeaders:
      'Other response headers to show for each request, separated by commas. The test already shows X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After, RateLimit and RateLimit-Policy when the API sends them. Add a name here when your API uses a different one, such as X-Rate-Limit-Remaining. A remaining-requests header spelled that way is also used for the "counts down to 0" check.',
  };
</script>

<div class="config-form">
  <div class="form-row">
    <div class="field-label">
      <label for="rl-limit">Limit</label>
      <InfoPopover label="Limit" text={info.limit} />
    </div>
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
    <div class="field-label">
      <label for="rl-window">Window (s)</label>
      <InfoPopover label="Window (s)" text={info.window} />
    </div>
    <input
      id="rl-window"
      type="number"
      min="1"
      value={shown(config.windowSeconds)}
      oninput={(e) => onUpdate({ windowSeconds: numberFrom(e) })}
    />
  </div>

  <div class="form-row">
    <div class="field-label">
      <label for="rl-extra">Extra requests</label>
      <InfoPopover label="Extra requests" text={info.extraRequests} />
    </div>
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
    <div class="field-label">
      <label for="rl-interval">Interval (ms)</label>
      <InfoPopover label="Interval (ms)" text={info.interval} />
    </div>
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
    <div class="field-label">
      <label for="rl-status">Limited status</label>
      <InfoPopover label="Limited status" text={info.limitedStatus} />
    </div>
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
    <div class="field-label">
      <label for="rl-recovery">Check recovery</label>
      <InfoPopover label="Check recovery" text={info.checkRecovery} />
    </div>
    <input
      id="rl-recovery"
      class="checkbox"
      type="checkbox"
      checked={config.checkRecovery}
      onchange={(e) => onUpdate({ checkRecovery: (e.target as HTMLInputElement).checked })}
    />
    <span class="hint">Wait for the limit to reset, then send one more request</span>
  </div>

  <div class="form-row">
    <div class="field-label">
      <label for="rl-extra-headers">Extra headers</label>
      <InfoPopover label="Extra headers" text={info.extraHeaders} />
    </div>
    <input
      id="rl-extra-headers"
      class="wide"
      type="text"
      placeholder="X-Rate-Limit-Remaining"
      value={(config.extraHeaders ?? []).join(', ')}
      onchange={(e) => onUpdate({ extraHeaders: parseHeaderNames((e.target as HTMLInputElement).value) })}
    />
    <span class="hint">Optional</span>
  </div>

  {#if !error && !rateLimitKeepsDetails(config)}
    <div class="form-note">
      Response details (the headers and body of each response) are kept only for tests of up to {DETAILS_MAX_REQUESTS} requests.
    </div>
  {/if}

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
    width: 8.462rem;
    padding: 0.308rem 0.615rem;
    background: var(--hf-input-background);
    color: var(--hf-input-foreground);
    border: 1px solid var(--hf-input-border);
    border-radius: 0.308rem;
    font-size: 1rem;
  }

  .form-row input.wide {
    width: 20rem;
  }

  .form-row input.checkbox {
    width: auto;
    margin: 0;
  }

  .hint {
    font-size: 0.846rem;
    color: var(--hf-descriptionForeground);
  }

  .form-note {
    font-size: 0.923rem;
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
