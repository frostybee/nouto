import type { Command } from 'commander';
import * as fs from 'fs/promises';
import * as path from 'path';
import chalk from 'chalk';
import { CollectionLoader, CliError } from '../services/collection-loader';
import { EXIT } from '../lib/exit-codes';
import {
  BenchmarkService,
  applyEnvVarOverrides,
  collectScopedVariables,
  parseExpectedStatus,
  isStatusSpecError,
  resolveRequestWithInheritance,
  validateRateLimitTest,
  buildBurstConfig,
  buildRecoveryConfig,
  recoveryWaitMs,
  evaluateRateLimitTest,
  hasLimitedResponse,
  applyRateLimitExpectations,
  describeRateLimitTest,
  maskIterationSecrets,
} from '@nouto/core/services';
import type {
  EnvironmentsData,
  EnvironmentVariable,
  BenchmarkConfig,
  BenchmarkIteration,
  RateLimitCheckState,
  RateLimitTestConfig,
  SavedRequest,
} from '@nouto/core';
import { findRequestRecursive, getAllRequestsFromItems } from '@nouto/core/services';

interface BenchmarkOptions {
  env?: string;
  envName?: string;
  envVar?: string[];
  envFile?: string;
  request: string;
  iterations?: string;
  concurrency?: string;
  delay?: string;
  captureHeader?: string[];
  expectStatus?: string;
  rateLimit?: string;
  window?: string;
  extra?: string;
  interval?: string;
  limitedStatus?: string;
  extraHeader?: string[];
  checkRecovery?: boolean;
  reporter: string;
  output?: string;
  insecure?: boolean;
  cacert?: string;
  proxy?: string;
  noproxy?: boolean;
  verbose?: boolean;
}

export function registerBenchmarkCommand(program: Command): void {
  program
    .command('benchmark')
    .description('Benchmark a single request with multiple iterations')
    .argument('<collection-file>', 'Path to collection JSON file')
    .requiredOption('--request <name-or-id>', 'Request name or ID within the collection')
    .option('-e, --env <file>', 'Environment file (Nouto JSON)')
    .option('-n, --env-name <name>', 'Environment name to activate')
    .option('--env-var <pairs...>', 'Override variables (KEY=VALUE, repeatable)')
    .option('--env-file <file>', 'Load variables from .env file (dotenv format)')
    .option('-i, --iterations <n>', 'Number of iterations', '100')
    .option('-c, --concurrency <n>', 'Concurrent requests', '1')
    .option('--delay <ms>', 'Delay between iterations in milliseconds', '0')
    .option(
      '--capture-header <name>',
      'Response header to record per iteration (repeatable)',
      (name: string, names: string[]) => [...names, name],
      [] as string[],
    )
    .option('--expect-status <spec>', 'Statuses that count as success, e.g. "2xx,429" (default: below 400)')
    .option('--rate-limit <n>', 'Run a rate limit test: the number of requests the API allows per window')
    .option('--window <s>', 'Rate limit test: window length in seconds (default: 60)')
    .option('--extra <n>', 'Rate limit test: requests to send beyond the limit (default: 2)')
    .option('--interval <ms>', 'Rate limit test: fixed time between request starts (default: 0)')
    .option('--limited-status <code>', 'Rate limit test: status of a limited response (default: 429)')
    .option(
      '--extra-header <name>',
      'Rate limit test: response header to record besides the standard rate limit headers (repeatable)',
      (name: string, names: string[] | undefined) => [...(names ?? []), name],
    )
    .option('--check-recovery', 'Rate limit test: wait for the limit to reset, then send one more request')
    .option('-r, --reporter <type>', 'Reporter: cli, json', 'cli')
    .option('-o, --output <file>', 'Output file')
    .option('--insecure', 'Disable SSL certificate verification')
    .option('--cacert <file>', 'Custom CA certificate file path')
    .option('--proxy <url>', 'HTTP/HTTPS/SOCKS5 proxy URL')
    .option('--noproxy', 'Disable all proxy settings')
    .option('--verbose', 'Show detailed request/response information')
    .action(async (collectionFile: string, options: BenchmarkOptions, command: Command) => {
      try {
        await executeBenchmark(collectionFile, options, command);
      } catch (err: any) {
        const exitCode = err instanceof CliError ? err.exitCode : EXIT.OTHER_ERROR;
        console.error(`\n  Error: ${err.message}\n`);
        process.exit(exitCode);
      }
    });
}

function findRequestByNameOrId(collection: any, nameOrId: string): SavedRequest | null {
  // Try by ID first
  const byId = findRequestRecursive(collection.items, nameOrId);
  if (byId) return byId;

  // Try by name
  const allRequests = getAllRequestsFromItems(collection.items);
  return allRequests.find(r => r.name.toLowerCase() === nameOrId.toLowerCase()) || null;
}

async function executeBenchmark(collectionFile: string, options: BenchmarkOptions, command: Command): Promise<void> {
  // Check the option combination before reading any file
  const rateLimitTest = parseRateLimitOptions(options, command);

  let collection = await CollectionLoader.loadCollection(collectionFile);

  let envData: EnvironmentsData = { environments: [], activeId: null, globalVariables: [] };
  if (options.env) {
    envData = await CollectionLoader.loadEnvironments(options.env);
  }

  if (options.envFile) {
    const envFileVars = await CollectionLoader.loadDotEnvFile(options.envFile);
    envData.globalVariables = [...envFileVars, ...(envData.globalVariables || [])];
  }

  if (options.envName) {
    const env = envData.environments.find(
      e => e.name.toLowerCase() === options.envName!.toLowerCase(),
    );
    if (!env) {
      const available = envData.environments.map(e => e.name).join(', ');
      throw new CliError(
        `Environment "${options.envName}" not found. Available: ${available || 'none'}`,
        EXIT.ENV_NOT_FOUND,
      );
    }
    envData.activeId = env.id;
  }

  // --env-var pairs win over every other source. The dotenv variables are
  // already part of the globals here, so they are covered too.
  if (options.envVar && options.envVar.length > 0) {
    const overrides = CollectionLoader.parseEnvVarOverrides(options.envVar);
    const applied = applyEnvVarOverrides(envData, overrides, { collection });
    envData = applied.envData;
    collection = applied.collection ?? collection;
  }

  const request = findRequestByNameOrId(collection, options.request);
  if (!request) {
    throw new CliError(`Request "${options.request}" not found in collection`, EXIT.REQUEST_NOT_FOUND);
  }

  const colVars = collectScopedVariables(collection, request.id);

  // Apply the auth and headers the request inherits from its folders and collection
  const inherited = resolveRequestWithInheritance(collection, request.id);
  const effectiveRequest: SavedRequest = inherited
    ? { ...request, auth: inherited.auth, headers: inherited.headers }
    : request;

  if (rateLimitTest) {
    await executeRateLimitTest(rateLimitTest, effectiveRequest, envData, colVars, options);
    return;
  }

  const expectedStatus = (options.expectStatus || '').trim();
  const parsedStatus = parseExpectedStatus(expectedStatus);
  if (isStatusSpecError(parsedStatus)) {
    throw new CliError(`Invalid --expect-status: ${parsedStatus.error}`, EXIT.OTHER_ERROR);
  }

  const captureHeaders = (options.captureHeader || []).map(name => name.trim()).filter(name => name.length > 0);

  const config: BenchmarkConfig = {
    iterations: parseInt(options.iterations || '100', 10),
    concurrency: parseInt(options.concurrency || '1', 10),
    delayBetweenMs: parseInt(options.delay || '0', 10),
    ...(captureHeaders.length > 0 ? { captureHeaders } : {}),
    ...(expectedStatus ? { expectedStatus } : {}),
  };

  console.log();
  console.log(`  Benchmarking ${chalk.bold(request.name)} (${request.method} ${request.url})`);
  console.log(`  Iterations: ${config.iterations}, Concurrency: ${config.concurrency}`);
  console.log();

  const service = new BenchmarkService();
  const result = await service.run(
    effectiveRequest,
    config,
    envData,
    (current, total) => {
      if (options.reporter === 'cli') {
        process.stdout.write(`\r  Progress: ${current}/${total}`);
      }
    },
    () => {},
    colVars,
  );

  if (options.reporter === 'cli') {
    process.stdout.write('\r' + ' '.repeat(40) + '\r');
    const s = result.statistics;
    console.log(chalk.dim('  ─────────────────────────────────'));
    console.log(`  Results:     ${chalk.green(String(s.successCount))} passed, ${s.failCount > 0 ? chalk.red(String(s.failCount)) : '0'} failed`);
    console.log(`  Total:       ${(s.totalDuration / 1000).toFixed(2)}s`);
    console.log(`  RPS:         ${s.requestsPerSecond.toFixed(1)} req/s`);
    const statusCodes = s.statusBreakdown
      .map(stat => `${stat.status === 0 ? 'Error' : stat.status} ×${stat.count} (${Math.round(stat.mean)}ms)`)
      .join(', ');
    console.log(`  Statuses:    ${statusCodes || 'none'}`);
    console.log();
    console.log(`  Min:         ${s.min}ms`);
    console.log(`  Max:         ${s.max}ms`);
    console.log(`  Mean:        ${s.mean.toFixed(1)}ms`);
    console.log(`  Median:      ${s.median}ms`);
    console.log(`  p90:         ${s.p90}ms`);
    console.log(`  p95:         ${s.p95}ms`);
    console.log(`  p99:         ${s.p99}ms`);
    console.log();
  } else {
    const output = JSON.stringify(result, null, 2);
    if (options.output) {
      await fs.writeFile(path.resolve(options.output), output, 'utf-8');
      console.log(`  Report written to: ${options.output}\n`);
    } else {
      process.stdout.write(output);
    }
  }

  process.exit(result.statistics.failCount > 0 ? 1 : 0);
}

// --- Rate limit test ---

const RATE_LIMIT_ONLY_FLAGS: [keyof BenchmarkOptions, string][] = [
  ['window', '--window'],
  ['extra', '--extra'],
  ['interval', '--interval'],
  ['limitedStatus', '--limited-status'],
  ['extraHeader', '--extra-header'],
  ['checkRecovery', '--check-recovery'],
];

// Settings of a plain benchmark, which a rate limit test derives itself
const BENCHMARK_ONLY_FLAGS: [string, string][] = [
  ['iterations', '--iterations'],
  ['concurrency', '--concurrency'],
  ['delay', '--delay'],
  ['expectStatus', '--expect-status'],
  ['captureHeader', '--capture-header'],
];

/** Read the --rate-limit options. Returns null for a plain benchmark. */
function parseRateLimitOptions(options: BenchmarkOptions, command: Command): RateLimitTestConfig | null {
  if (options.rateLimit === undefined) {
    const stray = RATE_LIMIT_ONLY_FLAGS.find(([key]) => options[key] !== undefined);
    if (stray) throw new CliError(`${stray[1]} needs --rate-limit`, EXIT.OTHER_ERROR);
    return null;
  }

  const conflict = BENCHMARK_ONLY_FLAGS.find(([key]) => command.getOptionValueSource(key) === 'cli');
  if (conflict) {
    throw new CliError(
      `${conflict[1]} can't be used with --rate-limit. A rate limit test sets it from the limit.`,
      EXIT.OTHER_ERROR,
    );
  }

  const number = (value: string | undefined, fallback: number) => (value === undefined ? fallback : Number(value));
  const test: RateLimitTestConfig = {
    limit: Number(options.rateLimit),
    windowSeconds: number(options.window, 60),
    extraRequests: number(options.extra, 2),
    intervalMs: number(options.interval, 0),
    limitedStatus: number(options.limitedStatus, 429),
    ...(options.extraHeader ? { extraHeaders: options.extraHeader } : {}),
    checkRecovery: options.checkRecovery === true,
  };
  const error = validateRateLimitTest(test);
  if (error) throw new CliError(`Invalid rate limit test: ${error}`, EXIT.OTHER_ERROR);
  return test;
}

const CHECK_MARKS: Record<RateLimitCheckState, string> = {
  pass: chalk.green('PASS'),
  fail: chalk.red('FAIL'),
  warn: chalk.yellow('WARN'),
  skipped: chalk.dim('SKIP'),
};

async function executeRateLimitTest(
  test: RateLimitTestConfig,
  request: SavedRequest,
  envData: EnvironmentsData,
  colVars: EnvironmentVariable[],
  options: BenchmarkOptions,
): Promise<void> {
  const cli = options.reporter === 'cli';
  const total = test.limit + test.extraRequests;

  console.log();
  console.log(`  Rate limit test: ${chalk.bold(request.name)} (${request.method} ${request.url})`);
  console.log(`  Limit: ${test.limit} per ${test.windowSeconds}s, sending ${total} requests`);
  console.log();

  const service = new BenchmarkService();
  const progress = (current: number, of: number) => {
    if (cli) process.stdout.write(`\r  Progress: ${current}/${of}`);
  };

  // A rate limit test is one or two benchmark runs: the burst, then one request after a wait
  const burst = await service.run(request, buildBurstConfig(test), envData, progress, () => {}, colVars);
  if (cli) process.stdout.write('\r' + ' '.repeat(40) + '\r');

  let recoveryIteration: BenchmarkIteration | undefined;
  let waitedMs: number | undefined;
  if (test.checkRecovery && hasLimitedResponse(test, burst.iterations)) {
    const { waitMs, source } = recoveryWaitMs(test, burst.iterations, Date.now());
    waitedMs = waitMs;
    const reason = source === 'retry-after' ? 'from Retry-After' : 'one full window';
    console.log(`  Waiting ${Math.ceil(waitMs / 1000)}s for the limit to reset (${reason})...`);
    await new Promise(resolve => setTimeout(resolve, waitMs));

    const recovery = await service.run(request, buildRecoveryConfig(test), envData, () => {}, () => {}, colVars);
    if (recovery.iterations[0]) {
      recoveryIteration = { ...recovery.iterations[0], iteration: burst.iterations.length + 1 };
    }
  }

  const verdict = evaluateRateLimitTest(test, burst.iterations, { recoveryIteration });

  if (cli) {
    const statusCodes = burst.statistics.statusBreakdown
      .map(stat => `${stat.status === 0 ? 'Error' : stat.status} ×${stat.count} (${Math.round(stat.mean)}ms)`)
      .join(', ');
    console.log(chalk.dim('  ─────────────────────────────────'));
    console.log(`  Verdict:     ${verdict.passed ? chalk.green('PASS') : chalk.red('FAIL')}`);
    console.log(`  Summary:     ${verdict.summary}`);
    console.log(`  Tested:      ${describeRateLimitTest(test)}`);
    console.log(`  Statuses:    ${statusCodes || 'none'}`);
    console.log();
    for (const check of verdict.checks) {
      console.log(`  ${CHECK_MARKS[check.state]}  ${check.label}`);
      console.log(chalk.dim(`        ${check.detail}`));
    }
    if (verdict.hint) {
      console.log();
      console.log(`  ${chalk.yellow('Hint:')} ${verdict.hint}`);
    }
    console.log();
  } else {
    const output = JSON.stringify(
      {
        ...burst,
        // Each iteration's `success` says whether it did what the test expected of it.
        // Reports end up in CI logs, so credentials in response headers are masked.
        iterations: maskIterationSecrets(
          applyRateLimitExpectations(
            test,
            recoveryIteration ? [...burst.iterations, recoveryIteration] : burst.iterations,
            burst.iterations.length,
          ),
        ),
        rateLimitTest: { config: test, verdict, ...(waitedMs !== undefined ? { waitedMs } : {}) },
      },
      null,
      2,
    );
    if (options.output) {
      await fs.writeFile(path.resolve(options.output), output, 'utf-8');
      console.log(`  Report written to: ${options.output}\n`);
    } else {
      process.stdout.write(output);
    }
  }

  process.exit(verdict.passed ? 0 : 1);
}
