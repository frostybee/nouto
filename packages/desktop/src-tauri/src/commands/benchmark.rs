// Benchmark command handlers for Tauri
// Runs N concurrent requests for a given duration, collecting latency statistics

use crate::error::AppError;
use crate::models::types::{
    AuthState, AuthType, BenchmarkConfig, BenchmarkIteration, BenchmarkResponseDetails,
    BenchmarkResult, BenchmarkStatistics, BenchmarkStatusStat, ContentCategory, DistributionBucket,
    HttpMethod, KeyValue, ResponseData,
};
use crate::services::http_client::{set_default_header, HttpClient, HttpRequestConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

/// Registry for cancelling in-flight benchmarks (newtype to avoid Tauri manage collision)
pub struct BenchmarkRegistry(pub Arc<AtomicBool>);

pub fn init_benchmark_registry() -> BenchmarkRegistry {
    BenchmarkRegistry(Arc::new(AtomicBool::new(false)))
}

/// Payload for start_benchmark command
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartBenchmarkData {
    pub config: BenchmarkConfig,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub params: Vec<KeyValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<AuthState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_name: Option<String>,
}

/// Start a benchmark: run N requests with concurrency, emitting progress events
#[tauri::command]
pub async fn start_benchmark(
    data: StartBenchmarkData,
    app: AppHandle,
    registry: tauri::State<'_, BenchmarkRegistry>,
) -> Result<(), AppError> {
    // Reset cancellation flag
    registry.0.store(false, Ordering::SeqCst);
    let cancelled = registry.0.clone();

    let config = data.config.clone();
    let total_iterations = config.iterations;
    let concurrency = config.concurrency.max(1);
    let delay_ms = config.delay_between_ms;
    let interval_ms = config.interval_ms.unwrap_or(0).max(0) as u64;
    // An invalid spec falls back to the default rule; the UI validates before running
    let opts = Arc::new(IterationOptions {
        matcher: parse_expected_status(config.expected_status.as_deref().unwrap_or(""))
            .unwrap_or(None),
        capture_headers: config.capture_headers.clone().unwrap_or_default(),
        // Details are kept only for small runs, whatever the caller asks for
        capture_details: config.capture_details.unwrap_or(false)
            && total_iterations <= DETAILS_MAX_REQUESTS,
    });

    let request_name = data.request_name.clone().unwrap_or_default();
    let request_url = data.url.clone();
    let request_method = data.method.clone();

    // Build HTTP config from request data
    let http_config = build_benchmark_config(&data);

    tokio::spawn(async move {
        let http_client = match HttpClient::new() {
            Ok(c) => c,
            Err(e) => {
                let _ = app.emit(
                    "benchmarkCancelled",
                    serde_json::json!({
                        "data": {}
                    }),
                );
                log::error!("Failed to create HTTP client: {}", e);
                return;
            }
        };

        let started = chrono::Utc::now();
        let started_at = started.to_rfc3339();
        let mut iterations: Vec<BenchmarkIteration> = Vec::new();
        let mut completed = 0usize;

        if interval_ms > 0 {
            // Fixed-interval mode: request i starts at t0 + i * interval_ms, whether
            // or not earlier responses have arrived
            let t0 = tokio::time::Instant::now();
            let finished = Arc::new(AtomicUsize::new(0));
            let mut handles = Vec::new();

            for i in 0..total_iterations {
                let deadline = t0 + send_offset(i, interval_ms);
                if !sleep_until_or_cancelled(deadline, &cancelled).await {
                    break;
                }
                let client = match HttpClient::new() {
                    Ok(c) => c,
                    Err(_) => continue,
                };
                let cfg = http_config.clone();
                let opts = opts.clone();
                let app = app.clone();
                let finished = finished.clone();

                handles.push(tokio::spawn(async move {
                    let timestamp = chrono::Utc::now().timestamp_millis();
                    let start = std::time::Instant::now();
                    let result = client.execute(cfg, None::<fn(usize, Option<u64>)>).await;
                    let duration = start.elapsed().as_millis() as i64;
                    let iteration = build_iteration(i + 1, timestamp, duration, result, &opts);

                    // Emit as each response arrives, which can be out of send order
                    let _ = app.emit(
                        "benchmarkIterationComplete",
                        serde_json::json!({ "data": &iteration }),
                    );
                    let current = finished.fetch_add(1, Ordering::SeqCst) + 1;
                    let _ = app.emit(
                        "benchmarkProgress",
                        serde_json::json!({
                            "data": { "current": current, "total": total_iterations }
                        }),
                    );
                    iteration
                }));
            }

            // The result lists iterations in send order
            for handle in handles {
                if let Ok(iteration) = handle.await {
                    iterations.push(iteration);
                }
            }
        } else if concurrency <= 1 {
            // Sequential mode
            for i in 0..total_iterations {
                if cancelled.load(Ordering::SeqCst) {
                    break;
                }

                let timestamp = chrono::Utc::now().timestamp_millis();
                let start = std::time::Instant::now();
                let result = http_client
                    .execute(http_config.clone(), None::<fn(usize, Option<u64>)>)
                    .await;
                let duration = start.elapsed().as_millis() as i64;

                let iteration = build_iteration(i + 1, timestamp, duration, result, &opts);

                // Emit iteration result
                let _ = app.emit(
                    "benchmarkIterationComplete",
                    serde_json::json!({
                        "data": &iteration
                    }),
                );

                iterations.push(iteration);
                completed += 1;

                // Emit progress
                let _ = app.emit(
                    "benchmarkProgress",
                    serde_json::json!({
                        "data": { "current": completed, "total": total_iterations }
                    }),
                );

                // Delay between iterations
                if delay_ms > 0 && i < total_iterations - 1 {
                    tokio::time::sleep(tokio::time::Duration::from_millis(delay_ms as u64)).await;
                }
            }
        } else {
            // Concurrent mode: process in chunks
            let mut remaining = total_iterations;
            let mut iter_num = 0usize;

            while remaining > 0 && !cancelled.load(Ordering::SeqCst) {
                let chunk_size = remaining.min(concurrency);
                let mut handles = Vec::new();

                for _ in 0..chunk_size {
                    iter_num += 1;
                    let client = match HttpClient::new() {
                        Ok(c) => c,
                        Err(_) => continue,
                    };
                    let cfg = http_config.clone();
                    let num = iter_num;
                    let opts = opts.clone();

                    handles.push(tokio::spawn(async move {
                        let timestamp = chrono::Utc::now().timestamp_millis();
                        let start = std::time::Instant::now();
                        let result = client.execute(cfg, None::<fn(usize, Option<u64>)>).await;
                        let duration = start.elapsed().as_millis() as i64;

                        build_iteration(num, timestamp, duration, result, &opts)
                    }));
                }

                // Collect results
                for handle in handles {
                    if let Ok(iteration) = handle.await {
                        let _ = app.emit(
                            "benchmarkIterationComplete",
                            serde_json::json!({
                                "data": &iteration
                            }),
                        );
                        iterations.push(iteration);
                        completed += 1;

                        let _ = app.emit(
                            "benchmarkProgress",
                            serde_json::json!({
                                "data": { "current": completed, "total": total_iterations }
                            }),
                        );
                    }
                }

                remaining -= chunk_size;

                // Delay between chunks
                if delay_ms > 0 && remaining > 0 {
                    tokio::time::sleep(tokio::time::Duration::from_millis(delay_ms as u64)).await;
                }
            }
        }

        // A cancelled run still reports the iterations that finished
        let was_cancelled = cancelled.load(Ordering::SeqCst);

        // Calculate statistics over wall-clock time, so Req/s is right for concurrent runs
        let completed = chrono::Utc::now();
        let wall_clock_ms = (completed - started).num_milliseconds();
        let statistics = calculate_statistics(&iterations, wall_clock_ms);
        let distribution = calculate_distribution(&iterations);

        let result = BenchmarkResult {
            request_name,
            url: request_url,
            method: HttpMethod(request_method),
            config,
            started_at,
            completed_at: completed.to_rfc3339(),
            statistics,
            iterations: iterations.clone(),
            distribution,
            cancelled: if was_cancelled { Some(true) } else { None },
        };

        let _ = app.emit(
            "benchmarkComplete",
            serde_json::json!({
                "data": &result
            }),
        );
    });

    Ok(())
}

/// Cancel the current benchmark
#[tauri::command]
pub async fn cancel_benchmark(
    registry: tauri::State<'_, BenchmarkRegistry>,
) -> Result<(), AppError> {
    registry.0.store(true, Ordering::SeqCst);
    Ok(())
}

/// Build HTTP request config from benchmark data
fn build_benchmark_config(data: &StartBenchmarkData) -> HttpRequestConfig {
    let mut headers_map: HashMap<String, String> = HashMap::new();
    let mut params_map: HashMap<String, String> = HashMap::new();

    for h in &data.headers {
        if h.enabled && !h.key.is_empty() {
            headers_map.insert(h.key.clone(), h.value.clone());
        }
    }

    for p in &data.params {
        if p.enabled && !p.key.is_empty() {
            params_map.insert(p.key.clone(), p.value.clone());
        }
    }

    // Handle auth
    let auth = data.auth.clone().unwrap_or_default();

    let (auth_username, auth_password, bearer_token) = match auth.auth_type {
        AuthType::Basic => (auth.username.clone(), auth.password.clone(), None),
        AuthType::Bearer | AuthType::OAuth2 => (None, None, auth.token.clone()),
        AuthType::ApiKey => {
            if let (Some(name), Some(value)) = (&auth.api_key_name, &auth.api_key_value) {
                if auth.api_key_in.as_deref() == Some("query") {
                    params_map.insert(name.clone(), value.clone());
                } else {
                    headers_map.insert(name.clone(), value.clone());
                }
            }
            (None, None, None)
        }
        _ => (None, None, None),
    };

    // Parse body
    let (body_content, body_type) = if let Some(body) = &data.body {
        let btype = body.get("type").and_then(|v| v.as_str()).unwrap_or("none");
        let content = body
            .get("content")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        match btype {
            "json" => {
                if let Some(c) = &content {
                    set_default_header(
                        &mut headers_map,
                        "Content-Type",
                        "application/json".to_string(),
                    );
                    (Some(c.clone()), "json".to_string())
                } else {
                    (None, "none".to_string())
                }
            }
            "text" => {
                if let Some(c) = &content {
                    set_default_header(&mut headers_map, "Content-Type", "text/plain".to_string());
                    (Some(c.clone()), "text".to_string())
                } else {
                    (None, "none".to_string())
                }
            }
            _ => (None, "none".to_string()),
        }
    } else {
        (None, "none".to_string())
    };

    let headers_vec: Vec<KeyValue> = headers_map
        .into_iter()
        .map(|(key, value)| KeyValue {
            id: uuid::Uuid::new_v4().to_string(),
            key,
            value,
            enabled: true,
            ..Default::default()
        })
        .collect();

    let params_vec: Vec<KeyValue> = params_map
        .into_iter()
        .map(|(key, value)| KeyValue {
            id: uuid::Uuid::new_v4().to_string(),
            key,
            value,
            enabled: true,
            ..Default::default()
        })
        .collect();

    HttpRequestConfig {
        method: HttpMethod(data.method.clone()),
        url: data.url.clone(),
        headers: headers_vec,
        params: params_vec,
        body: body_content,
        body_bytes: None,
        body_type,
        timeout_ms: 30000,
        follow_redirects: true,
        max_redirects: 10,
        auth_username,
        auth_password,
        bearer_token,
        ssl: None,
        proxy: None,
    }
}

/// When request `index` (0-based) starts in fixed-interval mode, measured from the first request
fn send_offset(index: usize, interval_ms: u64) -> std::time::Duration {
    std::time::Duration::from_millis(index as u64 * interval_ms)
}

/// Sleep until `deadline`, waking up to check the cancel flag.
/// Returns false when the run was cancelled before the deadline.
async fn sleep_until_or_cancelled(deadline: tokio::time::Instant, cancelled: &AtomicBool) -> bool {
    const POLL: std::time::Duration = std::time::Duration::from_millis(100);
    loop {
        if cancelled.load(Ordering::SeqCst) {
            return false;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return true;
        }
        tokio::time::sleep((deadline - now).min(POLL)).await;
    }
}

/// Decides whether a status counts as success, from a spec such as "2xx, 429"
#[derive(Debug, Clone, PartialEq)]
struct StatusMatcher {
    codes: Vec<i32>,
    classes: Vec<i32>,
}

impl StatusMatcher {
    /// Status 0 (a transport error) never matches
    fn matches(&self, status: i32) -> bool {
        status > 0 && (self.codes.contains(&status) || self.classes.contains(&(status / 100)))
    }
}

/// Parse an expected-status spec. Mirrors `parseExpectedStatus` in @nouto/core.
/// Accepts comma-separated exact codes (100 to 599) and classes (1xx to 5xx).
/// An empty spec returns `Ok(None)`, which means "use the default rule".
fn parse_expected_status(spec: &str) -> Result<Option<StatusMatcher>, String> {
    let mut matcher = StatusMatcher {
        codes: Vec::new(),
        classes: Vec::new(),
    };
    for raw in spec.split(',') {
        let part = raw.trim().to_ascii_lowercase();
        if part.is_empty() {
            continue;
        }
        let bytes = part.as_bytes();
        let class_digit = bytes.len() == 3 && (b'1'..=b'5').contains(&bytes[0]);
        if class_digit && &part[1..] == "xx" {
            matcher.classes.push((bytes[0] - b'0') as i32);
        } else if class_digit && bytes[1..].iter().all(|b| b.is_ascii_digit()) {
            matcher
                .codes
                .push(part.parse::<i32>().map_err(|e| e.to_string())?);
        } else {
            return Err(format!(
                "\"{}\" is not a status code (429) or a class (2xx)",
                part
            ));
        }
    }
    if matcher.codes.is_empty() && matcher.classes.is_empty() {
        return Ok(None);
    }
    Ok(Some(matcher))
}

/// Per-run settings applied to every iteration
struct IterationOptions {
    /// None uses the default rule: no transport error and a status below 400
    matcher: Option<StatusMatcher>,
    capture_headers: Vec<String>,
    /// Keep all headers and a body preview on each iteration
    capture_details: bool,
}

// Limits on the response details kept per request. They mirror the constants in
// packages/core/src/services/benchmarkDetails.ts.
const DETAILS_MAX_REQUESTS: usize = 200;
const DETAILS_BODY_PREVIEW_CHARS: usize = 8000;
const DETAILS_MAX_HEADERS: usize = 100;
const DETAILS_HEADER_VALUE_CHARS: usize = 4096;
/// Above this size a JSON body is not re-indented before it is cut
const DETAILS_PRETTY_PRINT_MAX_BYTES: usize = 1024 * 1024;

/// Cut text to at most `max_chars` characters. Cutting on a character boundary
/// keeps a multi-byte character whole. Returns the text and whether it was cut.
fn truncate_text(text: &str, max_chars: usize) -> (String, bool) {
    match text.char_indices().nth(max_chars) {
        Some((byte_index, _)) => (text[..byte_index].to_string(), true),
        None => (text.to_string(), false),
    }
}

/// Build the details kept for one response: every header and a preview of the body
fn build_response_details(response: &ResponseData) -> BenchmarkResponseDetails {
    let mut headers = std::collections::BTreeMap::new();
    let mut headers_truncated = false;
    // Sorted first, so the same headers are kept on every run when the count cap applies
    let mut names: Vec<&String> = response.headers.keys().collect();
    names.sort();
    for name in names {
        if headers.len() >= DETAILS_MAX_HEADERS {
            headers_truncated = true;
            break;
        }
        let (value, cut) = truncate_text(&response.headers[name], DETAILS_HEADER_VALUE_CHARS);
        headers_truncated |= cut;
        headers.insert(name.clone(), value);
    }
    let content_type = response
        .headers
        .iter()
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.clone());

    // Images, PDFs and other binary content arrive base64-encoded, which is not shown as text
    let is_binary = matches!(
        response.content_category,
        Some(ContentCategory::Image) | Some(ContentCategory::Pdf) | Some(ContentCategory::Binary)
    );

    let (body_kind, text) = if is_binary {
        ("binary", None)
    } else {
        match &response.data {
            Value::Null => ("empty", None),
            Value::String(s) if s.is_empty() => ("empty", None),
            Value::String(s) => ("text", Some(s.clone())),
            json => {
                let formatted = if response.size > DETAILS_PRETTY_PRINT_MAX_BYTES {
                    serde_json::to_string(json)
                } else {
                    serde_json::to_string_pretty(json)
                };
                match formatted {
                    Ok(text) => ("json", Some(text)),
                    Err(_) => ("text", Some(json.to_string())),
                }
            }
        }
    };

    let (body, body_truncated) = match text {
        Some(text) => {
            let (preview, cut) = truncate_text(&text, DETAILS_BODY_PREVIEW_CHARS);
            (Some(preview), cut)
        }
        None => (None, false),
    };

    BenchmarkResponseDetails {
        headers,
        headers_truncated: headers_truncated.then_some(true),
        content_type,
        body_kind: body_kind.to_string(),
        body,
        body_truncated: body_truncated.then_some(true),
    }
}

/// Pick the named response headers, matching names in any letter case.
/// Keys in the result are the names as given. Returns None when nothing is captured.
fn pick_headers(
    all: &HashMap<String, String>,
    names: &[String],
) -> Option<HashMap<String, String>> {
    if names.is_empty() {
        return None;
    }
    let mut picked = HashMap::new();
    for name in names {
        if let Some((_, value)) = all
            .iter()
            .find(|(k, _)| k.trim().eq_ignore_ascii_case(name))
        {
            picked.insert(name.clone(), value.clone());
        }
    }
    Some(picked)
}

/// Turn one request outcome into a benchmark iteration
fn build_iteration(
    iteration: usize,
    timestamp: i64,
    duration: i64,
    result: Result<ResponseData, String>,
    opts: &IterationOptions,
) -> BenchmarkIteration {
    match result {
        Ok(response) => {
            let success = match &opts.matcher {
                Some(m) => m.matches(response.status),
                None => !response.error.unwrap_or(false),
            };
            let details = opts
                .capture_details
                .then(|| build_response_details(&response));
            BenchmarkIteration {
                iteration,
                status: response.status,
                status_text: response.status_text,
                duration,
                size: response.size,
                success,
                error: None,
                timestamp,
                headers: pick_headers(&response.headers, &opts.capture_headers),
                details,
            }
        }
        Err(e) => BenchmarkIteration {
            iteration,
            status: 0,
            status_text: "Error".to_string(),
            duration,
            size: 0,
            success: false,
            error: Some(e),
            timestamp,
            headers: None,
            details: None,
        },
    }
}

/// Count and mean duration per status, sorted by status ascending
fn calculate_status_breakdown(iterations: &[BenchmarkIteration]) -> Vec<BenchmarkStatusStat> {
    // status -> (count, duration sum, success of the first iteration seen)
    let mut by_status: std::collections::BTreeMap<i32, (usize, i64, bool)> =
        std::collections::BTreeMap::new();
    for it in iterations {
        let entry = by_status.entry(it.status).or_insert((0, 0, it.success));
        entry.0 += 1;
        entry.1 += it.duration;
    }
    by_status
        .into_iter()
        .map(|(status, (count, sum, success))| BenchmarkStatusStat {
            status,
            count,
            mean: ((sum as f64 / count as f64) * 100.0).round() / 100.0,
            success,
        })
        .collect()
}

/// Calculate statistics from benchmark iterations.
/// `wall_clock_ms` is the time from the start of the run to its end.
fn calculate_statistics(
    iterations: &[BenchmarkIteration],
    wall_clock_ms: i64,
) -> BenchmarkStatistics {
    if iterations.is_empty() {
        return BenchmarkStatistics {
            total_iterations: 0,
            success_count: 0,
            fail_count: 0,
            min: 0.0,
            max: 0.0,
            mean: 0.0,
            median: 0.0,
            p50: 0.0,
            p75: 0.0,
            p90: 0.0,
            p95: 0.0,
            p99: 0.0,
            total_duration: wall_clock_ms,
            requests_per_second: 0.0,
            status_breakdown: Vec::new(),
        };
    }

    let mut durations: Vec<f64> = iterations.iter().map(|i| i.duration as f64).collect();
    durations.sort_by(|a, b| a.partial_cmp(b).unwrap());

    let total = durations.len();
    let success_count = iterations.iter().filter(|i| i.success).count();
    let fail_count = total - success_count;
    let sum: f64 = durations.iter().sum();
    let total_duration = wall_clock_ms;

    let min = durations.first().copied().unwrap_or(0.0);
    let max = durations.last().copied().unwrap_or(0.0);
    let mean = sum / total as f64;

    let percentile = |p: f64| -> f64 {
        let idx = ((p / 100.0) * (total - 1) as f64).round() as usize;
        durations[idx.min(total - 1)]
    };

    let median = percentile(50.0);
    let rps = if total_duration > 0 {
        (total as f64 / total_duration as f64) * 1000.0
    } else {
        0.0
    };

    BenchmarkStatistics {
        total_iterations: total,
        success_count,
        fail_count,
        min,
        max,
        mean,
        median,
        p50: percentile(50.0),
        p75: percentile(75.0),
        p90: percentile(90.0),
        p95: percentile(95.0),
        p99: percentile(99.0),
        total_duration,
        requests_per_second: rps,
        status_breakdown: calculate_status_breakdown(iterations),
    }
}

/// Calculate distribution buckets from benchmark iterations
fn calculate_distribution(iterations: &[BenchmarkIteration]) -> Vec<DistributionBucket> {
    if iterations.is_empty() {
        return Vec::new();
    }

    let durations: Vec<f64> = iterations.iter().map(|i| i.duration as f64).collect();
    let min = durations.iter().cloned().fold(f64::INFINITY, f64::min);
    let max = durations.iter().cloned().fold(f64::NEG_INFINITY, f64::max);

    if (max - min).abs() < 1.0 {
        return vec![DistributionBucket {
            bucket: format!("{}ms", min as i64),
            count: iterations.len(),
        }];
    }

    let num_buckets = 10;
    let step = (max - min) / num_buckets as f64;
    let mut buckets = Vec::new();

    for i in 0..num_buckets {
        let low = min + step * i as f64;
        let high = low + step;
        let count = durations
            .iter()
            .filter(|&&d| {
                if i == num_buckets - 1 {
                    d >= low
                } else {
                    d >= low && d < high
                }
            })
            .count();
        buckets.push(DistributionBucket {
            bucket: format!("{}-{}ms", low as i64, high as i64),
            count,
        });
    }

    buckets
}

#[cfg(test)]
mod tests {
    use super::*;

    fn iteration(status: i32, duration: i64, success: bool) -> BenchmarkIteration {
        BenchmarkIteration {
            iteration: 1,
            status,
            status_text: String::new(),
            duration,
            size: 0,
            success,
            error: None,
            timestamp: 0,
            headers: None,
            details: None,
        }
    }

    fn response(
        data: Value,
        category: ContentCategory,
        headers: &[(&str, &str)],
        size: usize,
    ) -> ResponseData {
        // Built from JSON so the test does not have to name every optional field
        let mut response: ResponseData = serde_json::from_value(serde_json::json!({
            "status": 200,
            "statusText": "OK",
            "headers": {},
            "data": data,
            "duration": 1,
            "size": size,
        }))
        .expect("a valid ResponseData");
        response.content_category = Some(category);
        response.headers = headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        response
    }

    #[test]
    fn truncates_on_a_character_boundary() {
        assert_eq!(truncate_text("abcde", 5), ("abcde".to_string(), false));
        assert_eq!(truncate_text("abcdef", 5), ("abcde".to_string(), true));
        // Each of these characters is several bytes long
        assert_eq!(
            truncate_text("日本語のテキスト", 3),
            ("日本語".to_string(), true)
        );
        assert_eq!(truncate_text("ab😀cd", 3), ("ab😀".to_string(), true));
        assert_eq!(truncate_text("abc", 0), (String::new(), true));
        assert_eq!(truncate_text("", 0), (String::new(), false));
    }

    #[test]
    fn details_pretty_print_json() {
        let r = response(
            serde_json::json!({ "error": "Too Many Requests" }),
            ContentCategory::Json,
            &[("content-type", "application/json"), ("retry-after", "60")],
            30,
        );
        let d = build_response_details(&r);
        assert_eq!(d.body_kind, "json");
        assert_eq!(
            d.body.as_deref(),
            Some("{\n  \"error\": \"Too Many Requests\"\n}")
        );
        assert_eq!(d.body_truncated, None);
        assert_eq!(d.content_type.as_deref(), Some("application/json"));
        assert_eq!(d.headers.get("retry-after"), Some(&"60".to_string()));
        assert_eq!(d.headers_truncated, None);
    }

    #[test]
    fn details_text_empty_and_binary_bodies() {
        let text = response(
            Value::String("<script>alert(1)</script>".into()),
            ContentCategory::Html,
            &[],
            25,
        );
        let d = build_response_details(&text);
        assert_eq!(d.body_kind, "text");
        assert_eq!(d.body.as_deref(), Some("<script>alert(1)</script>"));

        for empty in [Value::String(String::new()), Value::Null] {
            let d = build_response_details(&response(empty, ContentCategory::Text, &[], 0));
            assert_eq!(d.body_kind, "empty");
            assert_eq!(d.body, None);
        }

        // Binary content arrives as base64 text, which must not be shown
        for category in [
            ContentCategory::Image,
            ContentCategory::Pdf,
            ContentCategory::Binary,
        ] {
            let r = response(Value::String("iVBORw0KGgo=".into()), category, &[], 8);
            let d = build_response_details(&r);
            assert_eq!(d.body_kind, "binary");
            assert_eq!(d.body, None);
        }
    }

    #[test]
    fn details_cut_long_bodies() {
        let long = "x".repeat(DETAILS_BODY_PREVIEW_CHARS + 1);
        let d = build_response_details(&response(
            Value::String(long),
            ContentCategory::Text,
            &[],
            DETAILS_BODY_PREVIEW_CHARS + 1,
        ));
        assert_eq!(
            d.body.as_ref().map(|b| b.chars().count()),
            Some(DETAILS_BODY_PREVIEW_CHARS)
        );
        assert_eq!(d.body_truncated, Some(true));

        let exact = "x".repeat(DETAILS_BODY_PREVIEW_CHARS);
        let d = build_response_details(&response(
            Value::String(exact),
            ContentCategory::Text,
            &[],
            DETAILS_BODY_PREVIEW_CHARS,
        ));
        assert_eq!(d.body_truncated, None);
    }

    #[test]
    fn details_do_not_reindent_json_above_the_size_limit() {
        let r = response(
            serde_json::json!({ "a": [1, 2, 3] }),
            ContentCategory::Json,
            &[],
            DETAILS_PRETTY_PRINT_MAX_BYTES + 1,
        );
        assert_eq!(
            build_response_details(&r).body.as_deref(),
            Some("{\"a\":[1,2,3]}")
        );
    }

    #[test]
    fn details_cap_headers() {
        let many: Vec<(String, String)> = (0..DETAILS_MAX_HEADERS + 5)
            .map(|i| (format!("x-h-{i:03}"), "v".to_string()))
            .collect();
        let borrowed: Vec<(&str, &str)> =
            many.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let d = build_response_details(&response(Value::Null, ContentCategory::Text, &borrowed, 0));
        assert_eq!(d.headers.len(), DETAILS_MAX_HEADERS);
        assert_eq!(d.headers_truncated, Some(true));
        // The first headers by name are the ones kept
        assert!(d.headers.contains_key("x-h-000"));

        let long = "v".repeat(DETAILS_HEADER_VALUE_CHARS + 10);
        let d = build_response_details(&response(
            Value::Null,
            ContentCategory::Text,
            &[("x-long", long.as_str())],
            0,
        ));
        assert_eq!(
            d.headers["x-long"].chars().count(),
            DETAILS_HEADER_VALUE_CHARS
        );
        assert_eq!(d.headers_truncated, Some(true));
    }

    #[test]
    fn iterations_carry_details_only_when_asked() {
        let make = || {
            Ok(response(
                serde_json::json!({ "ok": true }),
                ContentCategory::Json,
                &[("content-type", "application/json")],
                11,
            ))
        };
        let with = IterationOptions {
            matcher: None,
            capture_headers: Vec::new(),
            capture_details: true,
        };
        let without = IterationOptions {
            matcher: None,
            capture_headers: Vec::new(),
            capture_details: false,
        };
        assert!(build_iteration(1, 0, 5, make(), &with).details.is_some());
        assert!(build_iteration(1, 0, 5, make(), &without).details.is_none());
        // A request that got no response has nothing to show
        let failed = build_iteration(1, 0, 5, Err("timeout".to_string()), &with);
        assert!(failed.details.is_none());
        assert_eq!(failed.error.as_deref(), Some("timeout"));
    }

    fn matcher(spec: &str) -> StatusMatcher {
        parse_expected_status(spec)
            .expect("valid spec")
            .expect("non-empty spec")
    }

    #[test]
    fn empty_spec_means_default_rule() {
        assert_eq!(parse_expected_status(""), Ok(None));
        assert_eq!(parse_expected_status("  , "), Ok(None));
    }

    #[test]
    fn matches_exact_codes_and_classes() {
        let m = matcher(" 2XX , 429 ,");
        assert!(m.matches(200));
        assert!(m.matches(204));
        assert!(m.matches(429));
        assert!(!m.matches(301));
        assert!(!m.matches(500));
    }

    #[test]
    fn never_matches_a_transport_error() {
        assert!(!matcher("2xx, 429").matches(0));
    }

    #[test]
    fn rejects_invalid_entries() {
        for spec in ["abc", "6xx", "99", "0", "4x", "2xx; 429"] {
            assert!(
                parse_expected_status(spec).is_err(),
                "{spec} should be invalid"
            );
        }
        assert_eq!(
            parse_expected_status("2xx, nope"),
            Err("\"nope\" is not a status code (429) or a class (2xx)".to_string())
        );
    }

    #[test]
    fn picks_headers_in_any_letter_case() {
        let mut all = HashMap::new();
        all.insert("x-ratelimit-remaining".to_string(), "2".to_string());
        let names = vec![
            "X-RateLimit-Remaining".to_string(),
            "Retry-After".to_string(),
        ];

        let picked = pick_headers(&all, &names).expect("headers are captured");
        assert_eq!(picked.get("X-RateLimit-Remaining"), Some(&"2".to_string()));
        assert!(!picked.contains_key("Retry-After"));
        assert!(pick_headers(&all, &[]).is_none());
    }

    #[test]
    fn status_breakdown_groups_and_sorts() {
        let iterations = vec![
            iteration(429, 5, true),
            iteration(200, 40, true),
            iteration(0, 30000, false),
            iteration(200, 43, true),
            iteration(429, 8, true),
        ];
        let stat = |status, count, mean, success| BenchmarkStatusStat {
            status,
            count,
            mean,
            success,
        };
        assert_eq!(
            calculate_status_breakdown(&iterations),
            vec![
                stat(0, 1, 30000.0, false),
                stat(200, 2, 41.5, true),
                stat(429, 2, 6.5, true),
            ]
        );
    }

    #[test]
    fn fixed_interval_schedule_is_measured_from_the_first_request() {
        let offsets: Vec<u128> = (0..4).map(|i| send_offset(i, 200).as_millis()).collect();
        assert_eq!(offsets, vec![0, 200, 400, 600]);
    }

    #[tokio::test]
    async fn waits_for_the_deadline_unless_cancelled() {
        let cancelled = AtomicBool::new(false);
        let start = tokio::time::Instant::now();
        let deadline = start + std::time::Duration::from_millis(150);
        assert!(sleep_until_or_cancelled(deadline, &cancelled).await);
        assert!(start.elapsed() >= std::time::Duration::from_millis(150));

        cancelled.store(true, Ordering::SeqCst);
        let far = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
        assert!(!sleep_until_or_cancelled(far, &cancelled).await);
    }

    #[test]
    fn requests_per_second_uses_wall_clock_time() {
        // Four 100ms requests that ran two at a time took 200ms, not 400ms
        let iterations: Vec<_> = (0..4).map(|_| iteration(200, 100, true)).collect();
        let stats = calculate_statistics(&iterations, 200);
        assert_eq!(stats.total_duration, 200);
        assert_eq!(stats.requests_per_second, 20.0);
        assert_eq!(stats.status_breakdown.len(), 1);
    }
}
