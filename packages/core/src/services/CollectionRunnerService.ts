import { executeRequest } from './HttpClient';
import { evaluateAssertions } from './AssertionEngine';
import { ScriptEngine } from './ScriptEngine';
import type { CookieContext } from './ScriptEngine';
import { OAuthService } from './OAuthService';
import { resolveScriptsForRequest } from './ScriptInheritanceService';
import { resolveAssertionsForRequest } from './AssertionInheritanceService';
import { resolveDynamicVariable } from '../utils/dynamic-variables';
import { splitSetCookieHeader } from '../utils/set-cookie';
import { findHeaderKey, hasHeader } from '../utils/headers';
import type {
  SavedRequest,
  EnvironmentsData,
  CollectionRunConfig,
  CollectionRunRequestResult,
  CollectionRunResult,
  EnvironmentVariable,
  Collection,
  ScriptLogEntry,
  ScriptTestResult,
  DataRow,
} from '../types';

const NON_HTTP_MODE_LABELS: Record<string, string> = {
  grpc: 'gRPC',
  websocket: 'WebSocket',
  sse: 'SSE',
  'graphql-ws': 'GraphQL subscription',
};

/**
 * Returns a human-readable reason when the collection runner cannot execute a request
 * (non-HTTP protocols such as gRPC, WebSocket, SSE), or null when it is runnable.
 */
export function runnerSkipReason(request: Pick<SavedRequest, 'connectionMode'>): string | null {
  const mode = request.connectionMode;
  if (!mode || mode === 'http') return null;
  const label = NON_HTTP_MODE_LABELS[mode] || mode;
  return `Skipped: ${label} requests are not supported by the collection runner`;
}

export class CollectionRunnerService {
  private abortController: AbortController | null = null;
  private scriptEngine = new ScriptEngine();
  private _collectionVariables: EnvironmentVariable[] = [];
  private _envFileVariables: EnvironmentVariable[] = [];
  private oauthService = new OAuthService();
  private cookieContext?: CookieContext;

  /** Attach a cookie context so runner scripts can use nt.cookies.* methods and HTTP-level cookies are auto-managed. */
  setCookieContext(ctx: CookieContext): void {
    this.cookieContext = ctx;
    this.scriptEngine.setCookieContext(ctx);
  }

  async runCollection(
    requests: SavedRequest[],
    config: CollectionRunConfig,
    collectionName: string,
    envData: EnvironmentsData,
    onProgress: (progress: { current: number; total: number; requestName: string }) => void,
    onRequestComplete: (result: CollectionRunRequestResult) => void,
    collection?: Collection | null,
    collectionVariables?: EnvironmentVariable[],
    dataRows?: DataRow[],
    envFileVariables?: EnvironmentVariable[],
  ): Promise<CollectionRunResult> {
    const startedAt = new Date().toISOString();
    this.abortController = new AbortController();
    this._collectionVariables = collectionVariables || [];
    this._envFileVariables = envFileVariables || [];
    const results: CollectionRunRequestResult[] = [];
    let stoppedEarly = false;
    const responseContext: Map<string, any> = new Map();

    // Data-driven iteration: if data rows provided, iterate over them
    const iterations = dataRows && dataRows.length > 0 ? dataRows : [undefined];
    const iterationLimit = dataRows && dataRows.length > 0
      ? Math.min(config.iterations && config.iterations > 0 ? config.iterations : dataRows.length, dataRows.length)
      : (config.iterations && config.iterations > 0 ? config.iterations : 1);

    // Build name-to-index and id-to-index lookup maps
    const nameToIndex = new Map<string, number>();
    const idToIndex = new Map<string, number>();
    const requestNameToId = new Map<string, string>();
    for (let i = 0; i < requests.length; i++) {
      nameToIndex.set(requests[i].name, i);
      idToIndex.set(requests[i].id, i);
      requestNameToId.set(requests[i].name, requests[i].id);
    }

    for (let iterIdx = 0; iterIdx < iterationLimit; iterIdx++) {
      if (this.abortController?.signal.aborted) {
        stoppedEarly = true;
        break;
      }

      const currentDataRow = iterations[iterIdx];

      // Clone envData per iteration to prevent cross-iteration pollution
      const iterEnvData: EnvironmentsData = currentDataRow
        ? JSON.parse(JSON.stringify(envData))
        : envData;

      // Inject data row values as global variables (overridden by active env)
      if (currentDataRow) {
        if (!iterEnvData.globalVariables) iterEnvData.globalVariables = [];
        for (const [key, value] of Object.entries(currentDataRow)) {
          const existing = iterEnvData.globalVariables.find(v => v.key === key);
          if (existing) {
            existing.value = value;
          } else {
            iterEnvData.globalVariables.push({ key, value, enabled: true });
          }
        }
      }

    if (config.parallel) {
      // Parallel execution: run all requests concurrently (no flow control, no stop-on-failure)
      const promises = requests.map(async (request, idx) => {
        if (this.abortController?.signal.aborted) return;
        onProgress({ current: idx + 1, total: requests.length, requestName: request.name });
        const skipReason = runnerSkipReason(request);
        if (skipReason) {
          const skippedResult = this.makeSkippedResult(request, skipReason, currentDataRow, iterIdx);
          results.push(skippedResult);
          onRequestComplete(skippedResult);
          return;
        }
        try {
          const result = await this.executeSingleRequest(request, iterEnvData, responseContext, requestNameToId, config, undefined, collection);
          if (currentDataRow) {
            result.iterationIndex = iterIdx;
            result.iterationData = currentDataRow;
          }
          results.push(result);
          onRequestComplete(result);
        } catch (error) {
          const errorResult: CollectionRunRequestResult = {
            requestId: request.id,
            requestName: request.name,
            method: request.method,
            url: request.url,
            status: 0,
            statusText: 'Error',
            duration: 0,
            size: 0,
            passed: false,
            error: (error as Error).message,
            ...(currentDataRow ? { iterationIndex: iterIdx, iterationData: currentDataRow } : {}),
          };
          results.push(errorResult);
          onRequestComplete(errorResult);
        }
      });
      await Promise.allSettled(promises);
    } else {

    const MAX_ITERATIONS = requests.length * 3;
    let iterationCount = 0;
    let currentIndex = 0;
    const visitCounts = new Map<number, number>();

    while (currentIndex < requests.length && iterationCount < MAX_ITERATIONS) {
      iterationCount++;

      // Detect loops: track how many times each request index has been visited
      const visits = (visitCounts.get(currentIndex) || 0) + 1;
      visitCounts.set(currentIndex, visits);
      if (visits >= 3) {
        console.warn('[Nouto] Collection runner detected infinite loop at request:', requests[currentIndex].name);
        stoppedEarly = true;
        break;
      }

      if (this.abortController?.signal.aborted) {
        stoppedEarly = true;
        break;
      }

      const request = requests[currentIndex];
      onProgress({ current: results.length + 1, total: requests.length, requestName: request.name });

      const skipReason = runnerSkipReason(request);
      if (skipReason) {
        const skippedResult = this.makeSkippedResult(request, skipReason, currentDataRow, iterIdx);
        results.push(skippedResult);
        onRequestComplete(skippedResult);
        currentIndex++;
        continue;
      }

      try {
        // Resolve scripts
        const scriptLogs: ScriptLogEntry[] = [];
        const scriptTestResults: ScriptTestResult[] = [];
        let nextRequestTarget: string | undefined;

        // Get env data for scripts
        const envScriptData = this.getEnvDataForScripts(iterEnvData);

        // Resolve inherited + request-level scripts
        let preScripts: { source: string; level: string }[] = [];
        let postScripts: { source: string; level: string }[] = [];

        if (collection) {
          const resolved = resolveScriptsForRequest(collection, request.id);
          preScripts = resolved.preRequestScripts;
          postScripts = resolved.postResponseScripts;
        }

        // Add request-level scripts
        if (request.scripts?.preRequest?.trim()) {
          preScripts.push({ source: request.scripts.preRequest, level: request.name });
        }
        if (request.scripts?.postResponse?.trim()) {
          postScripts.push({ source: request.scripts.postResponse, level: request.name });
        }

        // Build request context for scripts
        const requestHeaders: Record<string, string> = {};
        for (const h of request.headers || []) {
          if (h.enabled && h.key) {
            requestHeaders[h.key] = h.value;
          }
        }

        const scriptRequestContext = {
          url: this.substituteVariables(request.url, iterEnvData, responseContext, requestNameToId),
          method: request.method,
          headers: { ...requestHeaders },
          body: request.body?.content || null,
        };

        // Run pre-request scripts
        const scriptInfo = {
          requestName: request.name,
          collectionName,
          currentIteration: iterIdx,
          totalIterations: iterationLimit,
        };
        let modifiedConfig: any = null;
        for (const { source } of preScripts) {
          const preResult = await this.scriptEngine.executePreRequestScript(source, scriptRequestContext, envScriptData, scriptInfo);
          scriptLogs.push(...preResult.logs);
          scriptTestResults.push(...preResult.testResults);

          // Apply variable changes
          for (const { key, value, scope } of preResult.variablesToSet) {
            this.applyVariableChange(iterEnvData, key, value, scope);
            envScriptData.variables[key] = value;
          }

          if (preResult.modifiedRequest) {
            modifiedConfig = preResult.modifiedRequest;
            if (modifiedConfig.url) scriptRequestContext.url = modifiedConfig.url;
            if (modifiedConfig.method) scriptRequestContext.method = modifiedConfig.method;
            if (modifiedConfig.headers) Object.assign(scriptRequestContext.headers, modifiedConfig.headers);
          }

          if (preResult.nextRequest) {
            nextRequestTarget = preResult.nextRequest;
          }

          if (!preResult.success) break;
        }

        // Execute the HTTP request with substituted values (scripts may have modified them)
        const result = await this.executeSingleRequest(request, iterEnvData, responseContext, requestNameToId, config, modifiedConfig, collection);

        // Store response for chaining (with full response data)
        responseContext.set(request.id, result);

        // Run post-response scripts
        if (postScripts.length > 0 && result.status > 0) {
          const responseBody = result.responseData;
          const responseHeaders = result.responseHeaders || {};

          const responseCtx = {
            status: result.status,
            statusText: result.statusText,
            headers: responseHeaders,
            body: responseBody,
            duration: result.duration,
          };

          for (const { source } of postScripts) {
            const postResult = await this.scriptEngine.executePostResponseScript(source, scriptRequestContext, responseCtx, envScriptData, scriptInfo);
            scriptLogs.push(...postResult.logs);
            scriptTestResults.push(...postResult.testResults);

            // Apply variable changes
            for (const { key, value, scope } of postResult.variablesToSet) {
              this.applyVariableChange(iterEnvData, key, value, scope);
              envScriptData.variables[key] = value;
            }

            if (postResult.nextRequest) {
              nextRequestTarget = postResult.nextRequest;
            }

            if (!postResult.success) break;
          }
        }

        // Attach script logs and test results to the result
        if (scriptLogs.length > 0) result.scriptLogs = scriptLogs;
        if (scriptTestResults.length > 0) result.scriptTestResults = scriptTestResults;

        // If script tests failed, mark the result as failed
        if (scriptTestResults.some(t => !t.passed)) {
          result.passed = false;
        }

        // Attach iteration data if running data-driven
        if (currentDataRow) {
          result.iterationIndex = iterIdx;
          result.iterationData = currentDataRow;
        }

        results.push(result);
        onRequestComplete(result);

        if (config.stopOnFailure && !result.passed) {
          stoppedEarly = true;
          break;
        }

        // Handle flow control via setNextRequest
        if (nextRequestTarget) {
          const targetByName = nameToIndex.get(nextRequestTarget);
          const targetById = idToIndex.get(nextRequestTarget);
          const targetIndex = targetByName ?? targetById;

          if (targetIndex !== undefined) {
            currentIndex = targetIndex;
          } else {
            // Unknown target - continue to next
            currentIndex++;
          }
        } else {
          currentIndex++;
        }
      } catch (error) {
        if (this.abortController?.signal.aborted) {
          stoppedEarly = true;
          break;
        }

        const errorResult: CollectionRunRequestResult = {
          requestId: request.id,
          requestName: request.name,
          method: request.method,
          url: request.url,
          status: 0,
          statusText: 'Error',
          duration: 0,
          size: 0,
          passed: false,
          error: (error as Error).message,
          ...(currentDataRow ? { iterationIndex: iterIdx, iterationData: currentDataRow } : {}),
        };
        results.push(errorResult);
        onRequestComplete(errorResult);

        if (config.stopOnFailure) {
          stoppedEarly = true;
          break;
        }

        currentIndex++;
      }

      // Delay between requests
      if (config.delayMs > 0 && currentIndex < requests.length && !this.abortController?.signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, config.delayMs));
      }
    }

    // If we hit the iteration limit, mark as stopped early
    if (iterationCount >= MAX_ITERATIONS) {
      stoppedEarly = true;
    }

    } // end else (sequential)

    // Break out of data iteration if stopped early
    if (stoppedEarly) break;

    } // end data iteration for loop

    const completedAt = new Date().toISOString();
    const passedRequests = results.filter(r => r.passed && !r.skipped).length;
    const failedRequests = results.filter(r => !r.passed && !r.skipped).length;
    const explicitlySkipped = results.filter(r => r.skipped).length;
    const skippedRequests = explicitlySkipped + Math.max(0, (iterationLimit * requests.length) - results.length);
    const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);

    this.abortController = null;

    return {
      collectionId: config.collectionId,
      collectionName,
      startedAt,
      completedAt,
      totalRequests: iterationLimit * requests.length,
      passedRequests,
      failedRequests,
      skippedRequests,
      totalDuration,
      results,
      stoppedEarly,
      ...(dataRows && dataRows.length > 0 ? { dataRowCount: dataRows.length } : {}),
    };
  }

  private makeSkippedResult(
    request: SavedRequest,
    reason: string,
    currentDataRow: DataRow | undefined,
    iterIdx: number,
  ): CollectionRunRequestResult {
    return {
      requestId: request.id,
      requestName: request.name,
      method: request.method,
      url: request.url,
      status: 0,
      statusText: 'Skipped',
      duration: 0,
      size: 0,
      passed: false,
      skipped: true,
      error: reason,
      ...(currentDataRow ? { iterationIndex: iterIdx, iterationData: currentDataRow } : {}),
    };
  }

  cancel(): void {
    const controller = this.abortController;
    if (controller) {
      controller.abort();
    }
    this.abortController = null;
  }

  private getEnvDataForScripts(envData: EnvironmentsData): { variables: Record<string, string>; globals: Record<string, string> } {
    const variables: Record<string, string> = {};
    const globals: Record<string, string> = {};
    const activeEnv = envData.environments.find(e => e.id === envData.activeId);
    if (activeEnv) {
      for (const v of activeEnv.variables) {
        if (v.enabled) variables[v.key] = v.value;
      }
    }
    for (const v of (envData.globalVariables || [])) {
      if (v.enabled) globals[v.key] = v.value;
    }
    return { variables, globals };
  }

  private applyVariableChange(envData: EnvironmentsData, key: string, value: string, scope: 'environment' | 'global'): void {
    if (scope === 'global') {
      if (!envData.globalVariables) envData.globalVariables = [];
      const existing = envData.globalVariables.find(v => v.key === key);
      if (existing) {
        existing.value = value;
      } else {
        envData.globalVariables.push({ key, value, enabled: true });
      }
    } else {
      const activeEnv = envData.environments.find(e => e.id === envData.activeId);
      if (activeEnv) {
        const existing = activeEnv.variables.find(v => v.key === key);
        if (existing) {
          existing.value = value;
        } else {
          activeEnv.variables.push({ key, value, enabled: true });
        }
      }
    }
  }

  private async executeSingleRequest(
    request: SavedRequest,
    envData: EnvironmentsData,
    responseContext: Map<string, any>,
    requestNameToId: Map<string, string>,
    runConfig: CollectionRunConfig,
    modifiedConfig?: any,
    collection?: Collection | null,
  ): Promise<CollectionRunRequestResult> {
    const startTime = Date.now();

    // Build resolved URL with variable substitution
    let url = modifiedConfig?.url || this.substituteVariables(request.url, envData, responseContext, requestNameToId);
    // Auto-prepend http:// if no protocol specified (matches Postman/Insomnia behavior;
    // servers requiring HTTPS will redirect via 301/302)
    if (url && !/^[\w+.-]+:\/\//.test(url)) {
      url = 'http://' + url;
    }

    // Build headers
    const headers: Record<string, string> = {};
    for (const h of request.headers || []) {
      if (h.enabled && h.key) {
        headers[this.substituteVariables(h.key, envData, responseContext, requestNameToId)] =
          this.substituteVariables(h.value, envData, responseContext, requestNameToId);
      }
    }

    // Apply modified headers from scripts
    if (modifiedConfig?.headers) {
      Object.assign(headers, modifiedConfig.headers);
    }

    // Build params
    const params: Record<string, string> = {};
    for (const p of request.params || []) {
      if (p.enabled && p.key) {
        params[this.substituteVariables(p.key, envData, responseContext, requestNameToId)] =
          this.substituteVariables(p.value, envData, responseContext, requestNameToId);
      }
    }

    const method = modifiedConfig?.method || request.method || 'GET';

    // Build request config
    const config: any = {
      method,
      url,
      headers,
      params,
      timeout: request.timeout || runConfig.timeoutMs || 30000,
      signal: this.abortController?.signal,
    };

    // Handle body
    if (request.body && request.body.type !== 'none' && ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) {
      if (modifiedConfig?.body !== undefined) {
        config.data = modifiedConfig.body;
      } else {
        const content = this.substituteVariables(request.body.content || '', envData, responseContext, requestNameToId);

        if (request.body.type === 'json' && content) {
          try {
            config.data = JSON.parse(content);
            if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/json';
          } catch {
            config.data = content;
            if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'text/plain';
          }
        } else if (request.body.type === 'text' && content) {
          config.data = content;
          if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'text/plain';
        } else if (request.body.type === 'xml' && content) {
          config.data = content;
          if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/xml';
        } else if (request.body.type === 'graphql' && content) {
          const payload: Record<string, any> = { query: content };
          if (request.body.graphqlVariables) {
            const vars = this.substituteVariables(request.body.graphqlVariables, envData, responseContext, requestNameToId);
            try { payload.variables = JSON.parse(vars); } catch {}
          }
          if (request.body.graphqlOperationName) {
            payload.operationName = request.body.graphqlOperationName;
          }
          config.data = payload;
          if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/json';
        } else if (request.body.type === 'x-www-form-urlencoded' && content) {
          try {
            const formItems = JSON.parse(content);
            const formData = new URLSearchParams();
            for (const item of formItems) {
              if (item.enabled && item.key) {
                formData.append(item.key, item.value || '');
              }
            }
            config.data = formData.toString();
            if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/x-www-form-urlencoded';
          } catch {
            config.data = content;
          }
        } else if (content) {
          config.data = content;
        }
      }
    }

    // Handle auth
    if (request.auth) {
      if (request.auth.type === 'oauth2' && request.auth.oauth2) {
        // Look up token from environment.oauthTokens, auto-refresh if expired
        const activeEnv = envData.environments.find(e => e.id === envData.activeId);
        const tokenKey = this.oauthService.getTokenKey(request.auth.oauth2);
        let token = activeEnv?.oauthTokens?.[tokenKey];
        if (token) {
          if (this.oauthService.isTokenExpired(token) && token.refreshToken && request.auth.oauth2.tokenUrl) {
            try {
              token = await this.oauthService.refreshToken(
                request.auth.oauth2.tokenUrl,
                request.auth.oauth2.clientId,
                request.auth.oauth2.clientSecret,
                token.refreshToken
              );
              if (activeEnv && activeEnv.oauthTokens) {
                activeEnv.oauthTokens[tokenKey] = token;
              }
            } catch {
              // Use stale token if refresh fails
            }
          }
          headers['Authorization'] = `Bearer ${token.accessToken}`;
        }
      } else if (request.auth.type === 'bearer' && request.auth.token) {
        headers['Authorization'] = `Bearer ${this.substituteVariables(request.auth.token, envData, responseContext, requestNameToId)}`;
      } else if (request.auth.type === 'basic' && request.auth.username) {
        config.auth = {
          username: this.substituteVariables(request.auth.username, envData, responseContext, requestNameToId),
          password: this.substituteVariables(request.auth.password || '', envData, responseContext, requestNameToId),
        };
      } else if (request.auth.type === 'apikey' && request.auth.apiKeyName && request.auth.apiKeyValue) {
        const keyName = this.substituteVariables(request.auth.apiKeyName, envData, responseContext, requestNameToId);
        const keyValue = this.substituteVariables(request.auth.apiKeyValue, envData, responseContext, requestNameToId);
        if (request.auth.apiKeyIn === 'query') {
          params[keyName] = keyValue;
          config.params = params;
        } else {
          headers[keyName] = keyValue;
        }
      }
    }

    config.headers = headers;

    // Wire SSL config from run config (CLI flags) merged with per-request SSL
    if (runConfig.ssl || request.ssl) {
      config.ssl = {
        rejectUnauthorized: runConfig.ssl?.rejectUnauthorized ?? (request.ssl?.rejectUnauthorized !== false),
        ...(runConfig.ssl?.ca ? { ca: runConfig.ssl.ca } : {}),
        ...(runConfig.ssl?.cert || request.ssl?.certPath ? { cert: runConfig.ssl?.cert } : {}),
        ...(runConfig.ssl?.key || request.ssl?.keyPath ? { key: runConfig.ssl?.key } : {}),
        ...(runConfig.ssl?.passphrase || request.ssl?.passphrase ? { passphrase: runConfig.ssl?.passphrase || request.ssl?.passphrase } : {}),
      };
    }

    // Wire proxy config from run config (CLI flags) merged with per-request proxy
    const proxySource = runConfig.proxy || request.proxy;
    if (proxySource && proxySource.enabled !== false) {
      config.proxy = {
        protocol: proxySource.protocol,
        host: proxySource.host,
        port: proxySource.port,
        username: proxySource.username,
        password: proxySource.password,
        noProxy: proxySource.noProxy,
      };
    }

    // Inject cookies from cookie context
    if (this.cookieContext && url) {
      try {
        const cookies = await this.cookieContext.getCookiesForUrl(url);
        if (cookies.length > 0) {
          const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ');
          const cookieKey = findHeaderKey(config.headers, 'Cookie') ?? 'Cookie';
          config.headers[cookieKey] = config.headers[cookieKey]
            ? config.headers[cookieKey] + '; ' + cookieStr
            : cookieStr;
        }
      } catch { /* cookie injection is best-effort */ }
    }

    const result = await executeRequest(config);
    const duration = Date.now() - startTime;
    const size = this.calculateSize(result.data);

    // Parse Set-Cookie headers from response
    if (this.cookieContext && result.headers) {
      try {
        const setCookie = result.headers['set-cookie'];
        if (setCookie) {
          const urlObj = new URL(url);
          const parts = splitSetCookieHeader(setCookie);
          for (const raw of parts) {
            const segments = raw.split(';').map(s => s.trim());
            const nameValue = segments[0];
            if (!nameValue) continue;
            const eqIdx = nameValue.indexOf('=');
            if (eqIdx === -1) continue;
            const cookie: any = {
              name: nameValue.slice(0, eqIdx),
              value: nameValue.slice(eqIdx + 1),
              domain: urlObj.hostname,
              path: '/',
            };
            for (const attr of segments.slice(1)) {
              const lower = attr.toLowerCase();
              if (lower.startsWith('domain=')) cookie.domain = attr.slice(7);
              else if (lower.startsWith('path=')) cookie.path = attr.slice(5);
              else if (lower === 'httponly') cookie.httpOnly = true;
              else if (lower === 'secure') cookie.secure = true;
            }
            await this.cookieContext.setCookie(cookie);
          }
        }
      } catch { /* cookie parsing is best-effort */ }
    }

    // Evaluate assertions: merge inherited (collection/folder) + request-level
    let assertionResults;
    let passed = result.status < 400;

    const allAssertions = collection
      ? resolveAssertionsForRequest(collection, request.id)
      : (request.assertions || []);
    const enabledAssertions = allAssertions.filter(a => a.enabled);

    if (enabledAssertions.length > 0) {
      const assertionResponse = {
        status: result.status,
        statusText: result.statusText,
        headers: result.headers as Record<string, string>,
        data: result.data,
        duration,
      };
      const evalResult = evaluateAssertions(enabledAssertions, assertionResponse);
      assertionResults = evalResult.results;
      passed = evalResult.results.every(r => r.passed);

      // Handle setVariable: update envData for subsequent requests within this iteration
      for (const { key, value } of evalResult.variablesToSet) {
        this.applyVariableChange(envData, key, value, 'environment');
      }
    }

    return {
      requestId: request.id,
      requestName: request.name,
      method: request.method,
      url,
      status: result.status,
      statusText: result.statusText,
      duration,
      size,
      passed,
      assertionResults,
      responseData: result.data,
      responseHeaders: result.headers as Record<string, string>,
    };
  }

  private substituteVariables(
    text: string,
    envData: EnvironmentsData,
    responseContext: Map<string, any>,
    requestNameToId: Map<string, string>,
  ): string {
    if (!text || !text.includes('{{')) return text;

    // Get active environment variables
    // Priority: .env file < global < collection/folder scoped < active environment
    const activeEnv = envData.environments.find(e => e.id === envData.activeId);
    const envVars: EnvironmentVariable[] = [
      ...(this._envFileVariables || []),
      ...(envData.globalVariables || []),
      ...(this._collectionVariables || []),
      ...(activeEnv?.variables || []),
    ];

    return text.replace(/\{\{(.*?)\}\}/g, (_match, key: string) => {
      const trimmed = key.trim();

      // Dynamic variables (full set via shared utility)
      const dynValue = resolveDynamicVariable(trimmed);
      if (dynValue !== undefined) return dynValue;

      // Named request references: {{RequestName.$response.body.field}}
      const namedRefMatch = trimmed.match(/^(.+?)\.\$response\.(.+)$/);
      if (namedRefMatch) {
        const [, reqName, responsePath] = namedRefMatch;
        const reqId = requestNameToId.get(reqName);
        if (reqId) {
          const prevResult = responseContext.get(reqId);
          if (prevResult) {
            const value = this.resolveResponsePath(prevResult, responsePath);
            if (value !== undefined) return String(value);
          }
        }
        return `{{${key}}}`;
      }

      // Response chaining: {{$response.body.field}}
      if (trimmed.startsWith('$response.body.')) {
        const fieldPath = trimmed.substring('$response.body.'.length);
        // Use the most recent response
        const entries = Array.from(responseContext.values());
        if (entries.length > 0) {
          const lastResponse = entries[entries.length - 1];
          if (lastResponse && typeof lastResponse === 'object') {
            return this.getNestedValue(lastResponse, fieldPath) ?? `{{${key}}}`;
          }
        }
        return `{{${key}}}`;
      }

      if (trimmed.startsWith('$response.status')) {
        const entries = Array.from(responseContext.values());
        if (entries.length > 0) {
          const lastResponse = entries[entries.length - 1];
          if (lastResponse && typeof lastResponse === 'object' && lastResponse.status !== undefined) {
            return String(lastResponse.status);
          }
        }
        return `{{${key}}}`;
      }

      if (trimmed.startsWith('$response.headers.')) {
        const headerName = trimmed.substring('$response.headers.'.length);
        const entries = Array.from(responseContext.values());
        if (entries.length > 0) {
          const lastResponse = entries[entries.length - 1];
          if (lastResponse?.responseHeaders) {
            const val = lastResponse.responseHeaders[headerName] || lastResponse.responseHeaders[headerName.toLowerCase()];
            if (val !== undefined) return String(val);
          }
        }
        return `{{${key}}}`;
      }

      // Environment variables
      const envVar = envVars.find(v => v.enabled && v.key === trimmed);
      if (envVar) return envVar.value;

      return `{{${key}}}`;
    });
  }

  private resolveResponsePath(result: CollectionRunRequestResult, path: string): any {
    // path: "body.field.subfield", "status", "headers.content-type"
    if (path.startsWith('body.')) {
      const fieldPath = path.substring('body.'.length);
      let data = result.responseData;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { return undefined; }
      }
      return this.getNestedValue(data, fieldPath);
    }
    if (path === 'body') {
      return result.responseData;
    }
    if (path === 'status') {
      return result.status;
    }
    if (path === 'statusText') {
      return result.statusText;
    }
    if (path.startsWith('headers.')) {
      const headerName = path.substring('headers.'.length);
      if (result.responseHeaders) {
        return result.responseHeaders[headerName] || result.responseHeaders[headerName.toLowerCase()];
      }
    }
    return undefined;
  }

  private getNestedValue(obj: any, path: string): string | undefined {
    const parts = path.split('.');
    let current = obj;
    for (const part of parts) {
      if (current == null || typeof current !== 'object') return undefined;
      current = current[part];
    }
    if (current !== undefined) {
      if (typeof current === 'object') return JSON.stringify(current);
      return String(current);
    }
    return undefined;
  }

  private calculateSize(data: any): number {
    const str = typeof data === 'string' ? data : JSON.stringify(data || '');
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).byteLength;
    }
    return Buffer.byteLength(str, 'utf8');
  }
}
