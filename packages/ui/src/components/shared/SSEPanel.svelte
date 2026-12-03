<script lang="ts">
  import { sseStatus, sseEvents, sseError, sseEventCount, clearSSEEvents } from '../../stores/sse.svelte';
  import { postMessage } from '../../lib/vscode';
  import { request } from '../../stores/request.svelte';
  import { substituteVariables } from '../../stores/environment.svelte';
  import { resolveStreamUrl } from '../../lib/http-helpers';
  import SSEEventRow from './SSEEventRow.svelte';
  import Tooltip from './Tooltip.svelte';

  let autoReconnect = $state(true);
  let filterType = $state('');
  let eventLogEl = $state<HTMLDivElement>(undefined!);
  let userScrolledUp = $state(false);

  const status = $derived(sseStatus());
  const events = $derived(sseEvents());
  const error = $derived(sseError());
  const count = $derived(sseEventCount());
  const isConnected = $derived(status === 'connected');
  const isConnecting = $derived(status === 'connecting');

  const filteredEvents = $derived(
    filterType ? events.filter(e => e.eventType === filterType) : events
  );

  const eventTypes = $derived([...new Set(events.map(e => e.eventType))]);

  function handleConnect() {
    const rawHeaders = Array.isArray(request.headers) ? request.headers : [];
    const resolvedHeaders = rawHeaders.map(h => ({
      ...h,
      key: substituteVariables(h.key),
      value: substituteVariables(h.value),
    }));
    postMessage({
      type: 'sseConnect',
      data: {
        url: resolveStreamUrl(request.url),
        headers: resolvedHeaders,
        autoReconnect,
        withCredentials: false,
      },
    });
  }

  function handleDisconnect() {
    postMessage({ type: 'sseDisconnect' });
  }

  function handleWheel(e: WheelEvent) {
    if (!eventLogEl) return;
    if (e.deltaY < 0) {
      userScrolledUp = true;
    } else {
      const { scrollTop, scrollHeight, clientHeight } = eventLogEl;
      if (scrollHeight - scrollTop - clientHeight < 50) {
        userScrolledUp = false;
      }
    }
  }

  $effect(() => {
    if (filteredEvents.length > 0 && !userScrolledUp && eventLogEl) {
      eventLogEl.scrollTop = eventLogEl.scrollHeight;
    }
  });

  function getStatusColor(s: string): string {
    switch (s) {
      case 'connected': return '#49cc90';
      case 'connecting': return '#fca130';
      case 'error': return '#f93e3e';
      default: return 'var(--hf-descriptionForeground)';
    }
  }
</script>

<div class="sse-panel">
  <div class="sse-toolbar">
    <div class="status-row">
      <span class="status-dot" style="background: {getStatusColor(status)}"></span>
      <span class="status-text">{status}</span>
      {#if error}
        <span class="error-text">{error}</span>
      {/if}
      <span class="event-count">{count} events</span>
    </div>

    <div class="controls-row">
      <label class="control-label">
        <input type="checkbox" bind:checked={autoReconnect} /> Auto-reconnect
      </label>

      {#if eventTypes.length > 0}
        <select class="filter-select" bind:value={filterType}>
          <option value="">All events</option>
          {#each eventTypes as type}
            <option value={type}>{type}</option>
          {/each}
        </select>
      {/if}

      <Tooltip text="Clear events">
        <button class="clear-btn" onclick={() => clearSSEEvents()} aria-label="Clear events">Clear</button>
      </Tooltip>

      {#if isConnected || isConnecting}
        <button class="disconnect-btn" onclick={handleDisconnect}>Disconnect</button>
      {:else}
        <button class="connect-btn" onclick={handleConnect}>Connect</button>
      {/if}
    </div>
  </div>

  <div class="event-log" bind:this={eventLogEl} onwheel={handleWheel}>
    {#if filteredEvents.length === 0}
      <p class="placeholder">
        {#if events.length > 0 && filterType}
          No events matching filter "{filterType}"
        {:else}
          No events yet. Connect to an SSE endpoint to start.
        {/if}
      </p>
    {:else}
      {#each filteredEvents as event (event.id)}
        <SSEEventRow {event} />
      {/each}
    {/if}
  </div>
</div>

<style>
  .sse-panel {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .sse-toolbar {
    padding: 0.615rem 0.923rem;
    border-bottom: 1px solid var(--hf-panel-border);
    display: flex;
    flex-direction: column;
    gap: 0.462rem;
  }

  .status-row {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    font-size: 0.923rem;
  }

  .status-dot {
    width: 8px;
    height: 0.615rem;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .status-text {
    font-weight: 600;
    color: var(--hf-foreground);
    text-transform: capitalize;
  }

  .error-text {
    color: #f93e3e;
    font-size: 0.846rem;
  }

  .event-count {
    margin-left: auto;
    color: var(--hf-descriptionForeground);
    font-size: 0.846rem;
  }

  .controls-row {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    flex-wrap: wrap;
  }

  .control-label {
    font-size: 0.846rem;
    color: var(--hf-foreground);
    display: flex;
    align-items: center;
    gap: 0.308rem;
    cursor: pointer;
  }

  .filter-select {
    padding: 0.231rem 0.462rem;
    background: var(--hf-dropdown-background);
    color: var(--hf-dropdown-foreground);
    border: 1px solid var(--hf-dropdown-border);
    border-radius: 0.231rem;
    font-size: 0.846rem;
  }

  .clear-btn,
  .connect-btn,
  .disconnect-btn {
    padding: 0.308rem 0.923rem;
    border-radius: 0.231rem;
    border: none;
    font-size: 0.846rem;
    cursor: pointer;
    font-weight: 600;
    margin-left: auto;
  }

  .clear-btn {
    background: var(--hf-button-secondaryBackground);
    color: var(--hf-button-secondaryForeground);
    margin-left: 0;
  }

  .connect-btn {
    background: var(--hf-button-background);
    color: var(--hf-button-foreground);
  }

  .disconnect-btn {
    background: var(--hf-button-secondaryBackground);
    color: var(--hf-button-secondaryForeground);
    border: 1px solid var(--hf-errorForeground);
  }

  .event-log {
    flex: 1;
    overflow-y: auto;
    padding: 0.308rem;
  }

  .placeholder {
    color: var(--hf-descriptionForeground);
    font-style: italic;
    font-size: 1rem;
    padding: 0.923rem;
  }
</style>
