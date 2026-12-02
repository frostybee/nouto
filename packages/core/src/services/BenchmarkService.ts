import { executeRequest } from './HttpClient';
import { resolveDynamicVariable } from '../utils/dynamic-variables';
import { hasHeader } from '../utils/headers';
import { withDefaultScheme } from '../utils/validation';
import { parseExpectedStatus, isStatusSpecError, pickHeaders, computeStatusBreakdown } from './benchmarkStatus';
import type { StatusMatcher } from './benchmarkStatus';
import { buildResponseDetails, DETAILS_MAX_REQUESTS } from './benchmarkDetails';
import type {
  SavedRequest,
  EnvironmentsData,
  BenchmarkConfig,
  BenchmarkIteration,
  BenchmarkStatistics,
  BenchmarkResult,
  EnvironmentVariable,
} from '../types';

interface IterationOptions {
  /** Decides success from the status; null uses the default rule (status below 400) */
  matcher: StatusMatcher | null;
  captureHeaders?: string[];
  /** Keep all headers and a body preview on each iteration */
  captureDetails?: boolean;
}

export class BenchmarkService {
  private abortController: AbortController | null = null;

  async run(
    request: SavedRequest,
    config: BenchmarkConfig,
    envData: EnvironmentsData,
    onProgress: (current: number, total: number) => void,
    onIteration: (iteration: BenchmarkIteration) => void,
    collectionVariables?: EnvironmentVariable[],
  ): Promise<BenchmarkResult> {
    const startedAt = new Date().toISOString();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const iterations: BenchmarkIteration[] = [];
    const colVars = collectionVariables || [];
    const url = withDefaultScheme(this.substituteVariables(request.url, envData, colVars));
    // An invalid spec falls back to the default rule; the UI and CLI validate before running
    const parsedStatus = parseExpectedStatus(config.expectedStatus);
    const opts: IterationOptions = {
      matcher: isStatusSpecError(parsedStatus) ? null : parsedStatus,
      captureHeaders: config.captureHeaders,
      // Details are kept only for small runs, whatever the caller asks for
      captureDetails: config.captureDetails === true && config.iterations <= DETAILS_MAX_REQUESTS,
    };

    const intervalMs = config.intervalMs ?? 0;
    if (intervalMs > 0) {
      // Fixed-interval mode: request i starts at t0 + i * intervalMs, whether or
      // not earlier responses have arrived
      const t0 = Date.now();
      const pending: Promise<void>[] = [];
      let completed = 0;
      for (let i = 0; i < config.iterations; i++) {
        const wait = t0 + i * intervalMs - Date.now();
        if (wait > 0) await this.delay(wait, signal);
        if (signal.aborted) break;
        pending.push(
          this.executeSingle(request, envData, i + 1, signal, colVars, opts).then((result) => {
            completed++;
            if (!result) return; // cancelled while in flight
            iterations.push(result);
            onIteration(result);
            onProgress(completed, config.iterations);
          }),
        );
      }
      await Promise.all(pending);
      // Responses can arrive out of order; report them in send order
      iterations.sort((a, b) => a.iteration - b.iteration);
    } else if (config.concurrency <= 1) {
      // Sequential mode
      for (let i = 0; i < config.iterations; i++) {
        if (signal.aborted) break;
        onProgress(i + 1, config.iterations);
        const result = await this.executeSingle(request, envData, i + 1, signal, colVars, opts);
        if (!result) break; // cancelled while this request was in flight
        iterations.push(result);
        onIteration(result);
        if (config.delayBetweenMs > 0 && i < config.iterations - 1 && !signal.aborted) {
          await this.delay(config.delayBetweenMs, signal);
        }
      }
    } else {
      // Concurrent mode: process in chunks
      let completed = 0;
      for (let i = 0; i < config.iterations; i += config.concurrency) {
        if (signal.aborted) break;
        const chunkSize = Math.min(config.concurrency, config.iterations - i);
        const chunkStartTime = Date.now();
        const promises: Promise<BenchmarkIteration | null>[] = [];
        for (let j = 0; j < chunkSize; j++) {
          if (signal.aborted) break;
          promises.push(this.executeSingle(request, envData, i + j + 1, signal, colVars, opts));
        }
        if (promises.length === 0) break;
        const results = await Promise.allSettled(promises);
        for (let j = 0; j < results.length; j++) {
          const result = results[j];
          completed++;
          if (result.status === 'fulfilled') {
            if (!result.value) continue; // cancelled while in flight
            iterations.push(result.value);
            onIteration(result.value);
          } else {
            // Promise rejected - record as a failed iteration
            const errorIteration: BenchmarkIteration = {
              iteration: i + j + 1,
              status: 0,
              statusText: 'Error',
              duration: Date.now() - chunkStartTime,
              size: 0,
              success: false,
              error: result.reason?.message || String(result.reason),
              timestamp: chunkStartTime,
            };
            iterations.push(errorIteration);
            onIteration(errorIteration);
          }
          onProgress(completed, config.iterations);
        }
        // Delay between chunks
        if (config.delayBetweenMs > 0 && i + chunkSize < config.iterations && !signal.aborted) {
          await this.delay(config.delayBetweenMs, signal);
        }
      }
    }

    const completedAt = new Date().toISOString();
    this.abortController = null;

    const statistics = this.computeStatistics(iterations, startedAt, completedAt);
    const distribution = this.computeDistribution(iterations);

    return {
      requestName: request.name,
      url,
      method: request.method,
      config,
      startedAt,
      completedAt,
      statistics,
      iterations,
      distribution,
      ...(signal.aborted ? { cancelled: true } : {}),
    };
  }

  cancel(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  private async executeSingle(
    request: SavedRequest,
    envData: EnvironmentsData,
    iteration: number,
    signal?: AbortSignal,
    collectionVariables: EnvironmentVariable[] = [],
    opts: IterationOptions = { matcher: null },
  ): Promise<BenchmarkIteration | null> {
    const startTime = Date.now();
    try {
      // A URL without a scheme goes over http://, as Send does. Left as typed, the
      // HTTP client would try https:// and fail against a plain local server.
      const url = withDefaultScheme(this.substituteVariables(request.url, envData, collectionVariables));
      const headers: Record<string, string> = {};
      for (const h of request.headers || []) {
        if (h.enabled && h.key) {
          headers[this.substituteVariables(h.key, envData, collectionVariables)] =
            this.substituteVariables(h.value, envData, collectionVariables);
        }
      }
      const params: Record<string, string> = {};
      for (const p of request.params || []) {
        if (p.enabled && p.key) {
          params[this.substituteVariables(p.key, envData, collectionVariables)] =
            this.substituteVariables(p.value, envData, collectionVariables);
        }
      }

      const requestConfig: any = {
        method: request.method || 'GET',
        url,
        headers,
        params,
        timeout: 30000,
        signal: signal,
      };

      // Handle body
      if (request.body && request.body.type !== 'none' && ['POST', 'PUT', 'PATCH'].includes(requestConfig.method.toUpperCase())) {
        const content = this.substituteVariables(request.body.content || '', envData, collectionVariables);
        if (request.body.type === 'json' && content) {
          try {
            requestConfig.data = JSON.parse(content);
            if (!hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/json';
          } catch {
            requestConfig.data = content;
          }
        } else if (content) {
          requestConfig.data = content;
        }
        requestConfig.headers = headers;
      }

      // Handle auth
      if (request.auth) {
        if (request.auth.type === 'bearer' && request.auth.token) {
          headers['Authorization'] = `Bearer ${this.substituteVariables(request.auth.token, envData, collectionVariables)}`;
          requestConfig.headers = headers;
        } else if (request.auth.type === 'basic' && request.auth.username) {
          requestConfig.auth = {
            username: this.substituteVariables(request.auth.username, envData, collectionVariables),
            password: this.substituteVariables(request.auth.password || '', envData, collectionVariables),
          };
        } else if (request.auth.type === 'apikey' && request.auth.apiKeyName && request.auth.apiKeyValue) {
          const keyName = this.substituteVariables(request.auth.apiKeyName, envData, collectionVariables);
          const keyValue = this.substituteVariables(request.auth.apiKeyValue, envData, collectionVariables);
          if (request.auth.apiKeyIn === 'query') {
            params[keyName] = keyValue;
          } else {
            headers[keyName] = keyValue;
            requestConfig.headers = headers;
          }
        }
      }

      const result = await executeRequest(requestConfig);
      const duration = Date.now() - startTime;
      const size = this.calculateSize(result.data);
      const captured = pickHeaders(result.headers, opts.captureHeaders);
      // Built after the duration is taken, so it does not count toward the timing.
      // A problem here must not turn a response into a failed iteration.
      let details: BenchmarkIteration['details'];
      if (opts.captureDetails) {
        try {
          details = buildResponseDetails(result.headers, result.data, size);
        } catch {
          details = undefined;
        }
      }

      return {
        iteration,
        status: result.status,
        statusText: result.statusText,
        duration,
        size,
        success: opts.matcher ? opts.matcher.matches(result.status) : result.status < 400,
        timestamp: startTime,
        ...(captured ? { headers: captured } : {}),
        ...(details ? { details } : {}),
      };
    } catch (error: any) {
      // A request aborted by cancel() is not a failed iteration
      if (signal?.aborted) return null;
      const duration = Date.now() - startTime;
      return {
        iteration,
        status: 0,
        statusText: 'Error',
        duration,
        size: 0,
        success: false,
        error: error.message || 'Unknown error',
        timestamp: startTime,
      };
    }
  }

  computeStatistics(iterations: BenchmarkIteration[], startedAt: string, completedAt: string): BenchmarkStatistics {
    const successIterations = iterations.filter(i => i.success);
    const durations = iterations.map(i => i.duration).sort((a, b) => a - b);
    const totalDuration = new Date(completedAt).getTime() - new Date(startedAt).getTime();

    if (durations.length === 0) {
      return {
        totalIterations: iterations.length,
        successCount: 0,
        failCount: iterations.length,
        min: 0, max: 0, mean: 0, median: 0,
        p50: 0, p75: 0, p90: 0, p95: 0, p99: 0,
        totalDuration,
        requestsPerSecond: 0,
        statusBreakdown: [],
      };
    }

    const sum = durations.reduce((a, b) => a + b, 0);
    const mean = sum / durations.length;

    return {
      totalIterations: iterations.length,
      successCount: successIterations.length,
      failCount: iterations.length - successIterations.length,
      min: durations[0],
      max: durations[durations.length - 1],
      mean: Math.round(mean * 100) / 100,
      median: this.percentile(durations, 50),
      p50: this.percentile(durations, 50),
      p75: this.percentile(durations, 75),
      p90: this.percentile(durations, 90),
      p95: this.percentile(durations, 95),
      p99: this.percentile(durations, 99),
      totalDuration,
      requestsPerSecond: totalDuration > 0 ? Math.round((iterations.length / (totalDuration / 1000)) * 100) / 100 : 0,
      statusBreakdown: computeStatusBreakdown(iterations),
    };
  }

  private percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    if (sorted.length === 1) return sorted[0];
    const index = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(index, sorted.length - 1))];
  }

  computeDistribution(iterations: BenchmarkIteration[]): { bucket: string; count: number }[] {
    const durations = iterations.map(i => i.duration);
    if (durations.length === 0) return [];

    const min = Math.min(...durations);
    const max = Math.max(...durations);
    if (min === max) {
      return [{ bucket: `${min}ms`, count: durations.length }];
    }

    const bucketCount = 10;
    const range = max - min;
    const bucketSize = range / bucketCount;
    const buckets: { bucket: string; count: number }[] = [];

    for (let i = 0; i < bucketCount; i++) {
      const low = Math.round(min + i * bucketSize);
      const high = Math.round(min + (i + 1) * bucketSize);
      const count = durations.filter(d => {
        if (i === bucketCount - 1) return d >= low && d <= high;
        return d >= low && d < high;
      }).length;
      buckets.push({ bucket: `${low}-${high}ms`, count });
    }

    return buckets;
  }

  private substituteVariables(text: string, envData: EnvironmentsData, collectionVariables: EnvironmentVariable[] = []): string {
    if (!text || !text.includes('{{')) return text;

    const activeEnv = envData.environments.find(e => e.id === envData.activeId);
    // The lookup below takes the first match, so the order here is highest
    // priority first: collection/folder scoped, global, active environment.
    const envVars: EnvironmentVariable[] = [
      ...collectionVariables,
      ...(envData.globalVariables || []),
      ...(activeEnv?.variables || []),
    ];

    return text.replace(/\{\{(.*?)\}\}/g, (_match, key: string) => {
      const trimmed = key.trim();
      const dynValue = resolveDynamicVariable(trimmed);
      if (dynValue !== undefined) return dynValue;

      const envVar = envVars.find(v => v.enabled && v.key === trimmed);
      if (envVar) return envVar.value;
      return `{{${key}}}`;
    });
  }

  private calculateSize(data: any): number {
    // Binary bodies arrive as a Buffer; stringifying one would count its JSON form
    if (Buffer.isBuffer(data)) return data.length;
    if (typeof data === 'string') return Buffer.byteLength(data, 'utf8');
    return Buffer.byteLength(JSON.stringify(data || ''), 'utf8');
  }

  /** Wait between iterations; resolves early when the run is cancelled */
  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      if (signal?.aborted) { resolve(); return; }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => { clearTimeout(timer); resolve(); };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
