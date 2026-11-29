import { findHeaderKey } from '../utils/headers';
import type { BenchmarkIteration, BenchmarkStatusStat } from '../types';

export interface StatusMatcher {
  matches(status: number): boolean;
}

/**
 * Parse an expected-status spec such as `"2xx, 429"`.
 * Accepts comma-separated exact codes (100 to 599) and classes (`1xx` to `5xx`).
 * Returns `null` for an empty spec, which means "use the default rule".
 * Status 0 (a transport error) never matches.
 */
export function parseExpectedStatus(spec: string | undefined | null): StatusMatcher | { error: string } | null {
  const parts = (spec ?? '')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;

  const codes = new Set<number>();
  const classes = new Set<number>();
  for (const part of parts) {
    if (/^[1-5]xx$/.test(part)) {
      classes.add(Number(part[0]));
    } else if (/^[1-5]\d\d$/.test(part)) {
      codes.add(Number(part));
    } else {
      return { error: `"${part}" is not a status code (429) or a class (2xx)` };
    }
  }

  return {
    matches: (status: number) => status > 0 && (codes.has(status) || classes.has(Math.floor(status / 100))),
  };
}

/** Whether `parseExpectedStatus` returned an error. */
export function isStatusSpecError(parsed: StatusMatcher | { error: string } | null): parsed is { error: string } {
  return parsed !== null && 'error' in parsed;
}

/**
 * Pick the named response headers, matching names in any letter case.
 * Keys in the result are the names as given. Headers the response lacks are left out.
 */
export function pickHeaders(
  all: Record<string, unknown> | undefined | null,
  names: string[] | undefined,
): Record<string, string> | undefined {
  if (!names || names.length === 0) return undefined;
  const picked: Record<string, string> = {};
  for (const name of names) {
    const key = findHeaderKey(all, name);
    if (key === undefined) continue;
    const value = (all as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    picked[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return picked;
}

/** Each iteration's send time as an offset in ms from the earliest iteration. */
export function elapsedMs(iterations: Pick<BenchmarkIteration, 'timestamp'>[]): number[] {
  if (iterations.length === 0) return [];
  let first = Infinity;
  for (const it of iterations) {
    if (it.timestamp < first) first = it.timestamp;
  }
  return iterations.map((it) => it.timestamp - first);
}

/** Count and mean duration per status, sorted by status ascending. */
export function computeStatusBreakdown(
  iterations: Pick<BenchmarkIteration, 'status' | 'duration' | 'success'>[],
): BenchmarkStatusStat[] {
  const byStatus = new Map<number, { count: number; sum: number; success: boolean }>();
  for (const it of iterations) {
    const entry = byStatus.get(it.status);
    if (entry) {
      entry.count++;
      entry.sum += it.duration;
    } else {
      byStatus.set(it.status, { count: 1, sum: it.duration, success: it.success });
    }
  }
  return Array.from(byStatus.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([status, e]) => ({
      status,
      count: e.count,
      mean: Math.round((e.sum / e.count) * 100) / 100,
      success: e.success,
    }));
}
