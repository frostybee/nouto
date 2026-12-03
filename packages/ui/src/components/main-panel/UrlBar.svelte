<script lang="ts">
  import { request, setMethod, setUrl, setHeaders, setAuth, setBody, isLoading, setLoading, downloadProgress, type HttpMethod } from '../../stores';
  import { setUrlAndParams, setPathParams, resetRequest, requestContext } from '../../stores/request.svelte';
  import { resolveRequestVariables, resolveEffectiveAuth, resolveSocketUrl, resolveStreamUrl, trimHeaderRows } from '../../lib/http-helpers';
  import { ui, setConnectionMode } from '../../stores/ui.svelte';
  import { postMessage as vsCodePostMessage } from '../../lib/vscode';
  import { tick } from 'svelte';
  import { getUnresolvedVariables, activeVariables, activeVariablesList, activeEnvironment, globalVariables, environments, activeEnvironmentId, setActiveEnvironment } from '../../stores/environment.svelte';
  import { cookieJars, activeCookieJarId, switchCookieJar, requestCookieJars } from '../../stores/cookieJar.svelte';
  import { MOCK_VARIABLES } from '../../lib/value-transforms';
  import { validateUrl, isIncompleteUrl, suggestUrlFix, STANDARD_HTTP_METHODS } from '@nouto/core';
  import { clearScriptOutput } from '../../stores/scripts.svelte';
  import { settings, resolvedShortcuts } from '../../stores/settings.svelte';
  import { matchesBinding, bindingToDisplayString } from '../../lib/shortcuts';
  import { parseCurl, isCurlCommand } from '@nouto/core';
  import { resolveScriptsForRequest } from '@nouto/core/services/ScriptInheritanceService';
  import { wsStatus } from '../../stores/websocket.svelte';
  import { sseStatus } from '../../stores/sse.svelte';
  import { gqlSubStatus } from '../../stores/graphqlSubscription.svelte';
  import { grpcActiveMethodType, grpcIsStreaming, grpcConnection, grpcProtoStatus } from '../../stores/grpc.svelte';
  import { parseUrlParams, buildDisplayUrl, mergeParams, parsePathParams, substitutePathParams, generateId } from '@nouto/core';
  import Tooltip from '../shared/Tooltip.svelte';
  import VariableIndicator from '../shared/VariableIndicator.svelte';
  import { copyToClipboard } from '../../lib/clipboard';
  import { substituteVariables } from '../../stores/environment.svelte';
  import CollectionSaveButton from '../shared/CollectionSaveButton.svelte';
  import ContextualHint from '../shared/ContextualHint.svelte';
  import CodegenPanel from '../shared/CodegenPanel.svelte';
  import ConfirmDialog from '../shared/ConfirmDialog.svelte';
  import PromptCollectionDialog from '../shared/PromptCollectionDialog.svelte';
  import { scanPromptKeys, scanFilePaths } from '../../lib/template-helpers';
  import { resolveFilePaths } from '../../lib/file-helpers';
  import { setPromptValues, clearPromptValues, setFileValues, clearFileValues } from '../../stores/environment.svelte';
  import type { CodegenRequest } from '@nouto/core';
  import type { Collection } from '../../types';
  import type { OutgoingMessage } from '@nouto/transport/messages';

  import { getScore } from '../../stores/frecency.svelte';
  import { getAllRequests } from '../../stores/collections.svelte';

  interface Props {
    postMessage?: (message: OutgoingMessage) => void;
    collectionId: string | null;
    collectionName: string | null;
    collections: Collection[];
    onSaveToCollection: () => void;
    onSaveRequest: () => void;
    onRevertRequest: () => void;
    /** Adds Search and Benchmark to the overflow menu for hosts that have no title bar or rail. */
    hostMenu?: boolean;
  }
  let { postMessage, collectionId, collectionName, collections, onSaveToCollection, onSaveRequest, onRevertRequest, hostMenu = false }: Props = $props();

  // Use provided postMessage or fallback to VSCode postMessage (for VSCode extension)
  const messageBus = $derived(postMessage || vsCodePostMessage);

  const standardMethods: HttpMethod[] = [...STANDARD_HTTP_METHODS];

  // Custom method UI state
  let showMethodDropdown = $state(false);
  let isAddingCustomMethod = $state(false);
  let customMethodInput = $state('');
  let customMethodInputEl = $state<HTMLInputElement>(undefined!);
  let methodDropdownEl = $state<HTMLDivElement>(undefined!);
  let customMethods = $state<string[]>([]);

  // Build the full method list: standard + user-added custom methods
  // Also include the current method if it's not already in the list (e.g. loaded from a saved request)
  let urlInput = $state<HTMLInputElement>(undefined!);
  let validationError = $state<string | null>(null);
  let urlSuggestion = $state<string | null>(null);
  let hasBlurred = $state(false);

  // Local input state and focus tracking for bidirectional URL ↔ params sync
  let inputValue = $state('');
  let isFocused = $state(false);

  // Variable autocomplete state (triggered by typing `{{`)
  let showVarDropdown = $state(false);
  let varSelectedIndex = $state(-1);
  let varTriggerStart = $state(-1);
  let varQuery = $state('');

  // URL autocomplete state
  let showUrlDropdown = $state(false);
  let urlSelectedIndex = $state(-1);

  // Prompt dialog state
  let promptDialogOpen = $state(false);
  let pendingPromptKeys = $state<string[]>([]);
  let pendingPromptResolve = $state<((values: Map<string, string> | null) => void) | null>(null);

  function gatherRequestFields(): string[] {
    return [
      currentUrl,
      request.body?.content ?? '',
      request.body?.graphqlVariables ?? '',
      ...(request.headers ?? []).flatMap((h: any) => [h.key, h.value]),
      ...(request.params ?? []).flatMap((p: any) => [p.key, p.value]),
      request.auth?.username ?? '',
      request.auth?.password ?? '',
      request.auth?.token ?? '',
      request.auth?.apiKeyName ?? '',
      request.auth?.apiKeyValue ?? '',
    ];
  }

  function collectPromptValues(keys: string[]): Promise<Map<string, string> | null> {
    return new Promise((resolve) => {
      pendingPromptKeys = keys;
      pendingPromptResolve = resolve;
      promptDialogOpen = true;
    });
  }

  interface VarSuggestion {
    label: string;
    detail: string;
    insertText: string;
  }

  const varVariables = $derived(activeVariablesList());

  const varSuggestions = $derived.by(() => {
    if (!showVarDropdown) return [];
    const q = varQuery.toLowerCase();

    const varItems: VarSuggestion[] = varVariables
      .filter(v => !q || v.key.toLowerCase().includes(q))
      .map(v => ({
        label: v.key,
        detail: v.isSecret ? '******' : v.value,
        insertText: `{{${v.key}}}`,
      }));

    const mockItems: VarSuggestion[] = MOCK_VARIABLES
      .filter(v => !q || v.name.toLowerCase().includes(q) || v.description.toLowerCase().includes(q))
      .map(v => ({
        label: v.name,
        detail: v.description,
        insertText: `{{${v.name}}}`,
      }));

    return [...varItems, ...mockItems].slice(0, 30);
  });

  interface UrlSuggestion {
    url: string;
    method: string;
    name: string;
    source: 'collection' | 'history';
    score: number;
    collectionName?: string;
    connectionMode?: string;
  }

  const connectionLabels: Record<string, { label: string; color: string }> = {
    websocket: { label: 'WS', color: '#e535ab' },
    sse: { label: 'SSE', color: '#ff6b35' },
    'graphql-ws': { label: 'GQL-S', color: '#e535ab' },
    grpc: { label: 'gRPC', color: '#4db848' },
  };

  function getSuggestionBadge(s: UrlSuggestion): { label: string; color: string } {
    if (s.connectionMode && connectionLabels[s.connectionMode]) {
      return connectionLabels[s.connectionMode];
    }
    return { label: s.method, color: getMethodColor(s.method) };
  }

  const urlSuggestions = $derived.by(() => {
    if (!showUrlDropdown || showVarDropdown) return [];
    const query = inputValue.toLowerCase().trim();
    if (query.length < 2) return [];
    // Don't show when typing variables
    if (query.includes('{{') && !query.endsWith('}}')) return [];

    const seen = new Map<string, UrlSuggestion>();

    // Collection requests only (no history — keeps autocomplete fast)
    for (const col of collections) {
      for (const req of getAllRequests(col.items)) {
        if (!req.url) continue;
        if (!req.url.toLowerCase().includes(query)) continue;
        if (req.url === request.url && req.method === request.method) continue;
        const key = `${req.method}:${req.url}`;
        if (!seen.has(key)) {
          seen.set(key, { url: req.url, method: req.method, name: req.name, source: 'collection', score: getScore(req.id), collectionName: col.name, connectionMode: req.connectionMode });
        }
      }
    }

    return [...seen.values()]
      .sort((a, b) => b.score - a.score || a.url.localeCompare(b.url))
      .slice(0, 15);
  });

  function detectVarTrigger(el: HTMLInputElement) {
    const pos = el.selectionStart ?? el.value.length;
    const textBefore = el.value.slice(0, pos);
    const lastOpen = textBefore.lastIndexOf('{{');
    if (lastOpen === -1) return null;
    const afterOpen = textBefore.slice(lastOpen + 2);
    if (afterOpen.includes('}}')) return null;
    return { start: lastOpen, query: afterOpen };
  }

  function selectVarSuggestion(s: VarSuggestion) {
    if (!urlInput) return;
    const pos = urlInput.selectionStart ?? urlInput.value.length;
    const before = inputValue.slice(0, varTriggerStart);
    const after = inputValue.slice(pos);
    const newValue = before + s.insertText + after;

    // Update inputValue and propagate through URL parsing
    inputValue = newValue;
    const { baseUrl, params: parsedParams } = parseUrlParams(newValue);
    const merged = mergeParams(request.params, parsedParams);
    setUrlAndParams(baseUrl, merged);

    showVarDropdown = false;
    varSelectedIndex = -1;

    const newPos = before.length + s.insertText.length;
    tick().then(() => {
      if (urlInput) {
        urlInput.value = newValue;
        urlInput.setSelectionRange(newPos, newPos);
        urlInput.focus();
      }
    });
  }

  function scrollToVarSelected() {
    tick().then(() => {
      const el = urlInput?.parentElement?.querySelector('.url-var-dropdown .url-var-item.selected');
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  function selectUrlSuggestion(s: UrlSuggestion) {
    setMethod(s.method as HttpMethod);
    if (s.connectionMode) {
      setConnectionMode(s.connectionMode as any);
    }
    const { baseUrl, params: parsedParams } = parseUrlParams(s.url);
    const merged = mergeParams(request.params, parsedParams);
    setUrlAndParams(baseUrl, merged);
    inputValue = s.url;
    showUrlDropdown = false;
    urlSelectedIndex = -1;
    tick().then(() => urlInput?.focus());
  }

  function scrollToUrlSelected() {
    tick().then(() => {
      const el = urlInput?.parentElement?.querySelector('.url-autocomplete-dropdown .url-autocomplete-item.selected');
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  const methodColors: Record<string, string> = {
    GET: '#61affe',
    POST: '#49cc90',
    PUT: '#fca130',
    PATCH: '#50e3c2',
    DELETE: '#f93e3e',
    HEAD: '#9012fe',
    OPTIONS: '#0d5aa7',
  };

  function getMethodColor(method: string): string {
    return methodColors[method] || '#999';
  }

  const currentMethod = $derived(request.method);
  const currentUrl = $derived(request.url);
  const currentParams = $derived(request.params);
  const loading = $derived(isLoading());
  const connectionMode = $derived(ui.connectionMode);
  const currentWsStatus = $derived(wsStatus());
  const currentSseStatus = $derived(sseStatus());
  const currentGqlSubStatus = $derived(gqlSubStatus());
  const isWsConnected = $derived(currentWsStatus === 'connected' || currentWsStatus === 'connecting');
  const isSseConnected = $derived(currentSseStatus === 'connected' || currentSseStatus === 'connecting');
  const isGqlSubActive = $derived(currentGqlSubStatus === 'connected' || currentGqlSubStatus === 'connecting' || currentGqlSubStatus === 'subscribed');

  // Full display URL = base URL + enabled query params
  const displayUrl = $derived(buildDisplayUrl(currentUrl, currentParams));

  // Sync displayUrl → inputValue when input is NOT focused
  // Covers: params changed in Query tab, request loaded, etc.
  $effect(() => {
    const url = displayUrl;
    if (!isFocused || !inputValue) {
      inputValue = url;
    }
  });

  // Check for unresolved variables in the URL, params, and auth fields
  const unresolvedVars = $derived.by(() => {
    const vars = activeVariables();
    const found = new Set(getUnresolvedVariables(displayUrl, vars));
    const auth = request.auth;
    if (auth) {
      for (const val of [auth.token, auth.username, auth.password, auth.apiKeyName, auth.apiKeyValue]) {
        if (val) for (const v of getUnresolvedVariables(val, vars)) found.add(v);
      }
    }
    return [...found];
  });

  // Validate base URL when it changes (but only show error after blur or send attempt)
  $effect(() => {
    // gRPC uses host:port format, not a URL — skip all validation and suggestions
    if (connectionMode === 'grpc') {
      validationError = null;
      urlSuggestion = null;
      return;
    }
    if (currentUrl) {
      const result = validateUrl(currentUrl);
      if (!result.valid && hasBlurred && !isIncompleteUrl(currentUrl)) {
        validationError = result.error || 'Invalid URL';
      } else {
        validationError = null;
      }

      // WebSocket URLs are suggested ws:// or wss://, never http(s)://
      const suggestion = suggestUrlFix(currentUrl, connectionMode === 'websocket' || connectionMode === 'graphql-ws' ? 'ws' : 'http');
      if (settings.autoCorrectUrls) {
        // Auto-correct: apply the fix silently, once the field loses focus. The scheme
        // depends on the whole host and port, so a fix applied while typing would be
        // chosen from `localhost:4` when the user is on the way to `localhost:443`.
        if (suggestion && !isFocused) setUrl(suggestion);
        urlSuggestion = null;
      } else {
        // Interactive: show suggestion
        urlSuggestion = suggestion;
      }
    } else {
      validationError = null;
      urlSuggestion = null;
    }
  });

  function selectMethod(method: HttpMethod) {
    setMethod(method);
    showMethodDropdown = false;
    isAddingCustomMethod = false;
  }

  function startAddingCustomMethod() {
    isAddingCustomMethod = true;
    customMethodInput = '';
    tick().then(() => customMethodInputEl?.focus());
  }

  function confirmCustomMethod() {
    const trimmed = customMethodInput.trim().toUpperCase();
    if (trimmed && /^[A-Z][A-Z0-9\-_]*$/.test(trimmed)) {
      if (!standardMethods.includes(trimmed) && !customMethods.includes(trimmed)) {
        customMethods = [...customMethods, trimmed];
      }
      setMethod(trimmed);
    }
    isAddingCustomMethod = false;
    showMethodDropdown = false;
    customMethodInput = '';
  }

  function removeCustomMethod(method: string) {
    customMethods = customMethods.filter(m => m !== method);
    // If the removed method was active, fall back to GET
    if (request.method === method) {
      setMethod('GET');
    }
  }

  function cancelCustomMethod() {
    isAddingCustomMethod = false;
    showMethodDropdown = false;
    customMethodInput = '';
  }

  function handleMethodDropdownClick() {
    showMethodDropdown = !showMethodDropdown;
    isAddingCustomMethod = false;
  }

  function handleMethodDropdownBlur(event: FocusEvent) {
    const related = event.relatedTarget as HTMLElement | null;
    if (related && methodDropdownEl?.contains(related)) return;
    // Delay to allow click events on dropdown items to fire first
    setTimeout(() => {
      if (methodDropdownEl?.contains(document.activeElement)) return;
      showMethodDropdown = false;
      isAddingCustomMethod = false;
    }, 150);
  }

  function handleUrlChange(event: Event) {
    const target = event.target as HTMLInputElement;
    inputValue = target.value;

    // Parse typed URL into base + query params
    const { baseUrl, params: parsedParams } = parseUrlParams(inputValue);

    // Merge with existing params (preserves disabled ones, reuses IDs)
    const merged = mergeParams(request.params, parsedParams);

    // Atomic update to prevent intermediate states
    setUrlAndParams(baseUrl, merged);

    // Auto-sync path params from URL template placeholders
    // Use strict sync (not mergePathParams) to avoid keeping stale partial params
    // as the user types (e.g., :n → :na → :nam → :name)
    const pathNames = parsePathParams(baseUrl);
    const syncedPathParams = pathNames.map(name => {
      const existing = request.pathParams.find(p => p.key === name);
      return existing || { id: generateId(), key: name, value: '', description: '', enabled: true };
    });
    // Keep manually-added params that have actual content (value or description)
    for (const param of request.pathParams) {
      if (!pathNames.includes(param.key) && !syncedPathParams.some(p => p.id === param.id) && (param.value || param.description)) {
        syncedPathParams.push(param);
      }
    }
    if (syncedPathParams.length !== request.pathParams.length ||
        syncedPathParams.some((p, i) => p.key !== request.pathParams[i]?.key)) {
      setPathParams(syncedPathParams);
    }

    // Clear validation error while typing
    if (validationError && isIncompleteUrl(baseUrl)) {
      validationError = null;
    }

    // Detect `{{` trigger for variable autocomplete
    const trigger = detectVarTrigger(target);
    if (trigger) {
      varTriggerStart = trigger.start;
      varQuery = trigger.query;
      showVarDropdown = true;
      varSelectedIndex = 0;
    } else {
      showVarDropdown = false;
      varSelectedIndex = -1;
      // URL autocomplete trigger (only when not in variable mode)
      if (inputValue.trim().length >= 2) {
        showUrlDropdown = true;
        urlSelectedIndex = -1;
      } else {
        showUrlDropdown = false;
      }
    }
  }

  function handleUrlBlur() {
    isFocused = false;
    hasBlurred = true;
    // Normalize input to canonical display URL
    inputValue = buildDisplayUrl(request.url, request.params);
    // Close dropdowns with delay (allow click on dropdown items)
    setTimeout(() => {
      showVarDropdown = false;
      varSelectedIndex = -1;
      showUrlDropdown = false;
      urlSelectedIndex = -1;
    }, 150);
  }

  function handleUrlFocus() {
    isFocused = true;
    // Clear validation error on focus to give user a fresh start
    validationError = null;
  }

  function applySuggestion() {
    if (urlSuggestion) {
      setUrl(urlSuggestion);
      urlSuggestion = null;
      validationError = null;
    }
  }

  function resolvedHeaderRows() {
    const rows = Array.isArray(request.headers) ? request.headers : [];
    return trimHeaderRows(rows.map(h => ({ ...h, key: substituteVariables(h.key), value: substituteVariables(h.value) })));
  }

  /** The request's auth after applying its inheritance mode (own, inherit, none) */
  function effectiveAuth() {
    return resolveEffectiveAuth(collections, collectionId, requestContext()?.requestId, request.auth, request.authInheritance);
  }

  function handleGrpcInvoke() {
    if (!currentUrl.trim() || loading || !request.grpc?.serviceName || !request.grpc?.methodName) return;
    messageBus({ type: 'grpcInvoke', data: JSON.parse(JSON.stringify({
      address: substituteVariables(currentUrl),
      serviceName: request.grpc?.serviceName || '',
      methodName: request.grpc?.methodName || '',
      metadata: resolvedHeaderRows(),
      auth: effectiveAuth(),
      body: request.body.content ? substituteVariables(request.body.content) : '{}',
      useReflection: request.grpc?.useReflection ?? true,
      protoPaths: request.grpc?.protoPaths || [],
      importDirs: request.grpc?.protoImportDirs || [],
      tls: request.grpc?.tls,
      tlsCertPath: request.grpc?.tlsCertPath,
      tlsKeyPath: request.grpc?.tlsKeyPath,
      tlsCaCertPath: request.grpc?.tlsCaCertPath,
      tlsPassphrase: request.grpc?.tlsPassphrase,
      timeout: request.grpc?.timeout,
      assertions: $state.snapshot(request.assertions || []),
    })) });
  }

  /** The open gRPC stream, when it still takes client messages */
  function openGrpcSendStream() {
    if (connectionMode !== 'grpc') return null;
    const conn = grpcConnection();
    if (!conn || conn.state === 'closed' || !grpcIsStreaming()) return null;
    const mType = grpcActiveMethodType();
    return mType === 'client_streaming' || mType === 'streaming' ? conn : null;
  }

  function sendGrpcStreamMessage() {
    const conn = openGrpcSendStream();
    if (!conn) return;
    messageBus({ type: 'grpcSendMessage', data: {
      connectionId: conn.id,
      body: request.body.content ? substituteVariables(request.body.content) : '{}',
    } });
  }

  function commitGrpcStream() {
    const conn = grpcConnection();
    if (!conn) return;
    messageBus({ type: 'grpcCommitStream', data: { connectionId: conn.id } });
  }

  function dispatchSendForMode() {
    if (connectionMode === 'grpc') {
      // On an open client or bidirectional stream, the send shortcut sends the next message
      if (openGrpcSendStream()) {
        sendGrpcStreamMessage();
      } else {
        handleGrpcInvoke();
      }
    } else if (connectionMode === 'websocket') {
      if (!currentUrl.trim()) return;
      messageBus({ type: 'wsConnect', data: { url: resolveSocketUrl(currentUrl), headers: resolvedHeaderRows(), autoReconnect: false, reconnectIntervalMs: 3000 } });
    } else if (connectionMode === 'sse') {
      if (!currentUrl.trim()) return;
      messageBus({ type: 'sseConnect', data: { url: resolveStreamUrl(currentUrl), headers: resolvedHeaderRows(), autoReconnect: true, withCredentials: false } });
    } else if (connectionMode === 'graphql-ws') {
      if (!currentUrl.trim()) return;
      messageBus({ type: 'gqlSubSubscribe', data: { url: resolveSocketUrl(request.url), headers: resolvedHeaderRows(), query: request.body.content || '', variables: request.body.graphqlVariables, operationName: request.body.graphqlOperationName } } as any);
    } else {
      handleSend();
    }
  }

  async function handleSend() {
    if (!currentUrl.trim() || loading) {
      return;
    }

    // Validate URL before sending
    const result = validateUrl(currentUrl);
    if (!result.valid) {
      hasBlurred = true;
      validationError = result.error || 'Invalid URL';
      return;
    }

    // Pre-scan for $prompt variables and collect values via dialog
    const fields = gatherRequestFields();
    const promptKeys = scanPromptKeys(fields);
    if (promptKeys.length > 0) {
      const promptValues = await collectPromptValues(promptKeys);
      if (promptValues === null) return; // user cancelled
      setPromptValues(promptValues);
    }

    // Pre-scan for $file.read variables and resolve file contents
    const filePaths = scanFilePaths(fields);
    if (filePaths.length > 0) {
      const fileValues = await resolveFilePaths(filePaths, messageBus);
      setFileValues(fileValues);
    }

    setLoading(true);
    clearScriptOutput();

    try {

    const { url: resolvedUrl, body, auth, params: resolvedParams, headers: resolvedHeaders, pathParams: resolvedPathParams } = resolveRequestVariables(currentUrl, request.body, effectiveAuth(), request.pathParams, request.params, request.headers);

    // Build script chain from collection hierarchy
    const ctx = requestContext();
    let scriptChain: any = undefined;
    if (collectionId && ctx?.requestId) {
      const col = collections.find(c => c.id === collectionId);
      if (col) {
        const resolved = resolveScriptsForRequest(col, ctx.requestId);
        const entries: any[] = [];
        // Build chain entries from pre and post scripts
        const maxLen = Math.max(resolved.preRequestScripts.length, resolved.postResponseScripts.length);
        // Scripts are aligned by index (collection -> folder -> request)
        for (let i = 0; i < maxLen; i++) {
          entries.push({
            source: i === 0 ? 'collection' : 'folder',
            sourceName: resolved.preRequestScripts[i]?.level || resolved.postResponseScripts[i]?.level || '',
            preRequest: resolved.preRequestScripts[i]?.source || '',
            postResponse: resolved.postResponseScripts[i]?.source || '',
          });
        }
        // Also add request-level scripts
        if (request.scripts?.preRequest?.trim() || request.scripts?.postResponse?.trim()) {
          entries.push({
            source: 'request',
            sourceName: '',
            preRequest: request.scripts?.preRequest || '',
            postResponse: request.scripts?.postResponse || '',
          });
        }
        if (entries.length > 0) {
          scriptChain = { entries };
        }
      }
    } else if (request.scripts?.preRequest?.trim() || request.scripts?.postResponse?.trim()) {
      // No collection context, but request has scripts
      scriptChain = {
        entries: [{
          source: 'request',
          sourceName: '',
          preRequest: request.scripts?.preRequest || '',
          postResponse: request.scripts?.postResponse || '',
        }]
      };
    }

    // Build env data for script execution
    const activeEnv = activeEnvironment();
    const envData = activeEnv ? {
      activeEnvironment: activeEnv,
      globalVariables: globalVariables(),
    } : undefined;

    // Snapshot reactive proxies before postMessage (Svelte 5 $state proxies can't be cloned)
    const data = JSON.parse(JSON.stringify({
      method: currentMethod,
      url: resolvedUrl,
      templateUrl: resolvedPathParams?.length ? substitutePathParams(currentUrl, resolvedPathParams) : currentUrl,
      headers: resolvedHeaders,
      params: resolvedParams,
      pathParams: resolvedPathParams,
      body,
      auth,
      assertions: request.assertions || [],
      authInheritance: request.authInheritance,
      authResolved: true,
      scriptInheritance: request.scriptInheritance,
      scripts: request.scripts,
      ssl: request.ssl,
      proxy: request.proxy,
      timeout: request.timeout ?? settings.defaultTimeout ?? undefined,
      followRedirects: request.followRedirects ?? settings.defaultFollowRedirects ?? undefined,
      maxRedirects: request.maxRedirects ?? settings.defaultMaxRedirects ?? undefined,
      requestId: ctx?.requestId,
      requestName: request.name,
      scriptChain,
      envData,
    }));

    messageBus({ type: 'sendRequest', data });

    } finally {
      clearPromptValues();
      clearFileValues();
    }
  }

  const shortcuts = $derived(resolvedShortcuts());

  const sendTooltip = $derived.by(() => {
    const binding = shortcuts.get('sendRequest');
    return binding ? `Send request (${bindingToDisplayString(binding)})` : 'Send request';
  });

  const cancelTooltip = $derived.by(() => {
    const binding = shortcuts.get('cancelRequest');
    return binding ? `Cancel request (${bindingToDisplayString(binding)})` : 'Cancel request';
  });


  function handleKeydown(event: KeyboardEvent) {
    // Variable autocomplete keyboard handling takes priority
    if (showVarDropdown && varSuggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        varSelectedIndex = Math.min(varSelectedIndex + 1, varSuggestions.length - 1);
        scrollToVarSelected();
        return;
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        varSelectedIndex = Math.max(varSelectedIndex - 1, 0);
        scrollToVarSelected();
        return;
      } else if (event.key === 'Enter' && varSelectedIndex >= 0) {
        event.preventDefault();
        selectVarSuggestion(varSuggestions[varSelectedIndex]);
        return;
      } else if (event.key === 'Escape') {
        event.preventDefault();
        showVarDropdown = false;
        varSelectedIndex = -1;
        return;
      } else if (event.key === 'Tab' && varSelectedIndex >= 0) {
        event.preventDefault();
        selectVarSuggestion(varSuggestions[varSelectedIndex]);
        return;
      }
    }

    // URL autocomplete keyboard handling
    if (showUrlDropdown && urlSuggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        urlSelectedIndex = Math.min(urlSelectedIndex + 1, urlSuggestions.length - 1);
        scrollToUrlSelected();
        return;
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        urlSelectedIndex = Math.max(urlSelectedIndex - 1, -1);
        if (urlSelectedIndex === -1) showUrlDropdown = false;
        scrollToUrlSelected();
        return;
      } else if (event.key === 'Enter' && urlSelectedIndex >= 0) {
        event.preventDefault();
        selectUrlSuggestion(urlSuggestions[urlSelectedIndex]);
        return;
      } else if (event.key === 'Escape') {
        event.preventDefault();
        showUrlDropdown = false;
        urlSelectedIndex = -1;
        return;
      } else if (event.key === 'Tab' && urlSelectedIndex >= 0) {
        event.preventDefault();
        selectUrlSuggestion(urlSuggestions[urlSelectedIndex]);
        return;
      }
    }

    const sendBinding = shortcuts.get('sendRequest');
    if (sendBinding && matchesBinding(event, sendBinding)) {
      // The window listener would dispatch the same keypress a second time
      event.preventDefault();
      event.stopPropagation();
      dispatchSendForMode();
    }
    const cancelBinding = shortcuts.get('cancelRequest');
    if (cancelBinding && matchesBinding(event, cancelBinding) && loading) {
      handleCancel();
    }
  }

  function handleGlobalKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && showSendMenu) {
      closeSendMenu();
      return;
    }
    const sendBinding = shortcuts.get('sendRequest');
    if (sendBinding && matchesBinding(event, sendBinding)) {
      event.preventDefault();
      dispatchSendForMode();
    }
    const cancelBinding = shortcuts.get('cancelRequest');
    if (cancelBinding && matchesBinding(event, cancelBinding) && loading) {
      handleCancel();
    }
    // Re-send request (Alt+R by default)
    const resendBinding = shortcuts.get('resendRequest');
    if (resendBinding && matchesBinding(event, resendBinding)) {
      event.preventDefault();
      dispatchSendForMode();
    }
    // Focus URL bar (configurable shortcut)
    const focusBinding = shortcuts.get('focusUrl');
    if (focusBinding && matchesBinding(event, focusBinding)) {
      event.preventDefault();
      urlInput?.focus();
      urlInput?.select();
    }
    // Ctrl+I to accept URL suggestion
    if (event.key === 'i' && (event.ctrlKey || event.metaKey) && urlSuggestion) {
      event.preventDefault();
      applySuggestion();
    }
  }

  function handleCancel() {
    messageBus({ type: 'cancelRequest' });
    setLoading(false);
  }

  let copyUrlState = $state<'idle' | 'copied'>('idle');
  let copyUrlTimer: ReturnType<typeof setTimeout> | undefined;

  function handleCopyResolvedUrl() {
    const fullUrl = buildDisplayUrl(currentUrl, currentParams);
    const resolved = substituteVariables(fullUrl);
    copyToClipboard(resolved);
    copyUrlState = 'copied';
    if (copyUrlTimer) clearTimeout(copyUrlTimer);
    copyUrlTimer = setTimeout(() => { copyUrlState = 'idle'; }, 1500);
  }

  // Send dropdown menu state
  let showSendMenu = $state(false);

  function toggleSendMenu(e: MouseEvent) {
    e.stopPropagation();
    showSendMenu = !showSendMenu;
    if (showSendMenu && hostMenu) requestCookieJars();
  }

  function closeSendMenu() {
    showSendMenu = false;
  }

  let showCurlImport = $state(false);
  let curlInput = $state('');
  let curlError = $state('');

  const searchMenuLabel = $derived.by(() => {
    const binding = shortcuts.get('openCommandPalette');
    return binding ? `Search requests (${bindingToDisplayString(binding)})` : 'Search requests';
  });

  function handleOpenSearch() {
    showSendMenu = false;
    messageBus({ type: 'openCommandPalette' } as any);
  }

  function handleOpenBenchmark() {
    showSendMenu = false;
    messageBus({ type: 'openBenchmark' } as any);
  }

  const hostEnvironments = $derived(environments());
  const hostActiveEnvId = $derived(activeEnvironmentId());
  const hostJars = $derived(cookieJars());
  const hostActiveJarId = $derived(activeCookieJarId());

  function handleSelectEnvironment(id: string | null) {
    setActiveEnvironment(id);
    showSendMenu = false;
  }

  function handleSelectJar(id: string) {
    switchCookieJar(id);
    showSendMenu = false;
  }

  function handleManageEnvironments() {
    showSendMenu = false;
    messageBus({ type: 'openEnvironmentsPanel' } as any);
  }

  function handleManageCookies() {
    showSendMenu = false;
    messageBus({ type: 'openEnvironmentsPanel', data: { tab: 'cookieJar' } } as any);
  }

  function handleImportCurl() {
    showSendMenu = false;
    curlInput = '';
    curlError = '';
    showCurlImport = true;
  }

  function confirmImportCurl() {
    const text = curlInput.trim();
    if (!text) return;
    if (!isCurlCommand(text)) {
      curlError = 'Not a valid cURL command. It should start with "curl".';
      return;
    }
    try {
      const parsed = parseCurl(text);
      setMethod(parsed.method);
      setUrlAndParams(parsed.url, parsed.params.length > 0 ? parsed.params : request.params);
      if (parsed.headers.length > 0) {
        setHeaders(parsed.headers);
      }
      if (parsed.auth.type !== 'none') {
        setAuth(parsed.auth);
      }
      if (parsed.body.type !== 'none') {
        setBody(parsed.body);
      }
      showCurlImport = false;
    } catch (err) {
      curlError = `Failed to parse cURL: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  function handleCurlKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      showCurlImport = false;
    }
  }

  // Codegen panel state
  let showCodegenPanel = $state(false);

  const sub = substituteVariables;
  const codegenRequest: CodegenRequest = $derived({
    method: request.method,
    url: sub(request.url),
    headers: request.headers.map(h => ({ ...h, key: sub(h.key), value: sub(h.value) })),
    params: request.params.map(p => ({ ...p, key: sub(p.key), value: sub(p.value) })),
    auth: {
      ...request.auth,
      username: request.auth.username ? sub(request.auth.username) : undefined,
      password: request.auth.password ? sub(request.auth.password) : undefined,
      token: request.auth.token ? sub(request.auth.token) : undefined,
      apiKeyName: request.auth.apiKeyName ? sub(request.auth.apiKeyName) : undefined,
      apiKeyValue: request.auth.apiKeyValue ? sub(request.auth.apiKeyValue) : undefined,
    },
    body: {
      ...request.body,
      content: request.body.content ? sub(request.body.content) : request.body.content,
    },
    proxy: request.proxy,
    ssl: request.ssl,
  });

  function handleShowCode() {
    showCodegenPanel = true;
    showSendMenu = false;
  }

  let showClearConfirm = $state(false);

  function handleClearAll() {
    showSendMenu = false;
    showClearConfirm = true;
  }

  function confirmClearAll() {
    resetRequest();
    showClearConfirm = false;
  }

  function handlePaste(event: ClipboardEvent) {
    const text = event.clipboardData?.getData('text');
    if (text && isCurlCommand(text)) {
      event.preventDefault();
      try {
        const parsed = parseCurl(text);
        setMethod(parsed.method);
        setUrlAndParams(parsed.url, parsed.params.length > 0 ? parsed.params : request.params);
        if (parsed.headers.length > 0) {
          setHeaders(parsed.headers);
        }
        if (parsed.auth.type !== 'none') {
          setAuth(parsed.auth);
        }
        if (parsed.body.type !== 'none') {
          setBody(parsed.body);
        }
      } catch (err) {
        // If parsing fails, let the default paste behavior handle it
        console.warn('[Nouto] cURL parse failed, using raw paste:', err);
        const { baseUrl, params } = parseUrlParams(text);
        setUrlAndParams(baseUrl, params);
      }
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<svelte:window onkeydown={handleGlobalKeydown} onclick={closeSendMenu} />

<div class="url-bar">
  <div class="url-bar-unified" class:invalid={!!validationError}>
    {#if connectionMode === 'http'}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="method-dropdown-wrapper" bind:this={methodDropdownEl} onfocusout={handleMethodDropdownBlur}>
        <button
          class="method-select"
          style="--method-color: {getMethodColor(currentMethod)}"
          onclick={handleMethodDropdownClick}
          type="button"
        >
          {currentMethod}
          <svg class="method-chevron" class:open={showMethodDropdown} width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M8 10.5L2.5 5h11L8 10.5z"/></svg>
        </button>
        {#if showMethodDropdown}
          <div class="method-dropdown" role="listbox">
            {#each standardMethods as method}
              <button
                class="method-option"
                class:selected={method === currentMethod}
                style="color: {getMethodColor(method)}"
                role="option"
                aria-selected={method === currentMethod}
                onclick={() => selectMethod(method)}
                type="button"
              >
                {method}
              </button>
            {/each}
            {#if customMethods.length > 0}
              <div class="method-separator"></div>
              {#each customMethods as method}
                <div class="method-option-row">
                  <button
                    class="method-option"
                    class:selected={method === currentMethod}
                    style="color: {getMethodColor(method)}"
                    role="option"
                    aria-selected={method === currentMethod}
                    onclick={() => selectMethod(method)}
                    type="button"
                  >
                    {method}
                  </button>
                  <Tooltip text="Remove custom method" position="top">
                    <button
                      class="method-remove"
                      aria-label="Remove custom method"
                      onclick={(e) => { e.stopPropagation(); removeCustomMethod(method); }}
                      type="button"
                    ><svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M8 8.707l-4.146 4.147-.708-.708L7.293 8 3.146 3.854l.708-.708L8 7.293l4.146-4.147.708.708L8.707 8l4.147 4.146-.708.708L8 8.707z"/></svg></button>
                  </Tooltip>
                </div>
              {/each}
            {/if}
            <div class="method-separator"></div>
            {#if isAddingCustomMethod}
              <div class="method-custom-input-row">
                <input
                  bind:this={customMethodInputEl}
                  class="method-custom-input"
                  type="text"
                  placeholder="METHOD"
                  maxlength="20"
                  bind:value={customMethodInput}
                  onkeydown={(e) => {
                    if (e.key === 'Enter') confirmCustomMethod();
                    else if (e.key === 'Escape') cancelCustomMethod();
                  }}
                />
                <button class="method-custom-confirm" onclick={confirmCustomMethod} type="button">OK</button>
              </div>
            {:else}
              <button class="method-option method-add-custom" onclick={startAddingCustomMethod} type="button">
                Custom...
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
    {#if connectionMode === 'websocket'}
      <span class="mode-badge ws-badge">WS</span>
    {:else if connectionMode === 'graphql-ws'}
      <span class="mode-badge gql-badge">GQL-WS</span>
    {:else if connectionMode === 'sse'}
      <span class="mode-badge sse-badge">SSE</span>
    {:else if connectionMode === 'grpc'}
      <span class="mode-badge grpc-badge">gRPC</span>
    {/if}

    <div class="url-input-wrapper">
      <input
        bind:this={urlInput}
        type="text"
        class="url-input"
        placeholder={connectionMode === 'grpc' ? 'localhost:50051' : connectionMode === 'graphql-ws' ? 'ws://localhost:4000/graphql' : connectionMode === 'websocket' ? 'wss://echo.websocket.org' : connectionMode === 'sse' ? 'https://api.example.com/events' : 'Enter URL or paste cURL command...'}
        value={inputValue}
        oninput={handleUrlChange}
        onkeydown={handleKeydown}
        onblur={handleUrlBlur}
        onfocus={handleUrlFocus}
        onpaste={handlePaste}
      />
      <VariableIndicator text={inputValue} />
      {#if currentUrl.trim()}
        <Tooltip text={copyUrlState === 'copied' ? 'Copied!' : 'Copy resolved URL'}>
          <button
            class="copy-url-btn"
            class:copied={copyUrlState === 'copied'}
            onclick={handleCopyResolvedUrl}
            type="button"
            aria-label="Copy resolved URL"
          >
            <span class="codicon {copyUrlState === 'copied' ? 'codicon-check' : 'codicon-copy'}"></span>
          </button>
        </Tooltip>
      {/if}

      {#if showVarDropdown && varSuggestions.length > 0}
        <div class="url-var-dropdown" role="listbox">
          {#each varSuggestions as s, i}
            <!-- svelte-ignore a11y_no_static_element_interactions a11y_interactive_supports_focus -->
            <div
              class="url-var-item"
              class:selected={i === varSelectedIndex}
              role="option"
              tabindex="-1"
              aria-selected={i === varSelectedIndex}
              onmousedown={(e) => {
                e.preventDefault();
                selectVarSuggestion(s);
              }}
              onmouseenter={() => varSelectedIndex = i}
            >
              <span class="url-var-label">{s.label}</span>
              <span class="url-var-detail">{s.detail}</span>
            </div>
          {/each}
        </div>
      {/if}

      {#if showUrlDropdown && !showVarDropdown && urlSuggestions.length > 0}
        <div class="url-autocomplete-dropdown" role="listbox">
          {#each urlSuggestions as s, i}
            <!-- svelte-ignore a11y_no_static_element_interactions a11y_interactive_supports_focus -->
            <div
              class="url-autocomplete-item"
              class:selected={i === urlSelectedIndex}
              role="option"
              tabindex="-1"
              aria-selected={i === urlSelectedIndex}
              onmousedown={(e) => { e.preventDefault(); selectUrlSuggestion(s); }}
              onmouseenter={() => urlSelectedIndex = i}
            >
              <span class="url-method-badge" style="color: {getSuggestionBadge(s).color}">{getSuggestionBadge(s).label}</span>
              <span class="url-autocomplete-url">{s.url}</span>
              {#if s.name}
                <span class="url-autocomplete-name">{s.name}</span>
              {/if}
              <span class="url-autocomplete-source">{s.collectionName ?? 'History'}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>
    <ContextualHint hintId="env-vars" text={'Tip: Use {{variables}} for dynamic values from your environments'} align="left" />
  </div>

  {#if connectionMode === 'graphql-ws'}
    {#if isGqlSubActive}
      <button class="cancel-button" onclick={() => messageBus({ type: 'gqlSubUnsubscribe' } as any)}>
        Unsubscribe
      </button>
    {:else}
      <button class="send-button" onclick={() => messageBus({ type: 'gqlSubSubscribe', data: { url: resolveSocketUrl(request.url), headers: resolvedHeaderRows(), query: request.body.content || '', variables: request.body.graphqlVariables, operationName: request.body.graphqlOperationName } } as any)} disabled={!currentUrl.trim()}>
        Subscribe
      </button>
    {/if}
  {:else if connectionMode === 'websocket'}
    {#if isWsConnected}
      <button class="cancel-button" onclick={() => messageBus({ type: 'wsDisconnect' })}>
        Disconnect
      </button>
    {:else}
      <button class="send-button" onclick={() => messageBus({ type: 'wsConnect', data: { url: resolveSocketUrl(currentUrl), headers: resolvedHeaderRows(), autoReconnect: false, reconnectIntervalMs: 3000 } })} disabled={!currentUrl.trim()}>
        Connect
      </button>
    {/if}
  {:else if connectionMode === 'grpc'}
    {@const mType = grpcActiveMethodType()}
    {@const streaming = grpcIsStreaming()}
    {@const conn = grpcConnection()}
    {@const isStreamActive = streaming && conn?.state !== 'closed'}
    {#if isStreamActive}
      <!-- Only client and bidirectional streams take more messages; a server stream can only be cancelled -->
      {#if mType === 'client_streaming' || mType === 'streaming'}
        <button class="send-button" onclick={sendGrpcStreamMessage}>
          Send
        </button>
        <button class="send-button" style="margin-left: 0.308rem;" onclick={commitGrpcStream}>
          Commit
        </button>
        <button class="cancel-button" style="margin-left: 0.308rem;" onclick={handleCancel}>Cancel</button>
      {:else}
        <button class="cancel-button" onclick={handleCancel}>Cancel</button>
      {/if}
    {:else if loading}
      <button class="cancel-button" onclick={handleCancel}>Cancel</button>
    {:else}
      <!-- Wait for the schema: the method type decides whether Send and Commit appear once the call opens -->
      <button class="send-button" onclick={handleGrpcInvoke} disabled={!currentUrl.trim() || !request.grpc?.serviceName || !request.grpc?.methodName || grpcProtoStatus() === 'loading'}>
        {mType === 'server_streaming' ? 'Stream' : mType === 'client_streaming' ? 'Start Stream' : mType === 'streaming' ? 'Start Stream' : 'Invoke'}
      </button>
    {/if}
  {:else if connectionMode === 'sse'}
    {#if isSseConnected}
      <button class="cancel-button" onclick={() => messageBus({ type: 'sseDisconnect' })}>
        Disconnect
      </button>
    {:else}
      <button class="send-button" onclick={() => messageBus({ type: 'sseConnect', data: { url: resolveStreamUrl(currentUrl), headers: resolvedHeaderRows(), autoReconnect: true, withCredentials: false } })} disabled={!currentUrl.trim()}>
        Connect
      </button>
    {/if}
  {:else if loading}
    <Tooltip text={cancelTooltip}>
      <button
        class="cancel-button"
        onclick={handleCancel}
      >
        Cancel
      </button>
    </Tooltip>
  {:else}
    <div class="url-actions">
      <div class="send-button-wrapper">
        <Tooltip text={sendTooltip}>
          <button
            class="send-button"
            onclick={handleSend}
            disabled={!currentUrl.trim()}
          >
            Send
          </button>
        </Tooltip>
        <ContextualHint hintId="send-shortcut" text="Tip: Press Ctrl+Enter to send requests quickly" />
      </div>
      <Tooltip text="Show code">
        <button
          class="secondary-btn"
          onclick={handleShowCode}
          type="button"
          disabled={!currentUrl.trim()}
        >
          <i class="codicon codicon-code"></i>
          <span>Code</span>
        </button>
      </Tooltip>
      <div class="overflow-wrapper">
        <Tooltip text="More actions">
          <button
            class="overflow-btn"
            onclick={toggleSendMenu}
            type="button"
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={showSendMenu}
          >
            <i class="codicon codicon-ellipsis"></i>
          </button>
        </Tooltip>
        {#if showSendMenu}
          <!-- svelte-ignore a11y_interactive_supports_focus -->
          <div
            class="send-menu"
            onclick={(e) => e.stopPropagation()}
            onkeydown={(e) => { e.stopPropagation(); if (e.key === 'Escape') closeSendMenu(); }}
            role="menu"
          >
            {#if hostMenu}
              <button class="send-menu-item" onclick={handleOpenSearch} type="button">
                <i class="codicon codicon-search"></i>
                <span>{searchMenuLabel}</span>
              </button>
              <button class="send-menu-item" onclick={handleOpenBenchmark} type="button">
                <i class="codicon codicon-pulse"></i>
                <span>Benchmark</span>
              </button>
              <div class="send-menu-separator"></div>
              <div class="send-menu-heading">Environment</div>
              <button class="send-menu-item" class:selected={hostActiveEnvId === null} onclick={() => handleSelectEnvironment(null)} type="button" role="menuitemradio" aria-checked={hostActiveEnvId === null}>
                <span class="send-menu-check">{#if hostActiveEnvId === null}<i class="codicon codicon-check"></i>{/if}</span>
                <span>No Environment</span>
              </button>
              {#each hostEnvironments as env (env.id)}
                <button class="send-menu-item" class:selected={hostActiveEnvId === env.id} onclick={() => handleSelectEnvironment(env.id)} type="button" role="menuitemradio" aria-checked={hostActiveEnvId === env.id}>
                  <span class="send-menu-check">{#if hostActiveEnvId === env.id}<i class="codicon codicon-check"></i>{/if}</span>
                  {#if env.color}<span class="send-menu-dot" style="background: {env.color};"></span>{/if}
                  <span class="send-menu-label">{env.name}</span>
                </button>
              {/each}
              <button class="send-menu-item" onclick={handleManageEnvironments} type="button">
                <i class="codicon codicon-symbol-variable"></i>
                <span>Manage Environments</span>
              </button>
              <div class="send-menu-separator"></div>
              <div class="send-menu-heading">Cookie jar</div>
              {#each hostJars as jar (jar.id)}
                <button class="send-menu-item" class:selected={hostActiveJarId === jar.id} onclick={() => handleSelectJar(jar.id)} type="button" role="menuitemradio" aria-checked={hostActiveJarId === jar.id}>
                  <span class="send-menu-check">{#if hostActiveJarId === jar.id}<i class="codicon codicon-check"></i>{/if}</span>
                  <span class="send-menu-label">{jar.name}</span>
                </button>
              {/each}
              <button class="send-menu-item" onclick={handleManageCookies} type="button">
                <i class="codicon codicon-browser"></i>
                <span>Manage Cookies</span>
              </button>
              <div class="send-menu-separator"></div>
            {/if}
            <button class="send-menu-item" onclick={handleImportCurl} type="button">
              <i class="codicon codicon-terminal"></i>
              <span>Import cURL</span>
            </button>
            <div class="send-menu-separator"></div>
            <button class="send-menu-item danger" onclick={handleClearAll} type="button">
              <i class="codicon codicon-trash"></i>
              <span>Clear all</span>
            </button>
          </div>
        {/if}
      </div>
    </div>
  {/if}
  <CollectionSaveButton {collectionId} {collectionName} {collections} {onSaveToCollection} {onSaveRequest} {onRevertRequest} showBadge={false} />
</div>

{#if isLoading() && downloadProgress()}
  {@const dp = downloadProgress()!}
  <div class="url-progress-bar">
    {#if dp.total}
      <div class="url-progress-fill" style="width: {Math.min(100, (dp.loaded / dp.total) * 100)}%"></div>
    {:else}
      <div class="url-progress-fill url-indeterminate"></div>
    {/if}
  </div>
{/if}

{#if validationError || urlSuggestion}
  <div class="url-feedback">
    {#if validationError}
      <span class="error-message">{validationError}</span>
    {/if}
    {#if urlSuggestion && !validationError}
      <button class="suggestion-btn" onclick={applySuggestion}>
        Did you mean <strong>{urlSuggestion}</strong>?
      </button>
    {/if}
  </div>
{/if}
{#if unresolvedVars.length > 0 && !validationError}
  <div class="url-feedback">
    <span class="warning-message">
      <span class="codicon codicon-warning"></span>
      Unresolved variable{unresolvedVars.length > 1 ? 's' : ''}: {unresolvedVars.map(v => `{{${v}}}`).join(', ')}
    </span>
  </div>
{/if}

<CodegenPanel request={codegenRequest} visible={showCodegenPanel} onclose={() => showCodegenPanel = false} />

<PromptCollectionDialog
  open={promptDialogOpen}
  keys={pendingPromptKeys}
  onsubmit={(values) => {
    promptDialogOpen = false;
    pendingPromptResolve?.(values);
    pendingPromptResolve = null;
  }}
  oncancel={() => {
    promptDialogOpen = false;
    pendingPromptResolve?.(null);
    pendingPromptResolve = null;
  }}
/>

<ConfirmDialog
  open={showClearConfirm}
  title="Clear request"
  message="This will reset the method, URL, headers, body, and all other fields to their defaults. This cannot be undone."
  confirmLabel="Clear"
  variant="danger"
  onconfirm={confirmClearAll}
  oncancel={() => showClearConfirm = false}
/>

{#if showCurlImport}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="dialog-backdrop" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) showCurlImport = false; }} onkeydown={handleCurlKeydown}>
    <div class="dialog curl-import-dialog" role="dialog" aria-modal="true" aria-labelledby="curl-dialog-title">
      <div class="dialog-header">
        <span class="dialog-icon info codicon codicon-terminal"></span>
        <h3 id="curl-dialog-title">Import cURL</h3>
      </div>
      <p class="dialog-message">Paste a cURL command below to populate the current request.</p>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea
        class="curl-textarea"
        placeholder="curl https://example.com -H 'Content-Type: application/json'"
        bind:value={curlInput}
        autofocus
        onkeydown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); confirmImportCurl(); } }}
      ></textarea>
      {#if curlError}
        <p class="curl-error">{curlError}</p>
      {/if}
      <div class="dialog-actions">
        <button class="btn btn-secondary" onclick={() => showCurlImport = false}>Cancel</button>
        <button class="btn btn-primary info" onclick={confirmImportCurl} disabled={!curlInput.trim()}>Import</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .url-bar {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    padding: 0.923rem 2.462rem 0.923rem 0.923rem;
    background: var(--hf-editor-background);
    border-bottom: 1px solid var(--hf-panel-border);
  }

  .url-bar-unified {
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 0;
    border: 1px solid var(--hf-input-border);
    border-radius: 0.462rem;
    background: var(--hf-input-background);
    transition: border-color 0.15s;
    position: relative;
  }

  .url-bar-unified:focus-within {
    border-color: var(--hf-focusBorder);
  }

  .url-bar-unified.invalid {
    border-color: var(--hf-inputValidation-errorBorder, #f44336);
  }

  .url-progress-bar {
    height: 0.154rem;
    background: var(--hf-panel-border);
    overflow: hidden;
  }

  .url-progress-fill {
    height: 100%;
    background: linear-gradient(90deg, var(--hf-focusBorder), #a06ef5, #e06cad, var(--hf-focusBorder));
    background-size: 200% 100%;
    transition: width 0.15s ease;
  }

  .url-progress-fill.url-indeterminate {
    width: 30%;
    animation: url-slide 1.2s ease-in-out infinite;
  }

  @keyframes url-slide {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(433%); }
  }

  @media (prefers-reduced-motion: reduce) {
    .url-progress-fill {
      background: var(--hf-focusBorder);
      transition: none;
    }

    .url-progress-fill.url-indeterminate {
      width: 100%;
      animation: none;
    }
  }

  .method-dropdown-wrapper {
    position: relative;
  }

  .mode-badge {
    flex-shrink: 0;
    padding: 0.462rem 0.923rem;
    font-size: 0.846rem;
    font-weight: 700;
    letter-spacing: 0.5px;
    border-right: 1px solid var(--hf-input-border);
    border-radius: 0.385rem 0 0 0.385rem;
    user-select: none;
  }

  .ws-badge  { color: #6b8cff; }
  .gql-badge { color: #e535ab; }
  .sse-badge { color: #f0a500; }
  .grpc-badge { color: #4caf80; }

  .method-select {
    display: flex;
    align-items: center;
    gap: 0.308rem;
    padding: 0.615rem 0.923rem;
    border-radius: 0.385rem 0 0 0.385rem;
    background: transparent;
    color: var(--method-color, var(--hf-dropdown-foreground));
    border: none;
    border-right: 1px solid var(--hf-input-border);
    min-width: 7.692rem;
    cursor: pointer;
    font-weight: 600;
    font-size: 1rem;
  }

  .method-select:hover {
    background: var(--hf-list-hoverBackground);
  }

  .method-select:focus {
    outline: none;
  }

  .method-chevron {
    margin-left: auto;
    transition: transform 0.15s;
    opacity: 0.7;
    flex-shrink: 0;
  }

  .method-chevron.open {
    transform: rotate(180deg);
  }

  .method-dropdown {
    position: absolute;
    top: 100%;
    left: 0;
    z-index: 1000;
    min-width: 100%;
    margin-top: 0.154rem;
    background: var(--hf-dropdown-background);
    border: 1px solid var(--hf-dropdown-border, var(--hf-focusBorder));
    border-radius: 0.308rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    overflow: hidden;
  }

  .method-option {
    display: block;
    width: 100%;
    padding: 0.462rem 0.923rem;
    background: transparent;
    border: none;
    cursor: pointer;
    font-weight: 600;
    font-size: 1rem;
    text-align: left;
  }

  .method-option:hover,
  .method-option.selected {
    background: var(--hf-list-hoverBackground);
  }

  .method-separator {
    height: 0.077rem;
    background: var(--hf-panel-border);
    margin: 0.154rem 0;
  }

  .method-option-row {
    display: flex;
    align-items: center;
  }

  .method-option-row .method-option {
    flex: 1;
  }

  .method-remove {
    background: none;
    border: none;
    cursor: pointer;
    color: var(--hf-descriptionForeground);
    font-size: 1.077rem;
    padding: 0.308rem 0.615rem;
    line-height: 1;
    flex-shrink: 0;
  }

  .method-remove:hover {
    color: var(--hf-errorForeground);
  }

  .method-add-custom {
    color: var(--hf-textLink-foreground) !important;
    font-weight: 600;
    font-style: italic;
  }

  .method-custom-input-row {
    display: flex;
    padding: 0.308rem 0.615rem;
    gap: 0.308rem;
  }

  .method-custom-input {
    flex: 1;
    padding: 0.308rem 0.615rem;
    border-radius: 0.231rem;
    background: var(--hf-input-background);
    color: var(--hf-input-foreground);
    border: 1px solid var(--hf-input-border);
    font-size: 0.923rem;
    font-weight: 600;
    text-transform: uppercase;
    min-width: 0;
  }

  .method-custom-input:focus {
    outline: none;
    border-color: var(--hf-focusBorder);
  }

  .method-custom-confirm {
    padding: 0.308rem 0.615rem;
    border-radius: 0.231rem;
    background: var(--hf-button-background);
    color: var(--hf-button-foreground);
    border: none;
    cursor: pointer;
    font-size: 0.923rem;
    font-weight: 600;
  }

  .method-custom-confirm:hover {
    background: var(--hf-button-hoverBackground);
  }

  .url-input-wrapper {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 0.462rem;
    min-width: 0;
    position: relative;
  }

  .url-input {
    flex: 1;
    padding: 0.615rem 0.615rem 0.615rem 0.923rem;
    min-width: 0;
    border-radius: 0 0.385rem 0.385rem 0;
    background: transparent;
    color: var(--hf-input-foreground);
    border: none;
    font-size: 1rem;
  }

  .url-input:focus {
    outline: none;
  }

  .url-input::placeholder {
    color: var(--hf-input-placeholderForeground);
  }

  .url-actions {
    display: flex;
    align-items: center;
    gap: 0.462rem;
    flex-shrink: 0;
  }

  .secondary-btn,
  .overflow-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.462rem;
    height: 2.462rem;
    padding: 0 0.923rem;
    background: var(--hf-button-secondaryBackground);
    color: var(--hf-button-secondaryForeground);
    border: 1px solid var(--hf-input-border, var(--hf-panel-border));
    border-radius: 0.462rem;
    cursor: pointer;
    font-size: 0.923rem;
    white-space: nowrap;
    transition: background 0.15s, border-color 0.15s;
  }

  .overflow-btn {
    width: 2.462rem;
    padding: 0;
  }

  .secondary-btn:hover:not(:disabled),
  .overflow-btn:hover:not(:disabled) {
    background: var(--hf-button-secondaryHoverBackground, var(--hf-list-hoverBackground));
    border-color: var(--hf-focusBorder);
  }

  .secondary-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .secondary-btn .codicon,
  .overflow-btn .codicon {
    font-size: 1.077rem;
  }

  .overflow-wrapper {
    position: relative;
  }

  .send-button {
    padding: 0.615rem 2.154rem;
    border-radius: 0.462rem;
    background: var(--hf-button-background);
    color: var(--hf-button-foreground);
    border: none;
    cursor: pointer;
    font-weight: 600;
    font-size: 1rem;
    transition: background 0.15s;
    white-space: nowrap;
  }

  .send-button:hover:not(:disabled) {
    background: var(--hf-button-hoverBackground);
  }

  .send-button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .send-button-wrapper {
    position: relative;
  }

  .send-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    min-width: 13.846rem;
    max-width: 20rem;
    max-height: 70vh;
    overflow-y: auto;
    background: var(--hf-menu-background, var(--hf-dropdown-background));
    border: 1px solid var(--hf-menu-border, var(--hf-dropdown-border, var(--hf-panel-border)));
    border-radius: 0.462rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    z-index: 1000;
    overflow: hidden;
    padding: 0.308rem 0;
  }

  .send-menu-item {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    width: 100%;
    padding: 0.462rem 0.923rem;
    background: transparent;
    border: none;
    color: var(--hf-menu-foreground, var(--hf-foreground));
    font-size: 0.923rem;
    cursor: pointer;
    text-align: left;
    transition: background 0.1s;
  }

  .send-menu-item:hover:not(:disabled) {
    background: var(--hf-menu-selectionBackground, var(--hf-list-hoverBackground));
    color: var(--hf-menu-selectionForeground, var(--hf-foreground));
  }

  .send-menu-item:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .send-menu-item .codicon {
    font-size: 1.077rem;
    opacity: 0.8;
    flex-shrink: 0;
  }

  .send-menu-item.danger:hover:not(:disabled) {
    color: var(--hf-errorForeground, #f44336);
  }

  .send-menu-separator {
    height: 0.077rem;
    background: var(--hf-panel-border);
    margin: 0.308rem 0;
  }

  .send-menu-heading {
    padding: 0.308rem 0.923rem 0.154rem;
    font-size: 0.769rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--hf-descriptionForeground);
  }

  .send-menu-item.selected {
    font-weight: 500;
  }

  .send-menu-check {
    width: 1.077rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .send-menu-dot {
    width: 0.615rem;
    height: 0.615rem;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .send-menu-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cancel-button {
    padding: 0.615rem 1.846rem;
    border-radius: 0.462rem;
    height: 2.462rem;
    box-sizing: border-box;
    background: var(--hf-button-secondaryBackground);
    color: var(--hf-button-secondaryForeground);
    border: 1px solid var(--hf-errorForeground);
    cursor: pointer;
    font-weight: 600;
    font-size: 1rem;
    transition: background 0.15s;
    white-space: nowrap;
  }

  .cancel-button:hover {
    background: var(--hf-inputValidation-errorBackground, rgba(255, 0, 0, 0.1));
  }

  .url-feedback {
    padding: 0.308rem 0.923rem 0.615rem;
    background: var(--hf-editor-background);
  }

  .error-message {
    color: var(--hf-errorForeground, #f44336);
    font-size: 0.923rem;
  }

  .suggestion-btn {
    background: transparent;
    border: none;
    color: var(--hf-textLink-foreground);
    font-size: 0.923rem;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
  }

  .suggestion-btn:hover {
    color: var(--hf-textLink-activeForeground);
  }

  .suggestion-btn strong {
    font-weight: 600;
  }

  .warning-message {
    color: var(--hf-editorWarning-foreground, #cca700);
    font-size: 0.923rem;
    display: flex;
    align-items: center;
    gap: 0.308rem;
  }

  .copy-url-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.308rem;
    margin-right: 0.462rem;
    background: transparent;
    border: none;
    color: var(--hf-descriptionForeground);
    cursor: pointer;
    border-radius: 0.231rem;
    opacity: var(--hf-icon-opacity);
    transition: opacity 0.15s, color 0.15s;
    flex-shrink: 0;
  }

  .copy-url-btn:hover,
  .copy-url-btn:focus-visible,
  .copy-url-btn.copied {
    opacity: var(--hf-icon-opacity-hover);
  }

  .copy-url-btn:hover {
    color: var(--hf-foreground);
    background: var(--hf-list-hoverBackground);
  }

  .copy-url-btn .codicon {
    font-size: 1.231rem;
  }

  .copy-url-btn.copied .codicon {
    color: var(--hf-testing-iconPassed, #73c991);
  }


  .url-var-dropdown {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    z-index: 1000;
    max-height: 13.846rem;
    overflow-y: auto;
    background: var(--hf-dropdown-background);
    border: 1px solid var(--hf-dropdown-border, var(--hf-focusBorder));
    border-radius: 0.308rem;
    margin-top: 0.154rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
  }

  .url-var-item {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    padding: 0.385rem 0.615rem;
    font-size: 0.923rem;
    font-family: var(--hf-editor-font-family), monospace;
    color: var(--hf-dropdown-foreground);
    cursor: pointer;
  }

  .url-var-item:hover,
  .url-var-item.selected {
    background: var(--hf-list-hoverBackground);
  }

  .url-var-item.selected {
    color: var(--hf-list-activeSelectionForeground);
  }

  .url-var-label {
    flex-shrink: 0;
    font-weight: 600;
  }

  .url-var-detail {
    color: var(--hf-descriptionForeground);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.846rem;
  }

  .url-var-dropdown::-webkit-scrollbar {
    width: 8px;
  }

  .url-var-dropdown::-webkit-scrollbar-thumb {
    background: var(--hf-scrollbarSlider-background);
    border-radius: 0.308rem;
  }

  .url-var-dropdown::-webkit-scrollbar-thumb:hover {
    background: var(--hf-scrollbarSlider-hoverBackground);
  }

  /* URL autocomplete dropdown */
  .url-autocomplete-dropdown {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    z-index: 1000;
    max-height: 18.462rem;
    overflow-y: auto;
    background: var(--hf-dropdown-background);
    border: 1px solid var(--hf-dropdown-border, var(--hf-focusBorder));
    border-radius: 0.308rem;
    margin-top: 0.154rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
  }

  .url-autocomplete-item {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    padding: 0.462rem 0.615rem;
    font-size: 0.923rem;
    font-family: var(--hf-editor-font-family), monospace;
    color: var(--hf-dropdown-foreground);
    cursor: pointer;
    overflow: hidden;
  }

  .url-autocomplete-item:hover,
  .url-autocomplete-item.selected {
    background: var(--hf-list-hoverBackground);
  }

  .url-autocomplete-item.selected {
    color: var(--hf-list-activeSelectionForeground);
  }

  .url-method-badge {
    flex-shrink: 0;
    font-weight: 700;
    font-size: 0.769rem;
    min-width: 3.231rem;
    text-align: center;
  }

  .url-autocomplete-url {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .url-autocomplete-name {
    flex-shrink: 0;
    color: var(--hf-descriptionForeground);
    font-size: 0.846rem;
    max-width: 11.538rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .url-autocomplete-source {
    flex-shrink: 0;
    font-size: 0.769rem;
    padding: 0.077rem 0.308rem;
    border-radius: 0.231rem;
    background: var(--hf-badge-background, rgba(255, 255, 255, 0.1));
    color: var(--hf-badge-foreground);
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }

  .url-autocomplete-dropdown::-webkit-scrollbar {
    width: 8px;
  }

  .url-autocomplete-dropdown::-webkit-scrollbar-thumb {
    background: var(--hf-scrollbarSlider-background);
    border-radius: 0.308rem;
  }

  .url-autocomplete-dropdown::-webkit-scrollbar-thumb:hover {
    background: var(--hf-scrollbarSlider-hoverBackground);
  }

  /* cURL import dialog */
  .dialog-backdrop {
    position: fixed;
    inset: 0;
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.5);
  }

  .dialog {
    min-width: 23.077rem;
    max-width: 40rem;
    background: var(--hf-editorWidget-background, var(--hf-menu-background));
    border: 1px solid var(--hf-editorWidget-border, var(--hf-panel-border));
    border-radius: 0.462rem;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.4);
    padding: 1.231rem 1.538rem;
    animation: curlDialogIn 0.15s ease-out;
  }

  @keyframes curlDialogIn {
    from { opacity: 0; transform: scale(0.95); }
    to { opacity: 1; transform: scale(1); }
  }

  .dialog-header {
    display: flex;
    align-items: center;
    gap: 0.615rem;
    margin-bottom: 0.615rem;
  }

  .dialog-header h3 {
    margin: 0;
    font-size: 1.077rem;
    font-weight: 600;
    color: var(--hf-foreground);
  }

  .dialog-icon {
    font-size: 1.385rem;
  }

  .dialog-icon.info {
    color: var(--hf-editorInfo-foreground, #3794ff);
  }

  .dialog-message {
    margin: 0 0 0.923rem;
    font-size: 1rem;
    color: var(--hf-descriptionForeground);
    line-height: 1.5;
  }

  .curl-textarea {
    width: 100%;
    min-height: 7.692rem;
    max-height: 15.385rem;
    padding: 0.615rem 0.769rem;
    background: var(--hf-input-background);
    color: var(--hf-input-foreground);
    border: 1px solid var(--hf-input-border);
    border-radius: 0.308rem;
    font-family: var(--hf-editor-font-family, monospace);
    font-size: 0.923rem;
    line-height: 1.5;
    resize: vertical;
    outline: none;
    box-sizing: border-box;
  }

  .curl-textarea:focus {
    border-color: var(--hf-focusBorder);
  }

  .curl-error {
    margin: 0.615rem 0 0;
    font-size: 0.923rem;
    color: var(--hf-errorForeground);
    line-height: 1.4;
  }

  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.615rem;
    margin-top: 0.923rem;
  }

  .btn {
    padding: 0.462rem 1.077rem;
    font-size: 1rem;
    border-radius: 0.308rem;
    border: none;
    cursor: pointer;
    font-weight: 600;
  }

  .btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn-secondary {
    background: transparent;
    color: var(--hf-foreground);
    border: 1px solid var(--hf-button-secondaryBackground, var(--hf-panel-border));
  }

  .btn-secondary:hover {
    background: var(--hf-button-secondaryHoverBackground, rgba(90, 93, 94, 0.31));
  }

  .btn-primary.info {
    background: var(--hf-button-background);
    color: var(--hf-button-foreground);
  }

  .btn-primary.info:hover:not(:disabled) {
    background: var(--hf-button-hoverBackground);
  }
</style>
