<script lang="ts" module>
  let nextId = 0;
</script>

<script lang="ts">
  /**
   * A small "i" button that opens a note explaining a form field.
   * Opens and closes on click. Also closes on Escape and on a click outside it.
   */
  let { label, text }: {
    /** The field this note is about, used for the button's accessible name */
    label: string;
    text: string;
  } = $props();

  const id = `info-popover-${nextId++}`;
  let open = $state(false);
  let root = $state<HTMLElement>();
  let button = $state<HTMLButtonElement>();

  $effect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (root && !root.contains(e.target as Node)) open = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      open = false;
      button?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  });
</script>

<span class="info-popover" bind:this={root}>
  <button
    bind:this={button}
    type="button"
    class="info-btn"
    class:open
    aria-label="About {label}"
    aria-expanded={open}
    aria-controls={id}
    onclick={() => (open = !open)}
  >i</button>
  {#if open}
    <div {id} class="info-bubble" role="note">{text}</div>
  {/if}
</span>

<style>
  .info-popover {
    position: relative;
    display: inline-flex;
  }

  .info-btn {
    width: 1.231rem;
    height: 1.231rem;
    padding: 0;
    border: 1px solid var(--hf-descriptionForeground);
    border-radius: 50%;
    background: transparent;
    color: var(--hf-descriptionForeground);
    font-family: Georgia, 'Times New Roman', serif;
    font-size: 0.846rem;
    font-style: italic;
    font-weight: 700;
    line-height: 1;
    cursor: pointer;
  }

  .info-btn:hover,
  .info-btn.open {
    border-color: var(--hf-focusBorder, var(--hf-button-background));
    color: var(--hf-foreground);
  }

  .info-btn:focus-visible {
    outline: 1px solid var(--hf-focusBorder, var(--hf-button-background));
    outline-offset: 2px;
  }

  .info-bubble {
    position: absolute;
    top: calc(100% + 0.462rem);
    left: 0;
    z-index: 20;
    width: 24.615rem;
    max-width: 80vw;
    padding: 0.769rem 0.923rem;
    background: var(--hf-editorWidget-background, var(--hf-editor-background));
    color: var(--hf-foreground);
    border: 1px solid var(--hf-editorWidget-border, var(--hf-panel-border));
    border-radius: 0.308rem;
    box-shadow: 0 0.308rem 1.231rem rgba(0, 0, 0, 0.35);
    font-size: 0.923rem;
    font-weight: 400;
    line-height: 1.5;
    white-space: normal;
  }
</style>
