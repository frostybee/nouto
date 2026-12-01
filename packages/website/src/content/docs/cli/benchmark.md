---
title: "CLI: Benchmark"
description: Send one saved request repeatedly from the Nouto CLI to report latency percentiles, requests per second, and status codes, or to test a rate limit.
sidebar:
  order: 2
---

The `nouto benchmark` command sends one request from a collection file many times and reports its latency statistics: minimum, maximum, mean, median, and the 90th, 95th, and 99th percentiles. It also reports how many responses returned each status code.

## Usage

```bash
nouto benchmark <collection-file> --request <name-or-id> [options]
```

## Options

`nouto benchmark` accepts these options:

| Option | Description | Default |
|--------|-------------|---------|
| `--request <name-or-id>` | Request to benchmark. Required. Matches the request ID first, then the name, ignoring case. | None |
| `-e, --env <file>` | Environment file to load. See [environment files](/cli/configuration#environment-files). | None |
| `-n, --env-name <name>` | Environment to activate. The match ignores case. | The environment set as `activeId` in the file, if any |
| `--env-var <KEY=VALUE...>` | Set variables, overriding the same names from any other source. Accepts several pairs, and you can repeat the flag. | None |
| `--env-file <file>` | Load variables from a dotenv file | None |
| `-i, --iterations <n>` | Number of times to send the request | `100` |
| `-c, --concurrency <n>` | Number of requests to send at the same time | `1` |
| `--delay <ms>` | Wait after each response before the next request, in milliseconds. With `--concurrency` above `1`, the wait is between batches. | `0` |
| `--capture-header <name>` | Response header to record for each iteration. Repeat the flag for several headers. The values appear in the JSON output. | None |
| `--expect-status <spec>` | Statuses that count as success: codes such as `429` and classes such as `2xx`, separated by commas | Any status below 400 |
| `-r, --reporter <type>` | Output format: `cli` or `json` | `cli` |
| `-o, --output <file>` | File for the JSON output. Ignored with `--reporter cli`. | stdout |

`benchmark` also accepts `--insecure`, `--cacert`, `--proxy`, `--noproxy`, and `--verbose`, but it doesn't apply them. Benchmark requests always verify TLS certificates and connect without a proxy.

## How the benchmark sends the request

The benchmark sends the saved request with less processing than [`nouto run`](/cli/run):

- It resolves variables in the URL, query parameters, headers, body, and auth fields. See [variable precedence](/cli/configuration#variable-precedence).
- It applies Basic, Bearer Token, and API Key auth, including auth the request inherits from a folder or the collection. Other auth types aren't applied.
- It sends the headers set on the collection and on the request's folders along with the request's own headers.
- It doesn't run scripts or assertions.
- An iteration succeeds when the response status is below 400, or when the status is listed in `--expect-status`. Connection errors and timeouts always count as failures.
- Each request times out after 30 seconds.

## Example

Send the `Get Users` request 500 times, 10 at a time:

```bash
nouto benchmark api-tests.nouto.json \
  --request "Get Users" \
  --iterations 500 \
  --concurrency 10
```

The command prints a summary like this:

```text
  Benchmarking Get Users (GET https://api.example.com/users)
  Iterations: 500, Concurrency: 10

  ─────────────────────────────────
  Results:     498 passed, 2 failed
  Total:       12.34s
  RPS:         40.5 req/s
  Statuses:    200 ×498 (24ms), 503 ×2 (187ms)

  Min:         18ms
  Max:         342ms
  Mean:        24.7ms
  Median:      22ms
  p90:         31ms
  p95:         45ms
  p99:         198ms
```

`Total` is the wall-clock time of the whole benchmark, and `RPS` is the number of iterations divided by that time. `Statuses` lists each response status with the number of responses and their mean response time. Requests that got no response are listed as `Error`. The latency statistics include failed iterations.

## Test a rate limit

Pass `--rate-limit` to run a rate limit test in place of a benchmark. The test sends more requests than the limit allows, checks which ones the API accepts, and exits with `0` only when the limit is enforced.

These options apply only with `--rate-limit`:

| Option | Description | Default |
|--------|-------------|---------|
| `--rate-limit <n>` | Number of requests the API allows per window. Turns the test on. | None |
| `--window <s>` | Length of the window in seconds | `60` |
| `--extra <n>` | Requests to send beyond the limit | `2` |
| `--interval <ms>` | Time between the start of one request and the start of the next. With `0`, each request is sent when the previous one finishes. | `0` |
| `--limited-status <code>` | Status the API returns for a limited request | `429` |
| `--check-recovery` | Wait for the limit to reset, then send one more request | Off |
| `--extra-header <name>` | Response header to record besides the standard rate limit headers. Repeat the flag for several headers. The values appear in the JSON output. | None |

`--rate-limit` can't be combined with `--iterations`, `--concurrency`, `--delay`, `--expect-status`, or `--capture-header`. The test sets those itself.

This example tests an endpoint that allows 3 requests per minute:

```bash
nouto benchmark api-tests.nouto.json \
  --request "Get Users" \
  --rate-limit 3 \
  --window 60
```

The command prints the verdict and one line per check:

```text
  Rate limit test: Get Users (GET https://api.example.com/users)
  Limit: 3 per 60s, sending 5 requests

  ─────────────────────────────────
  Verdict:     PASS
  Summary:     3 requests accepted, first 429 at request 4 (+12ms), Retry-After: 60
  Tested:      limit of 3 requests per 60s, 5 requests sent, each request sent when the previous one finished, limited status 429, recovery check off
  Statuses:    200 ×3 (3ms), 429 ×2 (1ms)

  PASS  Exactly 3 requests accepted before the first 429
        3 requests accepted, then request 4 returned 429
  PASS  Every later request returns 429
        2 requests returned 429
  PASS  Retry-After on limited responses
        Retry-After: 60
  PASS  X-RateLimit-Remaining counts down to 0
        Values on accepted requests: 2, 1, 0
  PASS  X-RateLimit-Limit is 3
        Every response reports a limit of 3
  PASS  X-RateLimit-Reset is within the window and agrees with Retry-After
        X-RateLimit-Reset: 1796096072
  PASS  All requests sent within one window
        Sent over 0.01s, inside the 60s window
  SKIP  The limit resets after the wait
        Check recovery is off
```

The verdict is `PASS` when exactly `--rate-limit` requests are accepted, every later request returns the limited status, and the recovery request is accepted if `--check-recovery` is set. A request counts as accepted when its status is below 500 and isn't the limited status, so a 401 from `/login` counts. The `Retry-After`, `X-RateLimit-Remaining`, `X-RateLimit-Limit`, `X-RateLimit-Reset`, and window checks are reported but don't change the verdict. A `WARN` on the window check means sending took as long as the window, so the limit may have reset during the test: pass `--interval` to send the requests without waiting for responses. [Read the verdict](/features/benchmarking#read-the-verdict) describes each check.

With `--check-recovery`, the command waits for the `Retry-After` value of the last limited response plus one second, or one full window plus one second when the API doesn't send the header. A 60-second window makes the command run for about a minute.

For some common results, such as no request being limited or the window restarting during the test, the command prints a `Hint:` line after the checks. [Read the verdict](/features/benchmarking#read-the-verdict) lists them.

With `--reporter json`, the output is the benchmark result of the requests, with the recovery request appended to `iterations` and a `rateLimitTest` object that holds the settings (`config`), the `verdict`, and `waitedMs` when the command waited. In `iterations`, `success` is `true` when the request did what the test expected: accepted for the first `--rate-limit` requests and the recovery request, limited for the rest. The verdict's `hint` field holds the hint, when there is one.

For a test of up to 200 requests, each iteration also has a `details` object:

| Field | Content |
|-------|---------|
| `headers` | Every response header. The values of headers that carry credentials, such as `set-cookie` and `authorization`, are masked, for example `sess***Only`. |
| `contentType` | The response's content type, when it has one |
| `bodyKind` | `json`, `text`, `binary`, or `empty` |
| `body` | The first 8,000 characters of the body, with JSON indented. Absent for binary and empty bodies. |
| `bodyTruncated`, `headersTruncated` | `true` when the body preview or the headers were cut |

The body preview is not masked. If your API returns tokens in response bodies, treat the JSON output as sensitive.

### Check statuses without a verdict

To record rate limit headers during an ordinary benchmark, or to accept 429 responses without asserting how many there are, use `--expect-status` and `--capture-header`:

```bash
nouto benchmark api-tests.nouto.json \
  --request "Get Users" \
  --iterations 5 \
  --expect-status "2xx,429" \
  --capture-header X-RateLimit-Remaining \
  --capture-header Retry-After
```

The command exits with `0` when every response is a 2xx or a 429. It doesn't check how many responses returned each status, so an endpoint that never limits also exits with `0`.

## Concurrency

With `--concurrency 1`, the benchmark sends one request at a time, which measures latency without contention.

With a higher value, the benchmark sends the iterations in batches of that size. It waits for every request in a batch to finish before it starts the next batch, so one slow response holds up the whole batch.

## JSON output

Use `--reporter json` with `--output` to save the results for a dashboard or a CI job:

```bash
nouto benchmark api-tests.nouto.json \
  --request "Get Users" \
  --reporter json \
  --output benchmark-results.json
```

The JSON object has these fields:

| Field | Content |
|-------|---------|
| `requestName`, `method`, `url` | The request, with variables resolved in `url` |
| `config` | The `iterations`, `concurrency`, and `delayBetweenMs` values used, plus `captureHeaders`, `expectedStatus`, and `intervalMs` when set |
| `startedAt`, `completedAt` | ISO 8601 timestamps |
| `statistics` | `totalIterations`, `successCount`, `failCount`, `min`, `max`, `mean`, `median`, `p50`, `p75`, `p90`, `p95`, `p99`, `totalDuration`, `requestsPerSecond`, and `statusBreakdown` |
| `statistics.statusBreakdown` | One entry per response status, sorted by status, with `status`, `count`, `mean` (milliseconds), and `success`. Status `0` is a request that got no response. |
| `iterations` | One entry per iteration with its status, duration, size, success flag, error, and `timestamp` (when the request was sent, in milliseconds since the Unix epoch). With `--capture-header`, each entry has a `headers` object keyed by the names you passed. A header the response doesn't have is left out. |
| `distribution` | Iteration counts in up to 10 duration buckets |

Without `--output`, the JSON goes to stdout after two header lines, so the output as a whole isn't valid JSON. Pass `--output` when another tool reads the result.

## Exit codes

`nouto benchmark` exits with `1` when at least one iteration fails, or when a rate limit test's verdict is `FAIL`. It exits with `5` when no request matches `--request`, and with `7` when the `--expect-status` value or the rate limit test options aren't valid. [Exit codes](/cli/#exit-codes) lists the other codes.
