---
title: Benchmarking
description: Send one Nouto request many times, sequentially or concurrently, and read latency percentiles, throughput, status codes, and per-iteration results.
---

The benchmark tool sends one request many times and reports latency statistics. Use it to measure an endpoint's baseline response time, compare it before and after a change, see how it behaves under concurrent load, or check that a rate limit rejects requests when it should.

## Open the benchmark tool

Open the request you want to measure first. Then open the benchmark tool:

- In VS Code, click **More actions** (the `...` button next to **Send**) and select **Benchmark**.
- In the desktop app, click **Benchmark** in the left rail.

The benchmark panel shows the request's method and URL, and an environment selector in its toolbar.

## Configure the run

| Option | Description | Default | Range |
|--------|-------------|---------|-------|
| **Iterations** | Total number of requests to send | 10 | 1 to 10000 |
| **Concurrency** | Number of requests in flight at the same time | 1 | 1 to 100 |
| **Delay between (ms)** | Wait after each response before the next request. When **Concurrency** is above 1, the wait is between batches. | 0 | 0 to 60000 |
| **Capture headers** | Response headers to show for each iteration | None | Header names separated by commas |
| **Expected status** | Statuses that count as success | Any status below 400 | Codes such as `429` and classes such as `2xx`, separated by commas |

With **Concurrency** set to 1, Nouto sends requests one after another, which measures latency without contention. Higher values simulate several clients calling the endpoint at once. Nouto sends those requests in batches of that size and waits for a whole batch to finish before it starts the next one.

### Choose which statuses count as success

By default, an iteration succeeds when the response status is below 400. To count other statuses as success, list them in **Expected status**. For example, `2xx, 429` counts every 2xx response and every 429 as success, and counts a 500 as a failure.

When **Expected status** has a value, only the listed statuses succeed, so `429` alone counts a 200 as a failure. A request that gets no response, such as a connection error or a timeout, always fails.

If the value isn't valid, the form shows which entry is wrong and disables **Run Benchmark**.

## Run the benchmark

Click **Run Benchmark**. A progress bar shows how many iterations have finished, and a table fills in with each result as it arrives. Click **Cancel** to stop early. A cancelled run still shows statistics for the iterations that finished, marked with a **Cancelled** badge.

## Read the results

When the run ends, the **Statistics** section shows these counts:

| Metric | Description |
|--------|-------------|
| **Total** | Number of iterations |
| **Success** | Iterations that succeeded |
| **Failed** | Iterations that failed |
| **Req/s** | Requests per second over the whole run |

The **Status codes** row shows one entry per response status, with the number of responses and their mean response time, such as `200 × 3 41ms`. Requests that got no response appear as `Error`. An entry is green when its status counts as success and red when it counts as a failure.

Below the status codes, a table shows response time statistics in milliseconds: **Min**, **Max**, **Mean**, **Median**, **P75**, **P90**, **P95**, and **P99**. These statistics cover every iteration, including failed ones. Rejected requests often return faster than successful ones, so when a run mixes statuses, compare the means in the **Status codes** row.

A distribution chart shows how response times spread across the run. The iteration table lists every request with these columns:

| Column | Content |
|--------|---------|
| **#** | Iteration number |
| **Elapsed** | When the request was sent, in milliseconds after the first request of the run |
| **Status** | Response status code |
| **Duration** | Response time |
| **Size** | Response body size |
| One column per captured header | The header's value, or `-` when the response doesn't have it |
| **Result** | `OK` or `FAIL` |
| **Error** | The error message, when the request got no response |

![The results of a 50-iteration benchmark: the Total, Success, Failed, and Req/s counts, the Min, Max, Mean, Median, and percentile response times, and the response time distribution chart](../../../assets/screenshots/features/benchmark-results.png)

Click **New Benchmark** to change the settings and run again.

## Test a rate limit

To check that an endpoint enforces its rate limit, send more requests than the limit allows and read the status and the rate limit headers of each response. This example assumes an endpoint that allows 3 requests per minute and returns `X-RateLimit-Remaining` and `Retry-After` headers. Use the header names your API sends.

1. Open the request for the rate-limited endpoint, then open the benchmark tool.
2. Set **Iterations** to `5`. Leave **Concurrency** at `1` and **Delay between (ms)** at `0`.
3. In **Capture headers**, enter `X-RateLimit-Remaining, Retry-After`.
4. In **Expected status**, enter `2xx, 429`.
5. Click **Run Benchmark**.

When the rate limit works, the results show the following:

- **Status codes** shows `200 × 3` and `429 × 2`, and **Failed** is 0.
- The `X-RateLimit-Remaining` column reads `2`, `1`, `0`, `0`, `0` from the first row to the last.
- The `Retry-After` column has a value only on the two 429 rows.
- The **Elapsed** column shows that all five requests were sent within the one-minute window.

If **Status codes** shows `200 × 5`, the endpoint didn't limit the requests. The run still reports 5 successes, because 200 is an expected status, so check the status codes and not only the **Failed** count.

A request that inherits its auth from a folder or the collection is sent with that auth in VS Code. In the desktop app, the benchmark uses the auth set on the request itself.

## Export results

Click **Export JSON** or **Export CSV**, then choose where to save the file.

- The JSON file contains the request name, method, URL, run settings, statistics, and every iteration.
- The CSV file has one row per iteration, with the iteration number, elapsed time, status, status text, duration, size, success flag, and error, followed by one column per captured header.

## Benchmark from the command line

To run benchmarks in CI, use the Nouto CLI. See [CLI: benchmark](/cli/benchmark).
