import type { BenchmarkConfig, BenchmarkIteration, BenchmarkStatistics } from '../types';
import { elapsedMs } from './benchmarkStatus';

export type BenchmarkExportFormat = 'json' | 'csv';

export interface BenchmarkExportInput {
  requestName: string;
  method: string;
  url: string;
  config: BenchmarkConfig;
  statistics: BenchmarkStatistics | null | undefined;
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
      iterations: input.iterations,
    },
    null,
    2,
  );
  return { content, fileName: `${baseName}_benchmark.json` };
}
