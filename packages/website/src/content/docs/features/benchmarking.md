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

Each field has an info button next to its label. Click it to read what the field does. Click it again, press `Esc`, or click elsewhere to close the note.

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

The **Rate limit test** mode checks that an endpoint enforces its rate limit. It sends more requests than the limit allows, reads the status and the rate limit headers of each response, and reports a verdict.

1. Open the request for the rate-limited endpoint, then open the benchmark tool.
2. Click **Rate limit test** above the form.
3. Enter the limit your API is meant to enforce in **Limit** and **Window (s)**. For 3 requests per minute, enter `3` and `60`.
4. Click **Run test**.

The form has these fields:

| Field | Description | Default |
|-------|-------------|---------|
| **Limit** | Number of requests the API allows per window | 5 |
| **Window (s)** | Length of the window in seconds | 60 |
| **Extra requests** | Requests sent beyond the limit. The test sends **Limit** plus **Extra requests** in total. | 2 |
| **Interval (ms)** | Time between the start of one request and the start of the next. With `0`, each request is sent when the previous one finishes. | 0 |
| **Limited status** | Status the API returns for a limited request | 429 |
| **Check recovery** | After the requests, wait for the limit to reset and send one more request | Off |
| **Extra headers** | Response headers to show besides the standard rate limit headers, separated by commas. Optional. | None |

All the requests must fit inside one window. If **Interval (ms)** spreads them over a whole window or more, the form shows an error and disables **Run test**.

With **Interval (ms)** at `0`, each request waits for the previous response, so slow responses can also stretch the test past the window. The form can't know this in advance. The verdict reports it afterwards with a warning on the **All requests sent within one window** check. If you see that warning, set **Interval (ms)** above `0` so the requests are sent without waiting for responses, and run the test again.

### Read the verdict

When the test ends, the **Rate limit verdict** section shows **PASS** or **FAIL** and a one-line summary such as `3 requests accepted, first 429 at request 4 (+310ms), Retry-After: 60`. A **Tested** line under the summary repeats the settings the test ran with, so a screenshot of the results states what was tested.

For some common results, a hint follows the settings:

- When the window restarted during the test, the hint says the result isn't reliable and to run the test again.
- When the first request is already limited, the hint says that the limit was used up before the test started, and how long to wait before you run the test again. The wait is the `Retry-After` value when the API sends one. If `X-RateLimit-Limit` also disagrees with the limit you entered, the same hint states the reported limit.
- When the test fails and `X-RateLimit-Limit` reports a different limit from the one you entered, the hint states the reported limit.
- When no request was limited and every response was an error such as 401, the hint suggests that the requests are rejected before they reach the limiter, for example by an expired token.
- When no request was limited, the hint lists the usual causes: the real limit is higher than the one you entered, the limiter isn't enabled on the route, or it counts requests per API key or user and the request doesn't send one.
- When fewer requests were accepted than the limit, the hint reminds you that earlier requests in the same window count too, including a previous run of the test. Wait for the window to reset and run the test again.

The verdict has these checks:

| Check | Passes when | Counts toward the verdict |
|-------|-------------|---------------------------|
| Exactly *N* requests accepted before the first 429 | The first **Limit** requests are accepted, and the next request returns the limited status | Yes |
| Every later request returns 429 | No request is accepted after the first limited response | Yes |
| Retry-After on limited responses | Every limited response has a `Retry-After` header. A missing header is a warning, because the header is optional. | No |
| X-RateLimit-Remaining counts down to 0 | The header's value falls with each accepted request and is `0` on the last one. The check also reads a header spelled `X-Rate-Limit-Remaining` or `RateLimit-Remaining`, if you list it in **Extra headers**. Skipped when the responses have none of these headers. A warning when only some accepted responses have the header, for example when an error handler builds the 401 or 409 responses without it. | No |
| X-RateLimit-Limit is *N* | Every response that has the header reports the limit you entered. Skipped when the responses don't have the header. | No |
| X-RateLimit-Reset is within the window and agrees with Retry-After | The reset time is not in the past, is no further away than one window, and matches `Retry-After` on limited responses within a few seconds. The header can be a Unix timestamp or a number of seconds. A mismatch is a warning, because the comparison uses your computer's clock. Skipped when the responses don't have the header. | No |
| All requests sent within one window | The time from the first request to the last is shorter than **Window (s)**, and the window didn't restart during the test. Otherwise it's a warning: the limit reset during the test, so the other checks aren't reliable. | No |
| The limit resets after the wait | The request sent after the wait is accepted. Skipped when **Check recovery** is off. | Yes, when it runs |

Each check shows what the test observed, for example `4 requests accepted before the first 429, expected 3`.

A request is **accepted** when the rate limit let it through: the response has any status below 500 other than the limited status. A 401 or a 409 counts as accepted, because the limiter counted that request like any other. This lets you test routes such as `/login` and `/register`, where repeated requests are rejected for their own reasons. A 5xx response, or no response, counts as neither accepted nor limited and fails the first check.

A fixed window that follows the clock, for example one that restarts at the start of every minute, can restart while the test runs. The test detects this when `X-RateLimit-Remaining` goes back up or `X-RateLimit-Reset` jumps ahead between two requests. The window check then shows a warning that names the two requests, and the result isn't reliable. Run the test again.

Below the verdict, the **Statistics** section shows **Accepted** and **Limited** counts in place of **Success** and **Failed**.

The iteration table has an **Expected** column that states what the test expected of each request: `Accepted` for the first **Limit** requests and for the recovery request, and the limited status, such as `429`, for the rest. **Result** shows `As expected` when the response matched and `Unexpected` when it didn't. A request that returned 200 when the test expected a 429 is marked `Unexpected`, which shows which requests broke the limit. The info button next to the **Iterations** heading explains these two columns.

The **Status codes** row and the other columns show the same details as a benchmark. The table has a column for each of these headers that at least one response sent: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`, `RateLimit`, and `RateLimit-Policy`. If your API uses other header names, list them in **Extra headers** to give them columns too.

### Inspect a response

To see what the API sent for a request, click its row in the iteration table, or the arrow at the start of the row. The row expands to show:

- the status line, such as `429 Too Many Requests`
- every response header, sorted by name, with the rate limit headers in bold
- the response body, with JSON indented for reading

Click the row again to close it. Several rows can be open at once, which helps when you compare an accepted response with a limited one. **Copy headers** and **Copy body** copy what is shown.

Use the expanded row to check the body of your 429 response, or to find the name your API uses for a rate limit header before you add it to **Extra headers**.

The details have these limits:

- The body preview shows the first 8,000 characters. A note under the preview states the full size when the body is longer.
- Binary responses, such as images and PDFs, aren't shown. The row states their content type and size.
- Details are kept only for tests of up to 200 requests. In a larger test, the rows don't expand, and the form says so before you run it.
- A request that got no response has nothing to expand. Its **Error** column states what went wrong.

### Check that the limit resets

Turn on **Check recovery** to confirm that the API accepts requests again after the window. When the last request has been limited, the panel counts down and then sends one more request.

The wait is the `Retry-After` value of the last limited response plus one second. If the API doesn't send `Retry-After`, the wait is one full window plus one second. The recovery request appears in the iteration table after a row that states how long the test waited.

Click **Cancel** during the countdown to stop waiting. The verdict then covers the requests that were sent, and the recovery check is skipped.

### Auth in a rate limit test

A request that inherits its auth from a folder or the collection is sent with that auth. This matters when the API limits each API key or user separately.

## Export results

Click **Export JSON** or **Export CSV**, then choose where to save the file.

- The JSON file contains the request name, method, URL, run settings, statistics, and every iteration. After a rate limit test, it also contains the test settings and the verdict under `rateLimitTest`, and each iteration has a `details` object with the response headers and the body preview. The values of headers that carry credentials, such as `Set-Cookie` and `Authorization`, are masked in the file, for example `sess***Only`. The body preview is written as received, so check it for tokens before you share the file.
- The CSV file has one row per iteration, with the iteration number, elapsed time, status, status text, duration, size, success flag, and error, followed by one column per captured header.

## Benchmark from the command line

To run benchmarks in CI, use the Nouto CLI. See [CLI: benchmark](/cli/benchmark).
