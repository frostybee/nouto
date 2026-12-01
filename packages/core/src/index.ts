// @nouto/core - Shared types, utilities, and pure logic
// Single source of truth for all type definitions shared between
// the VS Code extension and webview (and future standalone desktop app).

// Types
export * from './types';

// Utilities
export * from './utils/content-type';
export * from './utils/dynamic-variables';
export * from './utils/errors';
export * from './utils/formatters';
export * from './utils/url-params';
export * from './utils/validation';
export * from './utils/json';
export * from './utils/set-cookie';
export * from './utils/headers';
export * from './utils/redact';

// Codegen
export * from './codegen';

// Parsers
export * from './parsers/curl-parser';

// OpenAPI operation inventory. Exposed from the browser-safe root entry (not
// only from ./services, which pulls in Node-only dependencies) so webviews can
// enumerate operations exactly as the host does, with identical ordering and
// JSON Pointers.
export { listOpenApiOperations, detectOpenApiVersion, resolveOpenApiVersion } from './services/openapi/analyze';
export type { ResolvedOpenApiVersion } from './services/openapi/analyze';
export type { OpenApiOperationSummary, OpenApiVersion } from './services/openapi/types';

// JSON Schema inference from response bodies. Browser-safe (pure, type-only
// imports) so the response viewer webview can infer client-side for
// "Copy as JSON Schema" without a host round trip.
export { inferJsonSchema, inferJsonSchemaFromSamples } from './services/openapi/schemaInference';
export type { SchemaInferenceDialect, SchemaInferenceOptions } from './services/openapi/schemaInference';
export { deriveSchemaName, classifyPathSegment } from './services/openapi/specNaming';
export type { PathSegmentClass } from './services/openapi/specNaming';

// Benchmark status helpers. Browser-safe (pure) so the Benchmark panel can
// validate the expected-status field and compute elapsed offsets itself.
export {
  parseExpectedStatus,
  isStatusSpecError,
  pickHeaders,
  elapsedMs,
  computeStatusBreakdown,
} from './services/benchmarkStatus';
export type { StatusMatcher } from './services/benchmarkStatus';

// Rate limit test helpers. Browser-safe (pure): the Benchmark panel builds the
// runs and computes the verdict itself, so the desktop backend needs no port.
export {
  RATE_LIMIT_HEADERS,
  DEFAULT_RATE_LIMIT_TEST,
  validateRateLimitTest,
  buildBurstConfig,
  buildRecoveryConfig,
  recoveryWaitMs,
  parseRetryAfterMs,
  evaluateRateLimitTest,
  hasLimitedResponse,
  rateLimitCaptureHeaders,
  rateLimitExpectations,
  applyRateLimitExpectations,
  countRateLimitOutcomes,
  describeRateLimitTest,
  rateLimitKeepsDetails,
} from './services/rateLimitTest';
export {
  DETAILS_MAX_REQUESTS,
  DETAILS_BODY_PREVIEW_CHARS,
  DETAILS_MAX_HEADERS,
  DETAILS_HEADER_VALUE_CHARS,
  buildResponseDetails,
  truncateText,
  maskIterationSecrets,
} from './services/benchmarkDetails';
export type { RateLimitEvaluationOptions } from './services/rateLimitTest';
