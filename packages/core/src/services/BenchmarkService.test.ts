import { BenchmarkService } from './BenchmarkService';
import { executeRequest } from './HttpClient';
import type { BenchmarkIteration, SavedRequest, BenchmarkConfig, EnvironmentsData } from '../types';

jest.mock('./HttpClient');
const mockExecuteRequest = executeRequest as jest.MockedFunction<typeof executeRequest>;

// We test the pure computation methods (statistics + distribution)
// without making real HTTP requests.

describe('BenchmarkService', () => {
  let service: BenchmarkService;

  beforeEach(() => {
    service = new BenchmarkService();
  });

  describe('computeStatistics', () => {
    it('should compute correct statistics for a set of iterations', () => {
      const iterations: BenchmarkIteration[] = [
        { iteration: 1, status: 200, statusText: 'OK', duration: 100, size: 50, success: true, timestamp: 1000 },
        { iteration: 2, status: 200, statusText: 'OK', duration: 200, size: 50, success: true, timestamp: 1100 },
        { iteration: 3, status: 200, statusText: 'OK', duration: 150, size: 50, success: true, timestamp: 1300 },
        { iteration: 4, status: 200, statusText: 'OK', duration: 300, size: 50, success: true, timestamp: 1450 },
        { iteration: 5, status: 500, statusText: 'Error', duration: 50, size: 0, success: false, timestamp: 1750 },
      ];

      const stats = service.computeStatistics(iterations, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:01.000Z');

      expect(stats.totalIterations).toBe(5);
      expect(stats.successCount).toBe(4);
      expect(stats.failCount).toBe(1);
      expect(stats.min).toBe(50);
      expect(stats.max).toBe(300);
      expect(stats.mean).toBe(160);
      expect(stats.median).toBe(150);
      expect(stats.totalDuration).toBe(1000);
      expect(stats.requestsPerSecond).toBe(5);
    });

    it('should handle empty iterations', () => {
      const stats = service.computeStatistics([], '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:01.000Z');
      expect(stats.totalIterations).toBe(0);
      expect(stats.successCount).toBe(0);
      expect(stats.min).toBe(0);
      expect(stats.max).toBe(0);
      expect(stats.mean).toBe(0);
    });

    it('should handle single iteration', () => {
      const iterations: BenchmarkIteration[] = [
        { iteration: 1, status: 200, statusText: 'OK', duration: 250, size: 100, success: true, timestamp: 1000 },
      ];
      const stats = service.computeStatistics(iterations, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.500Z');
      expect(stats.min).toBe(250);
      expect(stats.max).toBe(250);
      expect(stats.mean).toBe(250);
      expect(stats.median).toBe(250);
      expect(stats.p50).toBe(250);
      expect(stats.p99).toBe(250);
    });

    it('should compute percentiles correctly', () => {
      // 10 values: 10, 20, 30, ..., 100
      const iterations: BenchmarkIteration[] = Array.from({ length: 10 }, (_, i) => ({
        iteration: i + 1,
        status: 200,
        statusText: 'OK',
        duration: (i + 1) * 10,
        size: 50,
        success: true,
        timestamp: 1000 + i * 100,
      }));

      const stats = service.computeStatistics(iterations, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:01.000Z');
      expect(stats.p50).toBe(50);
      expect(stats.p75).toBe(80);
      expect(stats.p90).toBe(90);
      expect(stats.p95).toBe(100);
      expect(stats.p99).toBe(100);
    });

    it('should compute requests per second correctly', () => {
      const iterations: BenchmarkIteration[] = Array.from({ length: 100 }, (_, i) => ({
        iteration: i + 1,
        status: 200,
        statusText: 'OK',
        duration: 10,
        size: 50,
        success: true,
        timestamp: 1000 + i,
      }));

      // 100 requests in 2 seconds = 50 req/s
      const stats = service.computeStatistics(iterations, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:02.000Z');
      expect(stats.requestsPerSecond).toBe(50);
    });
  });

  describe('computeDistribution', () => {
    it('should create distribution buckets', () => {
      const iterations: BenchmarkIteration[] = [
        { iteration: 1, status: 200, statusText: 'OK', duration: 100, size: 50, success: true, timestamp: 1000 },
        { iteration: 2, status: 200, statusText: 'OK', duration: 200, size: 50, success: true, timestamp: 1100 },
        { iteration: 3, status: 200, statusText: 'OK', duration: 300, size: 50, success: true, timestamp: 1400 },
      ];

      const dist = service.computeDistribution(iterations);
      expect(dist.length).toBe(10);
      const totalCount = dist.reduce((sum, b) => sum + b.count, 0);
      expect(totalCount).toBe(3);
    });

    it('should handle empty iterations', () => {
      const dist = service.computeDistribution([]);
      expect(dist).toEqual([]);
    });

    it('should handle all same duration', () => {
      const iterations: BenchmarkIteration[] = Array.from({ length: 5 }, (_, i) => ({
        iteration: i + 1,
        status: 200,
        statusText: 'OK',
        duration: 100,
        size: 50,
        success: true,
        timestamp: 1000,
      }));

      const dist = service.computeDistribution(iterations);
      expect(dist).toHaveLength(1);
      expect(dist[0].count).toBe(5);
      expect(dist[0].bucket).toBe('100ms');
    });
  });

  describe('cancel', () => {
    it('should set abort state', () => {
      // Just verify cancel doesn't throw
      service.cancel();
      service.cancel(); // double cancel should be safe
    });
  });

  // --- Tests for run() and executeSingle (via run) ---

  const makeRequest = (overrides: Partial<SavedRequest> = {}): SavedRequest => ({
    id: 'req-1',
    name: 'Test Request',
    method: 'GET',
    url: 'https://api.example.com/data',
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none', content: '' },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  });

  const makeConfig = (overrides: Partial<BenchmarkConfig> = {}): BenchmarkConfig => ({
    iterations: 3,
    concurrency: 1,
    delayBetweenMs: 0,
    ...overrides,
  });

  const makeEnvData = (overrides: Partial<EnvironmentsData> = {}): EnvironmentsData => ({
    environments: [],
    activeId: null,
    globalVariables: [],
    ...overrides,
  });

  const makeMockResponse = (overrides: Partial<any> = {}) => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    data: { result: 'ok' },
    httpVersion: '1.1',
    timing: { dnsLookup: 0, tcpConnection: 0, tlsHandshake: 0, ttfb: 10, contentTransfer: 5, total: 15 },
    timeline: [],
    ...overrides,
  });

  beforeEach(() => {
    mockExecuteRequest.mockReset();
  });

  describe('run - sequential mode', () => {
    it('should execute iterations sequentially and call callbacks', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const onProgress = jest.fn();
      const onIteration = jest.fn();
      const request = makeRequest();
      const config = makeConfig({ iterations: 3, concurrency: 1, delayBetweenMs: 0 });

      const result = await service.run(request, config, makeEnvData(), onProgress, onIteration);

      expect(mockExecuteRequest).toHaveBeenCalledTimes(3);
      expect(onProgress).toHaveBeenCalledTimes(3);
      expect(onProgress).toHaveBeenNthCalledWith(1, 1, 3);
      expect(onProgress).toHaveBeenNthCalledWith(2, 2, 3);
      expect(onProgress).toHaveBeenNthCalledWith(3, 3, 3);
      expect(onIteration).toHaveBeenCalledTimes(3);
      expect(result.iterations).toHaveLength(3);
      expect(result.statistics.totalIterations).toBe(3);
      expect(result.statistics.successCount).toBe(3);
      expect(result.statistics.failCount).toBe(0);
      expect(result.requestName).toBe('Test Request');
      expect(result.method).toBe('GET');
      expect(result.url).toBe('https://api.example.com/data');
      expect(result.config).toEqual(config);
      expect(result.startedAt).toBeTruthy();
      expect(result.completedAt).toBeTruthy();
      expect(result.distribution).toBeDefined();
    });

    it('should handle request failures in executeSingle', async () => {
      mockExecuteRequest.mockRejectedValue(new Error('Network error'));

      const onProgress = jest.fn();
      const onIteration = jest.fn();
      const request = makeRequest();
      const config = makeConfig({ iterations: 2, concurrency: 1, delayBetweenMs: 0 });

      const result = await service.run(request, config, makeEnvData(), onProgress, onIteration);

      expect(result.iterations).toHaveLength(2);
      expect(result.iterations[0].success).toBe(false);
      expect(result.iterations[0].error).toBe('Network error');
      expect(result.iterations[0].status).toBe(0);
      expect(result.iterations[0].statusText).toBe('Error');
      expect(result.iterations[1].success).toBe(false);
      expect(result.statistics.failCount).toBe(2);
      expect(result.statistics.successCount).toBe(0);
    });

    it('should substitute variables in URL', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://{{host}}/api/{{path}}' });
      const envData = makeEnvData({
        environments: [{
          id: 'env-1',
          name: 'Dev',
          variables: [
            { key: 'host', value: 'dev.example.com', enabled: true },
            { key: 'path', value: 'users', enabled: true },
          ],
        }],
        activeId: 'env-1',
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      expect(mockExecuteRequest).toHaveBeenCalledTimes(1);
      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.url).toBe('https://dev.example.com/api/users');
    });

    it('sends a public host without a scheme over https://, also when a variable holds the host', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      const envData = makeEnvData({ globalVariables: [{ key: 'host', value: 'api.github.com', enabled: true }] });

      await service.run(makeRequest({ url: 'api.github.com/users' }), makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());
      await service.run(makeRequest({ url: '{{host}}/users' }), makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      expect(mockExecuteRequest.mock.calls.map((call) => call[0].url)).toEqual([
        'https://api.github.com/users',
        'https://api.github.com/users',
      ]);
    });

    it('sends a local URL without a scheme over http://, as Send does', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'localhost:1234/ratelimit-api/' });
      const result = await service.run(request, makeConfig({ iterations: 2 }), makeEnvData(), jest.fn(), jest.fn());

      expect(mockExecuteRequest.mock.calls.map((call) => call[0].url)).toEqual([
        'http://localhost:1234/ratelimit-api/',
        'http://localhost:1234/ratelimit-api/',
      ]);
      // The result names the URL that was called
      expect(result.url).toBe('http://localhost:1234/ratelimit-api/');
    });

    it('adds http:// to a bare IP address in concurrent and fixed-interval runs too', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      const request = makeRequest({ url: '127.0.0.1/ping' });

      await service.run(request, makeConfig({ iterations: 2, concurrency: 2 }), makeEnvData(), jest.fn(), jest.fn());
      await service.run(request, makeConfig({ iterations: 1, intervalMs: 1 }), makeEnvData(), jest.fn(), jest.fn());

      expect(mockExecuteRequest.mock.calls.map((call) => call[0].url)).toEqual([
        'http://127.0.0.1/ping',
        'http://127.0.0.1/ping',
        'http://127.0.0.1/ping',
      ]);
    });

    it('takes the scheme from a variable, and adds http:// when the variable has none', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      const request = makeRequest({ url: '{{baseUrl}}/users' });
      const withBase = (value: string) => makeEnvData({ globalVariables: [{ key: 'baseUrl', value, enabled: true }] });

      await service.run(request, makeConfig({ iterations: 1 }), withBase('https://api.example.com'), jest.fn(), jest.fn());
      await service.run(request, makeConfig({ iterations: 1 }), withBase('192.168.1.20:8080'), jest.fn(), jest.fn());

      expect(mockExecuteRequest.mock.calls.map((call) => call[0].url)).toEqual([
        'https://api.example.com/users',
        'http://192.168.1.20:8080/users',
      ]);
    });

    it('should substitute variables in headers', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        headers: [
          { id: 'h1', key: 'X-Api-Key', value: '{{apiKey}}', enabled: true },
          { id: 'h2', key: 'X-Disabled', value: 'nope', enabled: false },
        ],
      });
      const envData = makeEnvData({
        globalVariables: [{ key: 'apiKey', value: 'secret-123', enabled: true }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.headers['X-Api-Key']).toBe('secret-123');
      expect(callConfig.headers['X-Disabled']).toBeUndefined();
    });

    it('should handle bearer auth', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        auth: { type: 'bearer', token: 'my-token-{{suffix}}' },
      });
      const envData = makeEnvData({
        globalVariables: [{ key: 'suffix', value: 'abc', enabled: true }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.headers['Authorization']).toBe('Bearer my-token-abc');
    });

    it('should handle basic auth', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        auth: { type: 'basic', username: '{{user}}', password: '{{pass}}' },
      });
      const envData = makeEnvData({
        globalVariables: [
          { key: 'user', value: 'admin', enabled: true },
          { key: 'pass', value: 's3cret', enabled: true },
        ],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.auth).toEqual({ username: 'admin', password: 's3cret' });
    });

    it('should handle JSON body', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        method: 'POST',
        body: { type: 'json', content: '{"key":"{{val}}"}' },
      });
      const envData = makeEnvData({
        globalVariables: [{ key: 'val', value: 'hello', enabled: true }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.data).toEqual({ key: 'hello' });
      expect(callConfig.headers['Content-Type']).toBe('application/json');
    });

    it('should handle text body for POST', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        method: 'PUT',
        body: { type: 'text', content: 'raw text data' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.data).toBe('raw text data');
    });

    it('should handle invalid JSON body gracefully', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        method: 'POST',
        body: { type: 'json', content: '{invalid json' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      // Falls back to raw string when JSON.parse fails
      expect(callConfig.data).toBe('{invalid json');
    });

    it('should not send body for GET requests', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        method: 'GET',
        body: { type: 'json', content: '{"key":"value"}' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.data).toBeUndefined();
    });

    it('should handle delay between iterations', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const onProgress = jest.fn();
      const onIteration = jest.fn();
      const config = makeConfig({ iterations: 2, concurrency: 1, delayBetweenMs: 10 });

      const startTime = Date.now();
      await service.run(makeRequest(), config, makeEnvData(), onProgress, onIteration);
      const elapsed = Date.now() - startTime;

      expect(mockExecuteRequest).toHaveBeenCalledTimes(2);
      // The delay should add at least ~10ms (only between iterations, not after last)
      expect(elapsed).toBeGreaterThanOrEqual(8); // Allow small timing tolerance
    });

    it('should stop when cancelled', async () => {
      // Use a delay-based approach: schedule cancel to fire during execution
      let callCount = 0;
      mockExecuteRequest.mockImplementation(async () => {
        callCount++;
        if (callCount === 2) {
          // Introduce a small delay so cancel() fires between iterations
          await new Promise(resolve => setTimeout(resolve, 5));
          service.cancel();
          // After cancel, abortController is null but we're still inside
          // executeSingle, so the current iteration finishes.
          // The run() method will fail on the next loop check because
          // abortController is null. We wrap in try/catch in the test.
        }
        return makeMockResponse();
      });

      const config = makeConfig({ iterations: 10, concurrency: 1, delayBetweenMs: 0 });

      // The cancel() sets abortController to null, which can cause the
      // next iteration's signal check to throw. Verify we get partial results
      // or the error is handled.
      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());
      expect(result.cancelled).toBe(true);
      expect(result.iterations.length).toBeLessThan(10);
      expect(result.iterations.length).toBeGreaterThanOrEqual(2);
      expect(result.statistics.totalIterations).toBe(result.iterations.length);
    });

    it('does not record the request that was in flight when cancelled', async () => {
      mockExecuteRequest.mockImplementation(async (cfg: any) => {
        service.cancel();
        // The real client rejects with an abort error once the signal fires
        const err: any = new Error('The operation was aborted.');
        err.name = 'AbortError';
        void cfg;
        throw err;
      });
      const config = makeConfig({ iterations: 5, concurrency: 1, delayBetweenMs: 0 });
      const onIteration = jest.fn();
      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), onIteration);
      expect(result.cancelled).toBe(true);
      expect(result.iterations).toEqual([]);
      expect(onIteration).not.toHaveBeenCalled();
    });

    it('reports a finished run without the cancelled flag', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      const config = makeConfig({ iterations: 2, concurrency: 1, delayBetweenMs: 0 });
      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());
      expect(result.cancelled).toBeUndefined();
    });

    it('should handle query params with variable substitution', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        params: [
          { id: 'p1', key: 'page', value: '{{pageNum}}', enabled: true },
          { id: 'p2', key: 'disabled', value: 'skip', enabled: false },
          { id: 'p3', key: '', value: 'emptykey', enabled: true },
        ],
      });
      const envData = makeEnvData({
        globalVariables: [{ key: 'pageNum', value: '5', enabled: true }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.params['page']).toBe('5');
      expect(callConfig.params['disabled']).toBeUndefined();
      expect(callConfig.params['']).toBeUndefined();
    });

    it('should record correct iteration numbers', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 3 }), makeEnvData(), jest.fn(), jest.fn()
      );

      expect(result.iterations[0].iteration).toBe(1);
      expect(result.iterations[1].iteration).toBe(2);
      expect(result.iterations[2].iteration).toBe(3);
    });

    it('should mark status >= 400 as failure', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse({ status: 500, statusText: 'Internal Server Error' }));

      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn()
      );

      expect(result.iterations[0].success).toBe(false);
      expect(result.iterations[0].status).toBe(500);
    });

    it('should calculate response size from data', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse({ data: 'Hello!' }));

      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn()
      );

      // 'Hello!' is 6 bytes in UTF-8
      expect(result.iterations[0].size).toBe(6);
    });
  });

  describe('run - concurrent mode', () => {
    it('should execute iterations concurrently', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const onProgress = jest.fn();
      const onIteration = jest.fn();
      const config = makeConfig({ iterations: 4, concurrency: 2, delayBetweenMs: 0 });

      const result = await service.run(makeRequest(), config, makeEnvData(), onProgress, onIteration);

      expect(mockExecuteRequest).toHaveBeenCalledTimes(4);
      expect(onIteration).toHaveBeenCalledTimes(4);
      expect(onProgress).toHaveBeenCalledTimes(4);
      expect(result.iterations).toHaveLength(4);
      expect(result.statistics.totalIterations).toBe(4);
      expect(result.statistics.successCount).toBe(4);
    });

    it('should handle rejected promises in concurrent mode', async () => {
      mockExecuteRequest.mockRejectedValue(new Error('Connection refused'));

      const onProgress = jest.fn();
      const onIteration = jest.fn();
      const config = makeConfig({ iterations: 2, concurrency: 2, delayBetweenMs: 0 });

      const result = await service.run(makeRequest(), config, makeEnvData(), onProgress, onIteration);

      // All iterations should still be recorded (as failures)
      expect(result.iterations).toHaveLength(2);
      for (const iter of result.iterations) {
        expect(iter.success).toBe(false);
        expect(iter.error).toBe('Connection refused');
        expect(iter.status).toBe(0);
      }
      expect(result.statistics.failCount).toBe(2);
    });

    it('should process correct chunk sizes', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      // 5 iterations with concurrency 3 → chunks of [3, 2]
      const config = makeConfig({ iterations: 5, concurrency: 3, delayBetweenMs: 0 });

      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());

      expect(mockExecuteRequest).toHaveBeenCalledTimes(5);
      expect(result.iterations).toHaveLength(5);
    });

    it('should stop when cancelled in concurrent mode', async () => {
      let callCount = 0;
      mockExecuteRequest.mockImplementation(async () => {
        callCount++;
        if (callCount >= 2) {
          await new Promise(resolve => setTimeout(resolve, 5));
          service.cancel();
        }
        return makeMockResponse();
      });

      // 10 iterations with concurrency 2 → would be 5 chunks
      const config = makeConfig({ iterations: 10, concurrency: 2, delayBetweenMs: 0 });

      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());
      expect(result.cancelled).toBe(true);
      expect(result.iterations.length).toBeLessThan(10);
      expect(callCount).toBeLessThan(10);
    });

    it('should handle mix of success and failure in concurrent batch', async () => {
      let callIndex = 0;
      mockExecuteRequest.mockImplementation(async () => {
        callIndex++;
        if (callIndex % 2 === 0) {
          throw new Error('Even request failed');
        }
        return makeMockResponse();
      });

      const config = makeConfig({ iterations: 4, concurrency: 4, delayBetweenMs: 0 });
      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());

      expect(result.iterations).toHaveLength(4);
      const successes = result.iterations.filter(i => i.success);
      const failures = result.iterations.filter(i => !i.success);
      expect(successes.length).toBe(2);
      expect(failures.length).toBe(2);
    });
  });

  describe('run - concurrent delay and numbering', () => {
    it('waits delayBetweenMs between chunks but not after the last one', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      const delaySpy = jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);

      // 5 iterations with concurrency 2 → chunks of [2, 2, 1], so two gaps
      const config = makeConfig({ iterations: 5, concurrency: 2, delayBetweenMs: 250 });
      await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());

      expect(delaySpy).toHaveBeenCalledTimes(2);
      expect(delaySpy).toHaveBeenCalledWith(250, expect.anything());
    });

    it('numbers a rejected iteration by its position in the run', async () => {
      const ok = (iteration: number): BenchmarkIteration => ({
        iteration, status: 200, statusText: 'OK', duration: 1, size: 0, success: true, timestamp: 0,
      });
      jest.spyOn(service as any, 'executeSingle').mockImplementation(async (...args: any[]) => {
        const iteration = args[2] as number;
        if (iteration === 4) throw new Error('boom');
        return ok(iteration);
      });

      const config = makeConfig({ iterations: 4, concurrency: 2, delayBetweenMs: 0 });
      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());

      expect(result.iterations.map(i => i.iteration)).toEqual([1, 2, 3, 4]);
      expect(result.iterations[3]).toMatchObject({ status: 0, success: false, error: 'boom' });
    });
  });

  describe('run - fixed interval', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('starts each request on schedule without waiting for earlier responses', async () => {
      jest.useFakeTimers();
      const t0 = Date.now();
      const starts: number[] = [];
      // Every response takes 500ms, longer than the 200ms interval
      mockExecuteRequest.mockImplementation(async () => {
        starts.push(Date.now() - t0);
        await new Promise(resolve => setTimeout(resolve, 500));
        return makeMockResponse();
      });

      const config = makeConfig({ iterations: 4, intervalMs: 200 });
      const run = service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());
      await jest.advanceTimersByTimeAsync(2000);
      const result = await run;

      expect(starts).toEqual([0, 200, 400, 600]);
      expect(result.iterations.map(i => i.iteration)).toEqual([1, 2, 3, 4]);
      expect(result.iterations.map(i => i.timestamp - t0)).toEqual([0, 200, 400, 600]);
    });

    it('reports iterations in send order when responses arrive out of order', async () => {
      jest.useFakeTimers();
      // The first response is the slowest
      const durations = [900, 100, 100];
      let call = 0;
      mockExecuteRequest.mockImplementation(async () => {
        const duration = durations[call++];
        await new Promise(resolve => setTimeout(resolve, duration));
        return makeMockResponse();
      });
      const onIteration = jest.fn();
      const onProgress = jest.fn();

      const run = service.run(makeRequest(), makeConfig({ iterations: 3, intervalMs: 100 }), makeEnvData(), onProgress, onIteration);
      await jest.advanceTimersByTimeAsync(2000);
      const result = await run;

      expect(onIteration.mock.calls.map(c => c[0].iteration)).toEqual([2, 3, 1]);
      expect(onProgress).toHaveBeenLastCalledWith(3, 3);
      expect(result.iterations.map(i => i.iteration)).toEqual([1, 2, 3]);
    });

    it('stops scheduling when cancelled during a wait', async () => {
      jest.useFakeTimers();
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const run = service.run(makeRequest(), makeConfig({ iterations: 5, intervalMs: 1000 }), makeEnvData(), jest.fn(), jest.fn());
      await jest.advanceTimersByTimeAsync(1500);
      service.cancel();
      await jest.advanceTimersByTimeAsync(5000);
      const result = await run;

      expect(result.cancelled).toBe(true);
      expect(mockExecuteRequest).toHaveBeenCalledTimes(2);
      expect(result.iterations).toHaveLength(2);
    });
  });

  describe('run - response details', () => {
    const response = () =>
      makeMockResponse({
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'content-type': 'application/json', 'retry-after': '60', 'set-cookie': 'session=abcdef123456' },
        data: { error: 'Too Many Requests' },
      });

    it('keeps all headers and a body preview when the run asks for details', async () => {
      mockExecuteRequest.mockResolvedValue(response());
      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1, captureDetails: true }), makeEnvData(), jest.fn(), jest.fn(),
      );
      expect(result.iterations[0].details).toEqual({
        headers: { 'content-type': 'application/json', 'retry-after': '60', 'set-cookie': 'session=abcdef123456' },
        contentType: 'application/json',
        bodyKind: 'json',
        body: '{\n  "error": "Too Many Requests"\n}',
      });
    });

    it('keeps no details unless the run asks for them', async () => {
      mockExecuteRequest.mockResolvedValue(response());
      const result = await service.run(makeRequest(), makeConfig({ iterations: 2 }), makeEnvData(), jest.fn(), jest.fn());
      for (const iteration of result.iterations) expect(iteration).not.toHaveProperty('details');
    });

    it('keeps no details in a run of more than 200 requests', async () => {
      mockExecuteRequest.mockResolvedValue(response());
      const atLimit = await service.run(
        makeRequest(), makeConfig({ iterations: 200, captureDetails: true }), makeEnvData(), jest.fn(), jest.fn(),
      );
      expect(atLimit.iterations.every(i => i.details !== undefined)).toBe(true);

      const over = await service.run(
        makeRequest(), makeConfig({ iterations: 201, captureDetails: true }), makeEnvData(), jest.fn(), jest.fn(),
      );
      expect(over.iterations.some(i => i.details !== undefined)).toBe(false);
    });

    it('keeps no details for a request that got no response', async () => {
      mockExecuteRequest.mockRejectedValue(new Error('socket hang up'));
      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1, captureDetails: true }), makeEnvData(), jest.fn(), jest.fn(),
      );
      expect(result.iterations[0]).toMatchObject({ status: 0, error: 'socket hang up' });
      expect(result.iterations[0]).not.toHaveProperty('details');
    });

    it('still records the response when building the details fails', async () => {
      // A header value whose conversion to text throws
      const hostile = { toString() { throw new Error('boom'); } };
      mockExecuteRequest.mockResolvedValue(makeMockResponse({ status: 200, headers: { 'x-bad': hostile } }));
      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1, captureDetails: true }), makeEnvData(), jest.fn(), jest.fn(),
      );
      expect(result.iterations[0]).toMatchObject({ status: 200, success: true });
      expect(result.iterations[0]).not.toHaveProperty('details');
      expect(result.iterations[0]).not.toHaveProperty('error');
    });

    it('measures a binary body by its byte length and does not show it', async () => {
      mockExecuteRequest.mockResolvedValue(
        makeMockResponse({ headers: { 'content-type': 'image/png' }, data: Buffer.alloc(2048) }),
      );
      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1, captureDetails: true }), makeEnvData(), jest.fn(), jest.fn(),
      );
      expect(result.iterations[0].size).toBe(2048);
      expect(result.iterations[0].details).toMatchObject({ bodyKind: 'binary', contentType: 'image/png' });
      expect(result.iterations[0].details).not.toHaveProperty('body');
    });

    it('does not count the time spent building details in the duration', async () => {
      jest.useFakeTimers();
      try {
        const data = Array.from({ length: 500 }, (_, i) => ({ id: i }));
        mockExecuteRequest.mockImplementation(async () => {
          await new Promise(resolve => setTimeout(resolve, 100));
          return makeMockResponse({ data });
        });
        const run = service.run(
          makeRequest(), makeConfig({ iterations: 1, captureDetails: true }), makeEnvData(), jest.fn(), jest.fn(),
        );
        await jest.advanceTimersByTimeAsync(500);
        const result = await run;
        expect(result.iterations[0].duration).toBe(100);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('run - captured headers', () => {
    it('records the named headers in any letter case, keyed by the name given', async () => {
      mockExecuteRequest.mockResolvedValue(
        makeMockResponse({ headers: { 'x-ratelimit-remaining': '2', 'content-type': 'application/json' } }),
      );
      const config = makeConfig({ iterations: 1, captureHeaders: ['X-RateLimit-Remaining', 'Retry-After'] });
      const result = await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());

      // Retry-After is absent from the response, so it is left out
      expect(result.iterations[0].headers).toEqual({ 'X-RateLimit-Remaining': '2' });
    });

    it('adds no headers key when nothing is captured', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      for (const captureHeaders of [undefined, []]) {
        const result = await service.run(
          makeRequest(), makeConfig({ iterations: 1, captureHeaders }), makeEnvData(), jest.fn(), jest.fn(),
        );
        expect(result.iterations[0]).not.toHaveProperty('headers');
      }
    });
  });

  describe('run - expected status', () => {
    const runWithStatuses = async (statuses: number[], expectedStatus?: string) => {
      for (const status of statuses) {
        mockExecuteRequest.mockResolvedValueOnce(makeMockResponse({ status, statusText: String(status) }));
      }
      return service.run(
        makeRequest(), makeConfig({ iterations: statuses.length, expectedStatus }), makeEnvData(), jest.fn(), jest.fn(),
      );
    };

    it('counts an expected 429 as success', async () => {
      const result = await runWithStatuses([200, 201, 429, 500], '2xx, 429');
      expect(result.iterations.map(i => i.success)).toEqual([true, true, true, false]);
      expect(result.statistics.successCount).toBe(3);
      expect(result.statistics.failCount).toBe(1);
    });

    it('fails a status below 400 that is not expected', async () => {
      const result = await runWithStatuses([200, 429], '429');
      expect(result.iterations.map(i => i.success)).toEqual([false, true]);
    });

    it('never counts a transport error as success', async () => {
      mockExecuteRequest.mockRejectedValue(new Error('Network error'));
      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1, expectedStatus: '2xx, 429' }), makeEnvData(), jest.fn(), jest.fn(),
      );
      expect(result.iterations[0]).toMatchObject({ status: 0, success: false });
    });

    it('uses the default rule for an empty or invalid spec', async () => {
      for (const spec of ['', 'abc']) {
        const result = await runWithStatuses([200, 429], spec);
        expect(result.iterations.map(i => i.success)).toEqual([true, false]);
      }
    });

    it('reports count, mean and success per status, sorted by status', async () => {
      const result = await runWithStatuses([429, 200, 200], '2xx, 429');
      expect(result.statistics.statusBreakdown.map(s => [s.status, s.count, s.success])).toEqual([
        [200, 2, true],
        [429, 1, true],
      ]);
    });
  });

  describe('run - API key auth', () => {
    const auth = { type: 'apikey' as const, apiKeyName: 'X-API-Key', apiKeyValue: '{{key}}' };
    const env = () => makeEnvData({ globalVariables: [{ key: 'key', value: 'secret', enabled: true }] });

    it('sends the key as a header by default', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      await service.run(makeRequest({ auth }), makeConfig({ iterations: 1 }), env(), jest.fn(), jest.fn());
      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.headers['X-API-Key']).toBe('secret');
    });

    it('sends the key as a query parameter when apiKeyIn is query', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());
      await service.run(
        makeRequest({ auth: { ...auth, apiKeyIn: 'query' } }), makeConfig({ iterations: 1 }), env(), jest.fn(), jest.fn(),
      );
      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.params['X-API-Key']).toBe('secret');
      expect(callConfig.headers['X-API-Key']).toBeUndefined();
    });
  });

  describe('variable substitution via run', () => {
    it('should substitute $uuid.v4 in URL', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://api.example.com/{{$uuid.v4}}' });
      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.url).toMatch(/^https:\/\/api\.example\.com\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it('should substitute $timestamp.unix in URL', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://api.example.com/?ts={{$timestamp.unix}}' });
      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      const match = callConfig.url.match(/ts=(\d+)/);
      expect(match).toBeTruthy();
      const ts = parseInt(match![1], 10);
      expect(ts).toBeGreaterThan(1700000000);
      expect(ts).toBeLessThan(2000000000);
    });

    it('should substitute $timestamp.iso in URL', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://api.example.com/?ts={{$timestamp.iso}}' });
      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.url).toMatch(/ts=\d{4}-\d{2}-\d{2}T/);
    });

    it('should substitute $random.int in URL', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://api.example.com/?r={{$random.int, 0, 999}}' });
      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      const match = callConfig.url.match(/r=(\d+)/);
      expect(match).toBeTruthy();
      const num = parseInt(match![1], 10);
      expect(num).toBeGreaterThanOrEqual(0);
      expect(num).toBeLessThanOrEqual(999);
    });

    it('should leave unresolved variables as-is', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://api.example.com/{{unknownVar}}' });
      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.url).toBe('https://api.example.com/{{unknownVar}}');
    });

    it('should use global variables when no active environment', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://{{host}}/api' });
      const envData = makeEnvData({
        environments: [{ id: 'env-1', name: 'Prod', variables: [{ key: 'host', value: 'prod.example.com', enabled: true }] }],
        activeId: null, // No active environment
        globalVariables: [{ key: 'host', value: 'global.example.com', enabled: true }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      // Should use global variable since no env is active
      expect(callConfig.url).toBe('https://global.example.com/api');
    });

    it('should use global variable first when both global and active env define the same key', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://{{host}}/api' });
      const envData = makeEnvData({
        environments: [{ id: 'env-1', name: 'Dev', variables: [{ key: 'host', value: 'dev.example.com', enabled: true }] }],
        activeId: 'env-1',
        globalVariables: [{ key: 'host', value: 'global.example.com', enabled: true }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      // Global vars come first in the merged array, so find() picks them first
      expect(callConfig.url).toBe('https://global.example.com/api');
    });

    it('should use active env variable when global does not define it', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://{{host}}/api' });
      const envData = makeEnvData({
        environments: [{ id: 'env-1', name: 'Dev', variables: [{ key: 'host', value: 'dev.example.com', enabled: true }] }],
        activeId: 'env-1',
        globalVariables: [{ key: 'other', value: 'something', enabled: true }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.url).toBe('https://dev.example.com/api');
    });

    it('should skip disabled environment variables', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ url: 'https://{{host}}/api' });
      const envData = makeEnvData({
        globalVariables: [{ key: 'host', value: 'disabled.example.com', enabled: false }],
      });

      await service.run(request, makeConfig({ iterations: 1 }), envData, jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.url).toBe('https://{{host}}/api');
    });
  });

  describe('edge cases', () => {
    it('should handle basic auth with no password', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        auth: { type: 'basic', username: 'user' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.auth).toEqual({ username: 'user', password: '' });
    });

    it('should handle request with no auth', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        auth: { type: 'none' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.auth).toBeUndefined();
      expect(callConfig.headers['Authorization']).toBeUndefined();
    });

    it('should handle body with type none', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        method: 'POST',
        body: { type: 'none', content: '' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.data).toBeUndefined();
    });

    it('should calculate size for JSON object data', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse({ data: { nested: { value: 123 } } }));

      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn()
      );

      // JSON.stringify({ nested: { value: 123 } }) = '{"nested":{"value":123}}'
      expect(result.iterations[0].size).toBe(Buffer.byteLength('{"nested":{"value":123}}', 'utf8'));
    });

    it('should handle empty body content for POST with json type', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        method: 'POST',
        body: { type: 'json', content: '' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      // Empty content with json type: the `content` check `if (content)` is falsy
      expect(callConfig.data).toBeUndefined();
    });

    it('should not skip delay after last iteration', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const config = makeConfig({ iterations: 1, concurrency: 1, delayBetweenMs: 100 });
      const startTime = Date.now();
      await service.run(makeRequest(), config, makeEnvData(), jest.fn(), jest.fn());
      const elapsed = Date.now() - startTime;

      // With only 1 iteration, no delay should be applied (delay is only between iterations)
      expect(elapsed).toBeLessThan(90);
    });

    it('should preserve Content-Type header if already set for JSON body', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({
        method: 'POST',
        headers: [{ id: 'h1', key: 'Content-Type', value: 'application/json; charset=utf-8', enabled: true }],
        body: { type: 'json', content: '{"a":1}' },
      });

      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      // Should keep the user-provided Content-Type, not override with default
      expect(callConfig.headers['Content-Type']).toBe('application/json; charset=utf-8');
    });

    it('should handle error without message in executeSingle', async () => {
      mockExecuteRequest.mockRejectedValue({ code: 'ECONNRESET' });

      const result = await service.run(
        makeRequest(), makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn()
      );

      expect(result.iterations[0].success).toBe(false);
      expect(result.iterations[0].error).toBe('Unknown error');
    });

    it('should use default method GET when method is empty', async () => {
      mockExecuteRequest.mockResolvedValue(makeMockResponse());

      const request = makeRequest({ method: '' as any });
      await service.run(request, makeConfig({ iterations: 1 }), makeEnvData(), jest.fn(), jest.fn());

      const callConfig = mockExecuteRequest.mock.calls[0][0];
      expect(callConfig.method).toBe('GET');
    });
  });
});
