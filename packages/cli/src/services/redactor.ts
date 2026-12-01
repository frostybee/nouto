import { redactHeaders } from '@nouto/core';

// The header list and masking live in @nouto/core so the Benchmark export uses the same rules
export { redactHeaders };

export function redactReportResults(results: any[]): void {
  for (const r of results) {
    if (r.requestHeaders) {
      r.requestHeaders = redactHeaders(r.requestHeaders);
    }
    if (r.responseHeaders) {
      r.responseHeaders = redactHeaders(r.responseHeaders);
    }
  }
}
