import { buildBenchmarkExport } from './BenchmarkExport';
import type { BenchmarkIteration } from '../types';

const iterations: BenchmarkIteration[] = [
  { iteration: 1, status: 200, statusText: 'OK', duration: 120, size: 42, success: true, timestamp: 1 },
  { iteration: 2, status: 0, statusText: 'Error', duration: 5, size: 0, success: false, error: 'socket "hang up"', timestamp: 2 },
];

const input = {
  requestName: 'Get Users',
  method: 'GET',
  url: 'https://api.example.com/users',
  config: { iterations: 2, concurrency: 1, delayBetweenMs: 0 },
  statistics: null,
  iterations,
};

describe('buildBenchmarkExport', () => {
  it('writes one CSV row per iteration and quotes the error column', () => {
    const file = buildBenchmarkExport('csv', input);
    expect(file.fileName).toBe('Get_Users_benchmark.csv');
    expect(file.content.split('\n')).toEqual([
      '#,Elapsed(ms),Status,StatusText,Duration(ms),Size,Success,Error',
      '1,0,200,OK,120,42,Yes,""',
      '2,1,0,Error,5,0,No,"socket ""hang up"""',
    ]);
  });

  it('numbers rows by iteration and measures elapsed time from the earliest request', () => {
    const file = buildBenchmarkExport('csv', {
      ...input,
      iterations: [
        { iteration: 2, status: 200, statusText: 'OK', duration: 9, size: 1, success: true, timestamp: 1310 },
        { iteration: 1, status: 200, statusText: 'OK', duration: 7, size: 1, success: true, timestamp: 1000 },
      ],
    });
    expect(file.content.split('\n').slice(1)).toEqual(['2,310,200,OK,9,1,Yes,""', '1,0,200,OK,7,1,Yes,""']);
  });

  it('appends one quoted column per captured header', () => {
    const file = buildBenchmarkExport('csv', {
      ...input,
      config: { ...input.config, captureHeaders: ['X-RateLimit-Remaining', 'Retry-After'] },
      iterations: [
        { ...iterations[0], headers: { 'X-RateLimit-Remaining': '0', 'Retry-After': '60' } },
        { ...iterations[1] },
      ],
    });
    expect(file.content.split('\n')).toEqual([
      '#,Elapsed(ms),Status,StatusText,Duration(ms),Size,Success,Error,"X-RateLimit-Remaining","Retry-After"',
      '1,0,200,OK,120,42,Yes,"","0","60"',
      '2,1,0,Error,5,0,No,"socket ""hang up""","",""',
    ]);
  });

  it('writes the request, config, statistics and iterations as JSON', () => {
    const file = buildBenchmarkExport('json', input);
    expect(file.fileName).toBe('Get_Users_benchmark.json');
    const parsed = JSON.parse(file.content);
    expect(parsed.requestName).toBe('Get Users');
    expect(parsed.method).toBe('GET');
    expect(parsed.url).toBe(input.url);
    expect(parsed.config).toEqual(input.config);
    expect(parsed.statistics).toBeNull();
    expect(parsed.iterations).toHaveLength(2);
  });

  it('adds the rate limit test and its verdict to the JSON only when there is one', () => {
    expect(JSON.parse(buildBenchmarkExport('json', input).content)).not.toHaveProperty('rateLimitTest');

    const rateLimitTest = {
      config: { limit: 3, windowSeconds: 60, extraRequests: 2, intervalMs: 0, limitedStatus: 429, checkRecovery: false },
      verdict: { passed: true, summary: '3 requests accepted, first 429 at request 4 (+300ms)', checks: [] },
    };
    const parsed = JSON.parse(buildBenchmarkExport('json', { ...input, rateLimitTest }).content);
    expect(parsed.rateLimitTest).toEqual(rateLimitTest);
  });

  it('falls back to a generic file name when the request has no name', () => {
    expect(buildBenchmarkExport('json', { ...input, requestName: '' }).fileName).toBe('benchmark_benchmark.json');
  });
});
