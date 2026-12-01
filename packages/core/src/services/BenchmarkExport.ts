import type {
  BenchmarkConfig,
  BenchmarkIteration,
  BenchmarkStatistics,
  RateLimitTestConfig,
  RateLimitTestVerdict,
} from '../types';
import { elapsedMs } from './benchmarkStatus';
import { maskIterationSecrets } from './benchmarkDetails';

export type BenchmarkExportFormat = 'json' | 'csv';

export interface BenchmarkExportInput {
  requestName: string;
  method: string;
  url: string;
  config: BenchmarkConfig;
  statistics: BenchmarkStatistics | null | undefined;
  iterations: BenchmarkIteration[];
  /** Set when the run was a rate limit test; written to the JSON export */
  rateLimitTest?: { config: RateLimitTestConfig; verdict: RateLimitTestVerdict | null };
}

/** What the Benchmark panel sends with an export request after a rate limit test. */
export interface RateLimitExportPayload {
  config: RateLimitTestConfig;
  verdict: RateLimitTestVerdict | null;
  /** The benchmark run the burst used, which names the captured headers */
  benchmarkConfig: BenchmarkConfig;
  statistics: BenchmarkStatistics | null;
  /** The burst, then the recovery request when there was one */
  iterations: BenchmarkIteration[];
}

export interface BenchmarkExportFile {
  content: string;
  fileName: string;
}

/**
 * Build the file written by **Export JSON** and **Export CSV** on the Benchmark panel.
 * Both apps share this so the two exports stay identical.
 */
export function buildBenchmarkExport(format: BenchmarkExportFormat, input: BenchmarkExportInput): BenchmarkExportFile {
  const baseName = (input.requestName || 'benchmark').replace(/[^a-zA-Z0-9]/g, '_');

  if (format === 'csv') {
    const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
    const captured = input.config.captureHeaders ?? [];
    const elapsed = elapsedMs(input.iterations);
    const header = ['#,Elapsed(ms),Status,StatusText,Duration(ms),Size,Success,Error', ...captured.map(quote)].join(',');
    const rows = input.iterations.map((r, i) =>
      [
        `${r.iteration ?? i + 1},${elapsed[i]},${r.status},${r.statusText || ''},${r.duration},${r.size},${r.success ? 'Yes' : 'No'},${quote(r.error || '')}`,
        ...captured.map((name) => quote(r.headers?.[name] ?? '')),
      ].join(','),
    );
    return { content: [header, ...rows].join('\n'), fileName: `${baseName}_benchmark.csv` };
  }

  const content = JSON.stringify(
    {
      requestName: input.requestName,
      method: input.method,
      url: input.url,
      config: input.config,
      statistics: input.statistics ?? null,
      ...(input.rateLimitTest ? { rateLimitTest: input.rateLimitTest } : {}),
      // Exported files get shared, so credentials in response headers are masked.
      // Body previews are written as received.
      iterations: maskIterationSecrets(input.iterations),
    },
    null,
    2,
  );
  return { content, fileName: `${baseName}_benchmark.json` };
}
