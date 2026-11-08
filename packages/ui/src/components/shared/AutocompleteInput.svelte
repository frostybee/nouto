<script lang="ts">
  import { tick } from 'svelte';
  import type { HeaderInfo } from '../../lib/http-header-descriptions';
  import { activeVariablesList } from '../../stores/environment.svelte';
  import { MOCK_VARIABLES } from '../../lib/value-transforms';
  import { postMessage } from '../../lib/vscode.svelte';

  interface Props {
    value: string;
    placeholder?: string;
    suggestions?: readonly string[];
    suggestionDescriptions?: Record<string, HeaderInfo>;
    oninput?: (value: string) => void;
    onkeydown?: (e: KeyboardEvent) => void;
    onblur?: () => void;
  }
  let { value = '', placeholder = '', suggestions = [], suggestionDescriptions, oninput, onkeydown, onblur }: Props = $props();

  let inputElement: HTMLInputElement | undefined = $state();
  let showDropdown = $state(false);
  let selectedIndex = $state(-1);
  let hoveredSuggestion: string | null = $state(null);
  let hideTooltipTimeout: number | null = null;
  let tooltipX = $state(0);
  let tooltipY = $state(0);
  let tooltipArrowOffset = $state(0);

  // Resize state for dropdowns
  let dropdownSize = $state<{ w: number; h: number } | null>(null);
  let varDropdownSize = $state<{ w: number; h: number } | null>(null);
  let isResizing = $state(false);

  function startResize(e: MouseEvent, which: 'main' | 'var', dropdownEl: HTMLElement) {
    e.preventDefault();
    e.stopPropagation();
    isResizing = true;
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = dropdownEl.getBoundingClientRect();
    const startW = rect.width;
    const startH = rect.height;

    function onMove(ev: MouseEvent) {
      const newW = Math.max(150, startW + (ev.clientX - startX));
      const newH = Math.max(80, Math.min(500, startH + (ev.clientY - startY)));
      if (which === 'var') {
        varDropdownSize = { w: newW, h: newH };
      } else {
        dropdownSize = { w: newW, h: newH };
      }
    }

    function onUp() {
      isResizing = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    }

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  // Variable autocomplete state (triggered by typing `{{`)
  let varMode = $state(false);
  let varTriggerStart = $state(-1);
  let varQuery = $state('');

  const variables = $derived(activeVariablesList());

  interface VarSuggestion {
    label: string;
    detail: string;
    insertText: string;
    hasArgs?: boolean;
    namespace?: string;
  }

  const varSuggestions = $derived.by(() => {
    if (!varMode) return [];
    const q = varQuery.toLowerCase();

    const varItems: VarSuggestion[] = variables
      .filter(v => !q || v.key.toLowerCase().includes(q))
      .map(v => ({
        label: v.key,
        detail: v.isSecret ? '******' : v.value,
        insertText: `{{${v.key}}}`,
      }));

    const namespacePrefixMatch = q.match(/^\$(\w+)\.$/);

    const mockItems: VarSuggestion[] = MOCK_VARIABLES
      .filter(v => {
        if (namespacePrefixMatch) return v.name.toLowerCase().startsWith(q);
        return !q || v.name.toLowerCase().includes(q) || v.description.toLowerCase().includes(q);
      })
      .map(v => {
        const hasArgs = !!v.args;
        return {
          label: v.name,
          detail: hasArgs ? `(${v.args}) ${v.description}` : v.description,
          insertText: hasArgs ? `{{${v.name}, }}` : `{{${v.name}}}`,
          hasArgs,
          namespace: v.namespace,
        };
      });

    if (namespacePrefixMatch) return [...mockItems, ...varItems].slice(0, 30);
    return [...varItems, ...mockItems].slice(0, 30);
  });

  let filteredSuggestions = $derived.by(() => {
    if (!value || !suggestions.length) return [];
    const lowerValue = value.toLowerCase();
    return suggestions
      .filter(s => s.toLowerCase().includes(lowerValue))
      .slice(0, 50);
  });

  function detectVarTrigger(el: HTMLInputElement): { start: number; query: string } | null {
    const pos = el.selectionStart ?? el.value.length;
    const textBefore = el.value.slice(0, pos);
    const lastOpen = textBefore.lastIndexOf('{{');
    if (lastOpen === -1) return null;
    const afterOpen = textBefore.slice(lastOpen + 2);
    if (afterOpen.includes('}}')) return null;
    return { start: lastOpen, query: afterOpen };
  }

  function handleInput(e: Event) {
    const target = e.currentTarget as HTMLInputElement;
    oninput?.(target.value);

    // Check for variable trigger first
    const trigger = detectVarTrigger(target);
    if (trigger) {
      varMode = true;
      varTriggerStart = trigger.start;
      varQuery = trigger.query;
      showDropdown = true;
      selectedIndex = 0;
      return;
    }

    varMode = false;
    showDropdown = filteredSuggestions.length > 0;
    selectedIndex = -1;
  }

  function handleKeyDown(e: KeyboardEvent) {
    const items = varMode ? varSuggestions : filteredSuggestions;
    if (!showDropdown || items.length === 0) {
      onkeydown?.(e);
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIndex = Math.min(selectedIndex + 1, items.length - 1);
      scrollToSelected();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIndex = Math.max(selectedIndex - 1, varMode ? 0 : -1);
      scrollToSelected();
    } else if (e.key === 'Enter' && selectedIndex >= 0) {
      e.preventDefault();
      if (varMode) {
        selectVarSuggestion(varSuggestions[selectedIndex]);
      } else {
        selectSuggestion(filteredSuggestions[selectedIndex]);
      }
    } else if (e.key === 'Tab' && varMode && selectedIndex >= 0) {
      e.preventDefault();
      selectVarSuggestion(varSuggestions[selectedIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      showDropdown = false;
      varMode = false;
      selectedIndex = -1;
    } else {
      onkeydown?.(e);
    }
  }

  function selectSuggestion(suggestion: string) {
    oninput?.(suggestion);
    showDropdown = false;
    selectedIndex = -1;
    inputElement?.focus();
  }

  function selectVarSuggestion(s: VarSuggestion) {
    if (!inputElement) return;
    const pos = inputElement.selectionStart ?? inputElement.value.length;
    const before = inputElement.value.slice(0, varTriggerStart);
    const after = inputElement.value.slice(pos);
    const newValue = before + s.insertText + after;
    oninput?.(newValue);
    showDropdown = false;
    varMode = false;
    selectedIndex = -1;

    const newPos = s.hasArgs
      ? before.length + s.insertText.length - 2
      : before.length + s.insertText.length;
    tick().then(() => {
      if (inputElement) {
        inputElement.value = newValue;
        inputElement.setSelectionRange(newPos, newPos);
        inputElement.focus();
      }
    });
  }

  function handleFocus() {
    if (!varMode && filteredSuggestions.length > 0) {
      showDropdown = true;
    }
  }

  function handleBlur() {
    onblur?.();
    // Delay to allow click on dropdown
    setTimeout(() => {
      if (isResizing) return;
      showDropdown = false;
      varMode = false;
      selectedIndex = -1;
      hoveredSuggestion = null;
    }, 150);
  }

  function getDescription(suggestion: string): HeaderInfo | undefined {
    if (!suggestionDescriptions) return undefined;

    // Try exact match first
    if (suggestionDescriptions[suggestion]) {
      return suggestionDescriptions[suggestion];
    }

    // Try case-insensitive match
    const normalizedKey = Object.keys(suggestionDescriptions).find(
      key => key.toLowerCase() === suggestion.toLowerCase()
    );

    return normalizedKey ? suggestionDescriptions[normalizedKey] : undefined;
  }

  function handleLinkClick(e: MouseEvent, url: string) {
    e.preventDefault();
    e.stopPropagation();
    // Open external URL via message bus (works in both VS Code and Tauri)
    postMessage({ type: 'openExternal', url } as any);
  }

  function scrollToSelected() {
    tick().then(() => {
      const dropdown = inputElement?.parentElement?.querySelector('.autocomplete-dropdown, .var-dropdown');
      const selected = dropdown?.querySelector('.suggestion-item.selected, .var-item.selected');
      if (selected && dropdown) {
        selected.scrollIntoView({ block: 'nearest' });
      }
    });
  }
</script>

<div class="autocomplete-wrapper">
  <input
    bind:this={inputElement}
    type="text"
    class="key-input"
    {placeholder}
    {value}
    oninput={handleInput}
    onkeydown={handleKeyDown}
    onfocus={handleFocus}
    onblur={handleBlur}
  />

  {#if showDropdown && varMode && varSuggestions.length > 0}
    {@const sz = varDropdownSize}
    <div class="var-dropdown" role="listbox" style={sz ? `max-height:${sz.h}px;width:${sz.w}px` : ''}>
      {#each varSuggestions as s, i}
        <!-- svelte-ignore a11y_no_static_element_interactions a11y_interactive_supports_focus -->
        <div
          class="var-item"
          class:selected={i === selectedIndex}
          role="option"
          tabindex="-1"
          aria-selected={i === selectedIndex}
          onmousedown={(e) => {
            e.preventDefault();
            selectVarSuggestion(s);
          }}
          onmouseenter={() => selectedIndex = i}
        >
          {#if s.namespace}
            <span class="var-item-ns">{s.namespace}</span>
          {/if}
          <span class="var-item-label">{s.label}</span>
          <span class="var-item-detail">{s.detail}</span>
        </div>
      {/each}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="resize-grip" onmousedown={(e) => { const dd = e.currentTarget.parentElement!; startResize(e, 'var', dd); }}>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><path d="M14 2v12H2z" opacity="0.5"/><path d="M14 7v7H7z"/></svg>
      </div>
    </div>
  {:else if showDropdown && !varMode && filteredSuggestions.length > 0}
    {@const sz = dropdownSize}
    <div class="autocomplete-dropdown" role="listbox" style={sz ? `max-height:${sz.h}px;width:${sz.w}px` : ''}>
      {#each filteredSuggestions as suggestion, index}
        {@const description = getDescription(suggestion)}
        <!-- svelte-ignore a11y_no_static_element_interactions a11y_interactive_supports_focus -->
        <div
          class="suggestion-item"
          class:selected={index === selectedIndex}
          class:has-description={!!description}
          role="option"
          tabindex="-1"
          aria-selected={index === selectedIndex}
          onmousedown={(e) => {
            e.preventDefault(); // Prevent blur
            selectSuggestion(suggestion);
          }}
          onmouseenter={(e) => {
            if (hideTooltipTimeout) {
              clearTimeout(hideTooltipTimeout);
              hideTooltipTimeout = null;
            }
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            tooltipX = rect.right + 8;
            tooltipY = rect.top;
            tooltipArrowOffset = Math.round(rect.height / 2) - 6;
            hoveredSuggestion = suggestion;
          }}
          onmouseleave={() => {
            hideTooltipTimeout = window.setTimeout(() => {
              hoveredSuggestion = null;
            }, 200); // 200ms delay to allow moving to tooltip
          }}
        >
          {suggestion}
          {#if description}
            <span class="info-icon codicon codicon-info"></span>
          {/if}
        </div>
      {/each}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="resize-grip" onmousedown={(e) => { const dd = e.currentTarget.parentElement!; startResize(e, 'main', dd); }}>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><path d="M14 2v12H2z" opacity="0.5"/><path d="M14 7v7H7z"/></svg>
      </div>
    </div>

    {#if hoveredSuggestion && getDescription(hoveredSuggestion)}
      {@const headerInfo = getDescription(hoveredSuggestion)}
      {#if headerInfo}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="suggestion-tooltip"
          role="tooltip"
          style="left: {tooltipX}px; top: {tooltipY}px; --arrow-offset: {tooltipArrowOffset}px;"
          onmouseenter={() => {
            if (hideTooltipTimeout) {
              clearTimeout(hideTooltipTimeout);
              hideTooltipTimeout = null;
            }
          }}
          onmouseleave={() => {
            hoveredSuggestion = null;
          }}
        >
          <div class="tooltip-description">{headerInfo.description}</div>
          {#if headerInfo.mdnUrl}
            <button
              class="tooltip-link"
              onclick={(e) => handleLinkClick(e, headerInfo.mdnUrl!)}
            >
              <span class="codicon codicon-link-external"></span>
              View on MDN
            </button>
          {/if}
        </div>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .autocomplete-wrapper {
    position: relative;
    width: 100%;
  }

  .key-input {
    width: 100%;
    padding: 0.462rem 0.615rem;
    background: var(--hf-input-background);
    color: var(--hf-input-foreground);
    border: 1px solid var(--hf-input-border, transparent);
    border-radius: 0.308rem;
    font-size: 0.923rem;
    font-family: var(--hf-editor-font-family), monospace;
  }

  .key-input:focus {
    outline: none;
    border-color: var(--hf-focusBorder);
  }

  .key-input::placeholder {
    color: var(--hf-input-placeholderForeground);
  }

  .autocomplete-dropdown {
    position: absolute;
    top: 100%;
    left: 0;
    min-width: 100%;
    z-index: 1000;
    max-height: 15.385rem;
    overflow-y: auto;
    overflow-x: hidden;
    background: var(--hf-dropdown-background);
    border: 1px solid var(--hf-dropdown-border, var(--hf-focusBorder));
    border-radius: 0.308rem;
    margin-top: 0.154rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
  }

  .suggestion-item {
    padding: 0.462rem 0.615rem;
    font-size: 0.923rem;
    font-family: var(--hf-editor-font-family), monospace;
    color: var(--hf-dropdown-foreground);
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .suggestion-item:hover,
  .suggestion-item.selected {
    background: var(--hf-list-hoverBackground);
  }

  .suggestion-item.selected {
    color: var(--hf-list-activeSelectionForeground);
  }

  /* Scrollbar styling */
  .autocomplete-dropdown::-webkit-scrollbar {
    width: 0.769rem;
  }

  .autocomplete-dropdown::-webkit-scrollbar-track {
    background: var(--hf-scrollbarSlider-background);
  }

  .autocomplete-dropdown::-webkit-scrollbar-thumb {
    background: var(--hf-scrollbarSlider-hoverBackground);
    border-radius: 0.385rem;
  }

  .autocomplete-dropdown::-webkit-scrollbar-thumb:hover {
    background: var(--hf-scrollbarSlider-activeBackground);
  }

  .suggestion-item.has-description {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.615rem;
  }

  .info-icon {
    flex-shrink: 0;
    font-size: 1.077rem;
    opacity: 0.6;
    color: var(--hf-descriptionForeground);
  }

  .suggestion-tooltip {
    position: fixed;
    min-width: 19.231rem;
    max-width: 24.615rem;
    --arrow-offset: 8px;
    padding: 0.769rem 0.923rem;
    background: var(--hf-editorHoverWidget-background);
    border: 1px solid var(--hf-editorHoverWidget-border, var(--hf-focusBorder));
    border-radius: 0.308rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    font-size: 0.923rem;
    line-height: 1.5;
    color: var(--hf-editorHoverWidget-foreground);
    z-index: 1001;
    pointer-events: auto; /* Allow interaction with links */
    display: flex;
    flex-direction: column;
    gap: 0.615rem;
  }

  /* Left-pointing arrow — border layer */
  .suggestion-tooltip::before {
    content: '';
    position: absolute;
    left: -0.538rem;
    top: var(--arrow-offset);
    border: 7px solid transparent;
    border-left-width: 0;
    border-right-color: var(--hf-editorHoverWidget-border, var(--hf-focusBorder));
  }

  /* Left-pointing arrow — fill layer */
  .suggestion-tooltip::after {
    content: '';
    position: absolute;
    left: -0.385rem;
    top: calc(var(--arrow-offset) + 1px);
    border: 6px solid transparent;
    border-left-width: 0;
    border-right-color: var(--hf-editorHoverWidget-background);
  }

  .tooltip-description {
    line-height: 1.5;
  }

  .tooltip-link {
    display: flex;
    align-items: center;
    gap: 0.308rem;
    padding: 0.308rem 0.615rem;
    margin-top: 0.308rem;
    background: transparent;
    color: var(--hf-textLink-foreground);
    border: none;
    border-radius: 0.231rem;
    cursor: pointer;
    font-size: 0.846rem;
    align-self: flex-start;
    transition: background 0.15s;
  }

  .tooltip-link:hover {
    background: var(--hf-list-hoverBackground);
    text-decoration: underline;
  }

  .tooltip-link .codicon {
    font-size: 0.923rem;
  }

  /* Variable autocomplete dropdown (matches VariableAutocompleteInput styles) */
  .var-dropdown {
    position: absolute;
    top: 100%;
    left: 0;
    min-width: 100%;
    z-index: 1000;
    max-height: 13.846rem;
    overflow-y: auto;
    overflow-x: hidden;
    background: var(--hf-dropdown-background);
    border: 1px solid var(--hf-dropdown-border, var(--hf-focusBorder));
    border-radius: 0.308rem;
    margin-top: 0.154rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
  }

  .var-item {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    padding: 0.385rem 0.615rem;
    font-size: 0.923rem;
    font-family: var(--hf-editor-font-family), monospace;
    color: var(--hf-dropdown-foreground);
    cursor: pointer;
  }

  .var-item:hover,
  .var-item.selected {
    background: var(--hf-list-hoverBackground);
  }

  .var-item.selected {
    color: var(--hf-list-activeSelectionForeground);
  }

  .var-item-ns {
    flex-shrink: 0;
    font-size: 0.769rem;
    padding: 0.077rem 0.308rem;
    border-radius: 0.231rem;
    background: var(--hf-badge-background, rgba(255, 255, 255, 0.1));
    color: var(--hf-descriptionForeground);
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }

  .var-item-label {
    flex-shrink: 0;
    font-weight: 600;
  }

  .var-item-detail {
    color: var(--hf-descriptionForeground);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.846rem;
  }

  .var-dropdown::-webkit-scrollbar {
    width: 8px;
  }

  .var-dropdown::-webkit-scrollbar-thumb {
    background: var(--hf-scrollbarSlider-background);
    border-radius: 0.308rem;
  }

  .var-dropdown::-webkit-scrollbar-thumb:hover {
    background: var(--hf-scrollbarSlider-hoverBackground);
  }

  .resize-grip {
    position: sticky;
    bottom: 0;
    display: flex;
    align-items: flex-end;
    justify-content: flex-end;
    height: 0;
    pointer-events: none;
  }

  .resize-grip svg {
    pointer-events: auto;
    cursor: nwse-resize;
    color: var(--hf-descriptionForeground);
    opacity: 0.8;
    transition: opacity 0.15s;
  }

  .resize-grip svg:hover {
    opacity: 1;
  }
</style>
