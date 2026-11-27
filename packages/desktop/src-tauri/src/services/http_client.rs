// HTTP Client Service - Phase 2
// Implements HTTP/1.1, HTTP/2, compression, auth, and timing tracking

use crate::models::types::{
    ContentCategory, HttpMethod, KeyValue, ProxyConfig, ProxyProtocol, RedirectHop, ResponseData,
    SslConfig, TimelineEvent, TimelineEventCategory, TimingData,
};
use crate::services::request_error::describe_reqwest_error;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use futures::StreamExt;
use reqwest::{Client, Method, Request, Response, StatusCode};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// HTTP request configuration
#[derive(Debug, Clone)]
pub struct HttpRequestConfig {
    pub method: HttpMethod,
    pub url: String,
    pub headers: Vec<KeyValue>,
    pub params: Vec<KeyValue>,
    pub body: Option<String>,
    pub body_bytes: Option<Vec<u8>>,
    pub body_type: String, // "json", "text", "xml", "form-data", etc.
    pub timeout_ms: u64,
    pub auth_username: Option<String>,
    pub auth_password: Option<String>,
    pub bearer_token: Option<String>,
    pub ssl: Option<SslConfig>,
    pub proxy: Option<ProxyConfig>,
    pub follow_redirects: bool,
    pub max_redirects: u32,
}

/// HTTP client with timing tracking
#[allow(dead_code)]
pub struct HttpClient {
    client: Client,
}

impl HttpClient {
    /// Create a new HTTP client with default settings
    pub fn new() -> Result<Self, String> {
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::limited(10))
            .gzip(true)
            .brotli(true)
            .deflate(true)
            .zstd(true)
            .build()
            .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

        Ok(HttpClient { client })
    }

    /// Build a reqwest Client, applying any SSL, proxy, timeout and redirect overrides from config
    fn build_client(
        ssl: Option<&SslConfig>,
        proxy: Option<&ProxyConfig>,
        timeout_ms: u64,
        follow_redirects: bool,
        max_redirects: u32,
    ) -> Result<Client, String> {
        let mut builder = Client::builder()
            .gzip(true)
            .brotli(true)
            .deflate(true)
            .zstd(true);

        // Apply timeout (0 = no timeout)
        if timeout_ms > 0 {
            builder = builder.timeout(Duration::from_millis(timeout_ms));
        } else {
            builder = builder.timeout(Duration::from_secs(86400)); // effectively no timeout
        }

        // Apply redirect policy
        if !follow_redirects {
            builder = builder.redirect(reqwest::redirect::Policy::none());
        } else {
            builder = builder.redirect(reqwest::redirect::Policy::limited(max_redirects as usize));
        }

        if let Some(ssl) = ssl {
            // SSL verification toggle
            if ssl.reject_unauthorized == Some(false) {
                builder = builder.danger_accept_invalid_certs(true);
            }

            // mTLS: concatenate cert + key PEM files and build an Identity
            if let (Some(cert_path), Some(key_path)) = (&ssl.cert_path, &ssl.key_path) {
                let mut pem = std::fs::read(cert_path)
                    .map_err(|e| format!("Failed to read cert file: {}", e))?;
                pem.extend(
                    std::fs::read(key_path)
                        .map_err(|e| format!("Failed to read key file: {}", e))?,
                );
                let identity = reqwest::Identity::from_pem(&pem)
                    .map_err(|e| format!("Failed to build TLS identity from PEM: {}", e))?;
                builder = builder.identity(identity);
            }

            if let Some(ca_path) = &ssl.ca_cert_path {
                if !ca_path.is_empty() {
                    let ca_pem = std::fs::read(ca_path)
                        .map_err(|e| format!("Failed to read CA cert {}: {}", ca_path, e))?;
                    let ca_cert = reqwest::Certificate::from_pem(&ca_pem)
                        .map_err(|e| format!("Invalid CA cert PEM: {}", e))?;
                    builder = builder.add_root_certificate(ca_cert);
                }
            }
        }

        // Apply proxy configuration
        if let Some(proxy_cfg) = proxy {
            if proxy_cfg.enabled && !proxy_cfg.host.is_empty() {
                let scheme = match proxy_cfg.protocol {
                    ProxyProtocol::Http => "http",
                    ProxyProtocol::Https => "https",
                    ProxyProtocol::Socks5 => "socks5",
                };
                let proxy_url = format!("{}://{}:{}", scheme, proxy_cfg.host, proxy_cfg.port);

                // Build no-proxy bypass list
                let no_proxy_entries: Vec<String> = proxy_cfg
                    .no_proxy
                    .as_deref()
                    .unwrap_or("")
                    .split(',')
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect();

                let parsed_proxy_url = reqwest::Url::parse(&proxy_url)
                    .map_err(|e| format!("Invalid proxy URL: {}", e))?;

                let mut proxy = if no_proxy_entries.is_empty() {
                    reqwest::Proxy::all(&proxy_url)
                        .map_err(|e| format!("Invalid proxy URL: {}", e))?
                } else {
                    reqwest::Proxy::custom(move |url| {
                        let host = url.host_str().unwrap_or("").to_lowercase();
                        for entry in &no_proxy_entries {
                            if entry == "*"
                                || host == *entry
                                || host.ends_with(&format!(".{}", entry))
                            {
                                return None;
                            }
                        }
                        Some(parsed_proxy_url.clone())
                    })
                };

                if let Some(ref username) = proxy_cfg.username {
                    proxy = proxy.basic_auth(username, proxy_cfg.password.as_deref().unwrap_or(""));
                }

                builder = builder.proxy(proxy);
            }
        }

        builder
            .build()
            .map_err(|e| format!("Failed to create HTTP client: {}", e))
    }

    /// Execute an HTTP request with optional download progress callback
    pub async fn execute<F>(
        &self,
        config: HttpRequestConfig,
        on_progress: Option<F>,
    ) -> Result<ResponseData, String>
    where
        F: Fn(usize, Option<u64>) + Send,
    {
        let start_time = Instant::now();

        // Build a per-request client with redirects always disabled (we handle them manually
        // to capture Set-Cookie headers from intermediate redirect responses)
        let effective_client = Self::build_client(
            config.ssl.as_ref(),
            config.proxy.as_ref(),
            config.timeout_ms,
            false, // always disable automatic redirects
            0,
        )?;

        // Build the request using the effective client (supports per-request SSL config)
        let request = self.build_request_with_client(&effective_client, &config)?;

        // Capture request headers before sending
        let mut request_headers_map = HashMap::new();
        for (name, value) in request.headers().iter() {
            if let Ok(v) = value.to_str() {
                request_headers_map.insert(name.to_string(), v.to_string());
            }
        }
        let request_url = request.url().to_string();

        // Build timeline events
        let mut timeline: Vec<TimelineEvent> = Vec::new();
        let ts = || chrono::Utc::now().timestamp_millis();

        // Config events
        timeline.push(TimelineEvent {
            category: TimelineEventCategory::Config,
            text: format!("redirects = {}", config.follow_redirects),
            timestamp: ts(),
        });
        timeline.push(TimelineEvent {
            category: TimelineEventCategory::Config,
            text: format!("timeout = {}", config.timeout_ms),
            timestamp: ts(),
        });

        // Request line
        let path = reqwest::Url::parse(&request_url)
            .map(|u| {
                let p = u.path().to_string();
                match u.query() {
                    Some(q) => format!("{}?{}", p, q),
                    None => p,
                }
            })
            .unwrap_or_else(|_| request_url.clone());
        timeline.push(TimelineEvent {
            category: TimelineEventCategory::Request,
            text: format!("{} {}", config.method.as_str(), path),
            timestamp: ts(),
        });

        // Request headers
        for (name, value) in &request_headers_map {
            timeline.push(TimelineEvent {
                category: TimelineEventCategory::Request,
                text: format!("{}: {}", name, value),
                timestamp: ts(),
            });
        }

        timeline.push(TimelineEvent {
            category: TimelineEventCategory::Info,
            text: "Sending request to server".to_string(),
            timestamp: ts(),
        });

        // Track timing
        let mut timing = TimingData {
            dns_lookup: 0,
            tcp_connection: 0,
            tls_handshake: 0,
            ttfb: 0,
            content_transfer: 0,
            total: 0,
        };

        // Extract hostname and port for DNS lookup
        let parsed_url = reqwest::Url::parse(&request_url).ok();
        let hostname = parsed_url
            .as_ref()
            .and_then(|u| u.host_str().map(|h| h.to_string()))
            .unwrap_or_default();
        let port = parsed_url
            .as_ref()
            .and_then(|u| u.port_or_known_default())
            .unwrap_or(80);
        let is_https = request_url.starts_with("https://");

        // Real DNS resolution timing
        let dns_start = Instant::now();
        let dns_resolved_ip = tokio::net::lookup_host(format!("{}:{}", hostname, port))
            .await
            .ok()
            .and_then(|mut addrs| addrs.next())
            .map(|addr| addr.ip().to_string());
        timing.dns_lookup = dns_start.elapsed().as_millis() as i64;

        // Manual redirect loop to capture Set-Cookie headers from intermediate responses
        let max_redirects = if config.follow_redirects {
            config.max_redirects as usize
        } else {
            0
        };
        let mut redirect_set_cookies: Vec<String> = Vec::new();
        let mut redirect_chain: Vec<RedirectHop> = Vec::new();
        let mut last_hop_time = Instant::now();
        let mut current_url = request.url().clone();
        let mut current_method = request.method().clone();
        let original_headers = request.headers().clone();

        // Send initial request
        let ttfb_start = Instant::now();
        let mut response = effective_client
            .execute(request)
            .await
            .map_err(|e| format!("Request failed: {}", describe_reqwest_error(&e)))?;

        timing.ttfb = ttfb_start.elapsed().as_millis() as i64;

        // Capture remote address and HTTP version from response
        let remote_address = response.remote_addr().map(|addr| addr.to_string());
        let http_version = match response.version() {
            reqwest::Version::HTTP_09 => "0.9",
            reqwest::Version::HTTP_10 => "1.0",
            reqwest::Version::HTTP_11 => "1.1",
            reqwest::Version::HTTP_2 => "2",
            reqwest::Version::HTTP_3 => "3",
            _ => "?",
        };

        let dns_text = match (&remote_address, &dns_resolved_ip) {
            (Some(addr), _) => format!("{} \u{2192} {} ({}ms)", hostname, addr, timing.dns_lookup),
            (_, Some(ip)) => format!("{} \u{2192} {} ({}ms)", hostname, ip, timing.dns_lookup),
            _ => format!("{} \u{2192} resolved ({}ms)", hostname, timing.dns_lookup),
        };
        timeline.push(TimelineEvent {
            category: TimelineEventCategory::Dns,
            text: dns_text,
            timestamp: ts(),
        });

        // Follow redirects manually
        let mut redirect_count = 0;
        while response.status().is_redirection() && redirect_count < max_redirects {
            // Capture Set-Cookie headers from redirect response
            let mut hop_set_cookies: Vec<String> = Vec::new();
            for value in response.headers().get_all("set-cookie").iter() {
                if let Ok(v) = value.to_str() {
                    redirect_set_cookies.push(v.to_string());
                    hop_set_cookies.push(v.to_string());
                }
            }

            // Capture response headers for this hop
            let hop_headers: HashMap<String, String> = response
                .headers()
                .iter()
                .map(|(k, v)| (k.as_str().to_string(), v.to_str().unwrap_or("").to_string()))
                .collect();

            let from_url = current_url.to_string();
            let status = response.status().as_u16();

            // Get redirect location
            let location = match response.headers().get("location") {
                Some(loc) => loc
                    .to_str()
                    .map_err(|_| "Invalid Location header".to_string())?,
                None => break,
            };

            // Resolve redirect URL (handle relative URLs)
            let redirect_url = current_url
                .join(location)
                .map_err(|e| format!("Invalid redirect URL: {}", e))?;
            current_url = redirect_url;

            // 303 always becomes GET, 301/302 change to GET for non-GET/HEAD
            let old_method = current_method.to_string();
            if status == 303
                || ((status == 301 || status == 302)
                    && current_method != Method::GET
                    && current_method != Method::HEAD)
            {
                current_method = Method::GET;
            }

            let now = Instant::now();
            let hop_duration = now.duration_since(last_hop_time).as_millis() as i64;
            let hop_timestamp = chrono::Utc::now().timestamp_millis();

            timeline.push(TimelineEvent {
                category: TimelineEventCategory::Info,
                text: format!("Redirected to {} ({})", current_url, status),
                timestamp: hop_timestamp,
            });

            redirect_chain.push(RedirectHop {
                from_url,
                to_url: current_url.to_string(),
                status: status as i32,
                method: old_method.clone(),
                method_changed: current_method.as_str() != old_method,
                headers: hop_headers,
                set_cookies: hop_set_cookies,
                duration: hop_duration,
                timestamp: hop_timestamp,
            });
            last_hop_time = now;

            // Build redirect request with original headers
            let mut redirect_request = effective_client
                .request(current_method.clone(), current_url.clone())
                .headers(original_headers.clone())
                .build()
                .map_err(|e| format!("Failed to build redirect request: {}", e))?;

            // Remove body for GET redirects
            if current_method == Method::GET {
                *redirect_request.body_mut() = None;
            }

            response = effective_client
                .execute(redirect_request)
                .await
                .map_err(|e| format!("Redirect request failed: {}", describe_reqwest_error(&e)))?;

            redirect_count += 1;
        }

        // If still a redirect after exhausting the limit, throw an error
        if response.status().is_redirection()
            && redirect_count >= max_redirects
            && max_redirects > 0
        {
            return Err(format!(
                "Maximum number of redirects ({}) exceeded",
                max_redirects
            ));
        }

        // Process final response
        let status = response.status().as_u16() as i32;
        let status_text = status_code_to_text(response.status());

        // Response status event
        timeline.push(TimelineEvent {
            category: TimelineEventCategory::Response,
            text: format!(
                "HTTP/{} {} {}",
                http_version,
                status,
                status_code_to_text(response.status())
            ),
            timestamp: ts(),
        });

        // Response header events
        for (name, value) in response.headers().iter() {
            if let Ok(v) = value.to_str() {
                timeline.push(TimelineEvent {
                    category: TimelineEventCategory::Response,
                    text: format!("{}: {}", name.as_str(), v),
                    timestamp: ts(),
                });
            }
        }

        let mut headers = extract_headers(&response);

        // Merge Set-Cookie headers from redirect responses into the final headers
        if !redirect_set_cookies.is_empty() {
            if let Some(final_set_cookie) = headers.get("set-cookie") {
                redirect_set_cookies.push(final_set_cookie.clone());
            }
            headers.insert("set-cookie".to_string(), redirect_set_cookies.join(", "));
        }

        // Read response body with streaming progress
        let transfer_start = Instant::now();
        let content_length = headers
            .get("content-length")
            .and_then(|v| v.parse::<u64>().ok());

        let mut body_bytes = match content_length {
            Some(len) => Vec::with_capacity(len as usize),
            None => Vec::new(),
        };
        let mut stream = response.bytes_stream();
        let mut last_progress_time = Instant::now();

        while let Some(chunk_result) = stream.next().await {
            let chunk = chunk_result.map_err(|e| format!("Failed to read response body: {}", e))?;
            body_bytes.extend_from_slice(&chunk);

            if let Some(ref cb) = on_progress {
                let now = Instant::now();
                if now.duration_since(last_progress_time).as_millis() >= 100 {
                    last_progress_time = now;
                    cb(body_bytes.len(), content_length);
                }
            }
        }

        // Send final progress
        if let Some(ref cb) = on_progress {
            cb(body_bytes.len(), content_length);
        }

        let body_size = body_bytes.len();
        let body_bytes = bytes::Bytes::from(body_bytes);
        timing.content_transfer = transfer_start.elapsed().as_millis() as i64;

        // Data received event
        timeline.push(TimelineEvent {
            category: TimelineEventCategory::Data,
            text: format!("{} received", format_bytes(body_size)),
            timestamp: ts(),
        });

        // Parse response data
        let content_type = headers.get("content-type").map(|s| s.as_str());
        let (data, category) = parse_response_body(&body_bytes, content_type);

        // Calculate total timing
        timing.total = start_time.elapsed().as_millis() as i64;

        // DNS was measured before the request; derive TCP/TLS from TTFB remainder
        let connection_overhead = (timing.ttfb - timing.dns_lookup).max(0);
        if is_https {
            timing.tcp_connection = connection_overhead * 2 / 5;
            timing.tls_handshake = connection_overhead * 3 / 5;
        } else {
            timing.tcp_connection = connection_overhead;
            timing.tls_handshake = 0;
        }

        let size = body_bytes.len();

        Ok(ResponseData {
            status,
            status_text,
            headers,
            data,
            duration: timing.total,
            size,
            error: Some(status >= 400),
            timing: Some(timing),
            content_category: Some(category),
            request_headers: Some(request_headers_map),
            request_url: Some(request_url),
            remote_address,
            redirect_chain: if redirect_chain.is_empty() {
                None
            } else {
                Some(redirect_chain)
            },
            timeline: Some(timeline),
        })
    }

    /// Build a reqwest Request from config using the provided client
    fn build_request_with_client(
        &self,
        client: &Client,
        config: &HttpRequestConfig,
    ) -> Result<Request, String> {
        // Convert HttpMethod string to reqwest::Method (supports custom methods)
        let method = Method::from_bytes(config.method.as_str().as_bytes())
            .map_err(|e| format!("Invalid HTTP method '{}': {}", config.method.as_str(), e))?;

        // Build URL with query parameters
        let url = build_url_with_params(&config.url, &config.params)?;

        // Create request builder
        let mut builder = client.request(method, &url);

        // Add headers
        // Configured auth replaces a hand-typed Authorization header. reqwest appends,
        // so leaving the user's in place would send both.
        let auth_sets_authorization = (config.auth_username.is_some()
            && config.auth_password.is_some())
            || (config.auth_username.is_none() && config.bearer_token.is_some());
        let (with_headers, user_headers) =
            apply_user_headers(builder, &config.headers, auth_sets_authorization);
        builder = with_headers;

        // Set default User-Agent if not provided by the user
        if !user_headers.user_agent {
            builder = builder.header("User-Agent", "Nouto");
        }

        // Add authentication
        if let Some(username) = &config.auth_username {
            if let Some(password) = &config.auth_password {
                builder = builder.basic_auth(username, Some(password));
            }
        } else if let Some(token) = &config.bearer_token {
            builder = builder.bearer_auth(token);
        }

        // Add body
        if config.body_type == "binary" {
            // Binary body: use raw bytes if available
            if let Some(bytes) = &config.body_bytes {
                builder = builder.body(bytes.clone());
            }
        } else if let Some(body_str) = &config.body {
            if !body_str.is_empty() {
                match config.body_type.as_str() {
                    "json" | "text" | "xml" | "x-www-form-urlencoded" => {
                        // reqwest appends headers, so adding a default next to the
                        // user's Content-Type would send two of them.
                        if !user_headers.content_type {
                            if let Some(ct) = default_body_content_type(&config.body_type) {
                                builder = builder.header("Content-Type", ct);
                            }
                        }
                        builder = builder.body(body_str.clone());
                    }
                    "form-data" => {
                        // Parse the JSON array of form items and build a multipart form
                        if let Ok(items) = serde_json::from_str::<Vec<Value>>(body_str) {
                            let mut form = reqwest::multipart::Form::new();
                            for item in &items {
                                let enabled = item
                                    .get("enabled")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                let key = item.get("key").and_then(|v| v.as_str()).unwrap_or("");
                                if !enabled || key.is_empty() {
                                    continue;
                                }
                                let field_type = item
                                    .get("fieldType")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("text");
                                let value =
                                    item.get("value").and_then(|v| v.as_str()).unwrap_or("");
                                if field_type == "file" && !value.is_empty() {
                                    // File field: read the file and attach it
                                    if let Ok(file_bytes) = std::fs::read(value) {
                                        let file_name = item
                                            .get("fileName")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or_else(|| {
                                                std::path::Path::new(value)
                                                    .file_name()
                                                    .and_then(|n| n.to_str())
                                                    .unwrap_or("file")
                                            })
                                            .to_string();
                                        let mime_type = item
                                            .get("fileMimeType")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("application/octet-stream")
                                            .to_string();
                                        let part = reqwest::multipart::Part::bytes(file_bytes)
                                            .file_name(file_name)
                                            .mime_str(&mime_type)
                                            .unwrap_or_else(|_| {
                                                reqwest::multipart::Part::bytes(vec![])
                                            });
                                        form = form.part(key.to_string(), part);
                                    }
                                } else {
                                    form = form.text(key.to_string(), value.to_string());
                                }
                            }
                            builder = builder.multipart(form);
                        } else {
                            // Fallback: send as raw body
                            builder = builder.body(body_str.clone());
                        }
                    }
                    _ => {
                        builder = builder.body(body_str.clone());
                    }
                };
            }
        }

        // Set timeout
        builder = builder.timeout(Duration::from_millis(config.timeout_ms));

        // Build the request
        builder
            .build()
            .map_err(|e| format!("Failed to build request: {}", e))
    }
}

impl Default for HttpClient {
    fn default() -> Self {
        Self::new().unwrap_or_else(|e| {
            log::warn!(
                "HTTP client init with TLS failed ({}), creating plain client",
                e
            );
            // Fallback: build a minimal client without native-tls
            HttpClient {
                client: reqwest::Client::builder()
                    .danger_accept_invalid_certs(true)
                    .build()
                    .expect("Failed to create even a fallback HTTP client"),
            }
        })
    }
}

/// Format byte count as human-readable string
fn format_bytes(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{} B", bytes)
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Build URL with query parameters
fn build_url_with_params(base_url: &str, params: &[KeyValue]) -> Result<String, String> {
    if params.is_empty() || !params.iter().any(|kv| kv.enabled && !kv.key.is_empty()) {
        return Ok(base_url.to_string());
    }

    let mut url =
        reqwest::Url::parse(base_url).map_err(|e| format!("Invalid URL '{}': {}", base_url, e))?;

    for kv in params {
        if kv.enabled && !kv.key.is_empty() {
            url.query_pairs_mut().append_pair(&kv.key, &kv.value);
        }
    }

    Ok(url.to_string())
}

/// Extract headers from response
fn extract_headers(response: &Response) -> HashMap<String, String> {
    header_map_to_map(response.headers())
}

/// Flatten a header map into lowercase name to value pairs
fn header_map_to_map(header_map: &reqwest::header::HeaderMap) -> HashMap<String, String> {
    let mut headers = HashMap::new();

    for (name, value) in header_map {
        if let Ok(value_str) = value.to_str() {
            // Repeated headers (several Set-Cookie lines, for example) are
            // joined into one value, like the Node client does.
            headers
                .entry(name.as_str().to_lowercase())
                .and_modify(|existing: &mut String| {
                    existing.push_str(", ");
                    existing.push_str(value_str);
                })
                .or_insert_with(|| value_str.to_string());
        }
    }

    headers
}

/// Parse response body based on content type
fn parse_response_body(bytes: &[u8], content_type: Option<&str>) -> (Value, ContentCategory) {
    // Check content-type FIRST for known binary formats
    if let Some(ct) = content_type {
        let ct_lower = ct.to_lowercase();

        // Images: return base64-encoded data for preview
        if ct_lower.starts_with("image/") {
            return (Value::String(BASE64.encode(bytes)), ContentCategory::Image);
        }

        // PDF: return base64-encoded data for preview
        if ct_lower.contains("application/pdf") {
            return (Value::String(BASE64.encode(bytes)), ContentCategory::Pdf);
        }

        // Audio/video/archives: return base64-encoded data for download
        if ct_lower.starts_with("audio/")
            || ct_lower.starts_with("video/")
            || ct_lower.contains("application/octet-stream")
            || ct_lower.contains("application/zip")
            || ct_lower.contains("application/gzip")
        {
            return (Value::String(BASE64.encode(bytes)), ContentCategory::Binary);
        }
    }

    // Try to parse as UTF-8 text
    let text = match std::str::from_utf8(bytes) {
        Ok(s) => s,
        Err(_) => {
            // Binary data (non-UTF8): return base64-encoded for download
            return (Value::String(BASE64.encode(bytes)), ContentCategory::Binary);
        }
    };

    // Determine content category from content-type header
    if let Some(ct) = content_type {
        let ct_lower = ct.to_lowercase();

        // JSON
        if ct_lower.contains("application/json") || ct_lower.contains("+json") {
            match serde_json::from_str::<Value>(text) {
                Ok(json) => return (json, ContentCategory::Json),
                Err(_) => return (Value::String(text.to_string()), ContentCategory::Text),
            }
        }

        // HTML
        if ct_lower.contains("text/html") {
            return (Value::String(text.to_string()), ContentCategory::Html);
        }

        // XML
        if ct_lower.contains("application/xml") || ct_lower.contains("text/xml") {
            return (Value::String(text.to_string()), ContentCategory::Xml);
        }
    }

    // Try to parse as JSON anyway (for APIs that don't set proper content-type)
    if let Ok(json) = serde_json::from_str::<Value>(text) {
        return (json, ContentCategory::Json);
    }

    // Default to text
    (Value::String(text.to_string()), ContentCategory::Text)
}

/// Inserts `name: value` unless the map already has that header in any letter case.
/// Header names are case-insensitive, so a user's `content-type` must win over a default.
pub fn set_default_header(headers: &mut HashMap<String, String>, name: &str, value: String) {
    if !headers.keys().any(|k| k.trim().eq_ignore_ascii_case(name)) {
        headers.insert(name.to_string(), value);
    }
}

/// Sets a request header, removing any existing entry with the same name in any
/// letter case first. reqwest appends headers, so pushing a second `Authorization`
/// next to the user's would send both.
pub fn replace_header(headers: &mut Vec<KeyValue>, name: &str, value: String) {
    headers.retain(|h| !h.key.trim().eq_ignore_ascii_case(name));
    headers.push(KeyValue {
        id: String::new(),
        key: name.to_string(),
        value,
        enabled: true,
        ..Default::default()
    });
}

/// Which headers the user supplied that the client would otherwise default.
#[derive(Debug, Default, PartialEq)]
struct UserHeaderFlags {
    user_agent: bool,
    content_type: bool,
}

/// Adds the enabled headers, trimmed, and reports whether User-Agent or
/// Content-Type was among them. With `skip_authorization`, Authorization headers
/// are left out because configured auth will add its own.
/// Surrounding whitespace is not part of a field value and makes a name invalid.
fn apply_user_headers(
    mut builder: reqwest::RequestBuilder,
    headers: &[KeyValue],
    skip_authorization: bool,
) -> (reqwest::RequestBuilder, UserHeaderFlags) {
    let mut flags = UserHeaderFlags::default();
    for kv in headers {
        let name = kv.key.trim();
        if kv.enabled && !name.is_empty() {
            if skip_authorization && name.eq_ignore_ascii_case("authorization") {
                continue;
            }
            if name.eq_ignore_ascii_case("user-agent") {
                flags.user_agent = true;
            } else if name.eq_ignore_ascii_case("content-type") {
                flags.content_type = true;
            }
            builder = builder.header(name, kv.value.trim());
        }
    }
    (builder, flags)
}

/// Content-Type to add for a text body type when the user didn't set one.
fn default_body_content_type(body_type: &str) -> Option<&'static str> {
    match body_type {
        "json" => Some("application/json"),
        "text" => Some("text/plain"),
        "xml" => Some("application/xml"),
        "x-www-form-urlencoded" => Some("application/x-www-form-urlencoded"),
        _ => None,
    }
}

/// Convert HTTP status code to text description
fn status_code_to_text(status: StatusCode) -> String {
    status.canonical_reason().unwrap_or("Unknown").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- User headers ---

    fn header(key: &str, value: &str) -> KeyValue {
        KeyValue {
            key: key.to_string(),
            value: value.to_string(),
            enabled: true,
            ..Default::default()
        }
    }

    #[test]
    fn user_headers_are_trimmed_and_blank_names_skipped() {
        let headers = vec![
            header("Accept ", " application/json "),
            header(" User-Agent", "custom"),
            header("   ", "dropped"),
        ];

        let (builder, flags) =
            apply_user_headers(Client::new().get("http://example.com"), &headers, false);
        let request = builder.build().unwrap();

        assert!(flags.user_agent);
        assert!(!flags.content_type);
        assert_eq!(request.headers().len(), 2);
        assert_eq!(request.headers()["accept"], "application/json");
    }

    #[test]
    fn user_content_type_is_detected_in_any_case() {
        let headers = vec![header("content-type", "application/yaml")];
        let (_, flags) =
            apply_user_headers(Client::new().get("http://example.com"), &headers, false);
        assert!(flags.content_type);
    }

    // --- Content-Type defaults ---

    #[test]
    fn set_default_header_respects_existing_header_in_any_case() {
        let mut map = HashMap::new();
        map.insert("content-type".to_string(), "application/yaml".to_string());
        set_default_header(&mut map, "Content-Type", "text/plain".to_string());
        assert_eq!(map.len(), 1);
        assert_eq!(map["content-type"], "application/yaml");

        let mut empty = HashMap::new();
        set_default_header(&mut empty, "Content-Type", "text/plain".to_string());
        assert_eq!(empty["Content-Type"], "text/plain");
    }

    fn text_body_config(headers: Vec<KeyValue>) -> HttpRequestConfig {
        HttpRequestConfig {
            method: HttpMethod("POST".to_string()),
            url: "http://example.com".to_string(),
            headers,
            params: vec![],
            body: Some("name: Alice".to_string()),
            body_bytes: None,
            body_type: "text".to_string(),
            timeout_ms: 0,
            auth_username: None,
            auth_password: None,
            bearer_token: None,
            ssl: None,
            proxy: None,
            follow_redirects: true,
            max_redirects: 10,
        }
    }

    fn content_types(request: &Request) -> Vec<String> {
        request
            .headers()
            .get_all(reqwest::header::CONTENT_TYPE)
            .iter()
            .map(|v| v.to_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn user_content_type_is_sent_once() {
        let client = HttpClient::new().unwrap();
        for name in ["Content-Type", "content-type", "CONTENT-TYPE"] {
            let config = text_body_config(vec![header(name, "application/yaml")]);
            let request = client
                .build_request_with_client(&Client::new(), &config)
                .unwrap();
            assert_eq!(
                content_types(&request),
                vec!["application/yaml"],
                "{}",
                name
            );
        }
    }

    fn authorizations(request: &Request) -> Vec<String> {
        request
            .headers()
            .get_all(reqwest::header::AUTHORIZATION)
            .iter()
            .map(|v| v.to_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn bearer_auth_replaces_user_authorization_header() {
        let client = HttpClient::new().unwrap();
        for name in ["Authorization", "authorization"] {
            let mut config = text_body_config(vec![header(name, "Bearer typed")]);
            config.bearer_token = Some("token123".to_string());
            let request = client
                .build_request_with_client(&Client::new(), &config)
                .unwrap();
            assert_eq!(
                authorizations(&request),
                vec!["Bearer token123"],
                "{}",
                name
            );
        }
    }

    #[test]
    fn basic_auth_replaces_user_authorization_header() {
        let client = HttpClient::new().unwrap();
        let mut config = text_body_config(vec![header("authorization", "Bearer typed")]);
        config.auth_username = Some("user".to_string());
        config.auth_password = Some("pass".to_string());
        let request = client
            .build_request_with_client(&Client::new(), &config)
            .unwrap();
        let values = authorizations(&request);
        assert_eq!(values.len(), 1);
        assert!(values[0].starts_with("Basic "), "{}", values[0]);
    }

    #[test]
    fn user_authorization_header_is_kept_without_configured_auth() {
        let client = HttpClient::new().unwrap();
        let config = text_body_config(vec![header("authorization", "Bearer typed")]);
        let request = client
            .build_request_with_client(&Client::new(), &config)
            .unwrap();
        assert_eq!(authorizations(&request), vec!["Bearer typed"]);
    }

    #[test]
    fn replace_header_drops_every_spelling_then_adds_one() {
        let mut headers = vec![
            header("authorization", "old"),
            header("AUTHORIZATION", "older"),
            header("Accept", "*/*"),
        ];
        replace_header(&mut headers, "Authorization", "new".to_string());
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[0].key, "Accept");
        assert_eq!(headers[1].key, "Authorization");
        assert_eq!(headers[1].value, "new");
        assert!(headers[1].enabled);
    }

    #[test]
    fn body_type_default_content_type_is_used_when_none_set() {
        let client = HttpClient::new().unwrap();
        let request = client
            .build_request_with_client(&Client::new(), &text_body_config(vec![]))
            .unwrap();
        assert_eq!(content_types(&request), vec!["text/plain"]);
    }

    #[test]
    fn untrimmed_header_name_is_rejected_by_reqwest() {
        let result = Client::new()
            .get("http://example.com")
            .header("Accept ", "application/json")
            .build();

        assert!(result.is_err());
    }

    // --- Header flattening ---

    #[test]
    fn header_map_keeps_every_set_cookie_value() {
        use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, SET_COOKIE};
        let mut map = HeaderMap::new();
        map.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        map.append(
            SET_COOKIE,
            HeaderValue::from_static("a=1; Path=/; HttpOnly"),
        );
        map.append(SET_COOKIE, HeaderValue::from_static("b=2; Path=/"));

        let flat = header_map_to_map(&map);
        assert_eq!(flat.get("content-type").unwrap(), "application/json");
        assert_eq!(
            flat.get("set-cookie").unwrap(),
            "a=1; Path=/; HttpOnly, b=2; Path=/"
        );
    }

    // --- URL Building Tests ---

    #[test]
    fn test_build_url_with_params() {
        let url = "https://api.example.com/endpoint";
        let params = vec![
            KeyValue {
                id: "1".to_string(),
                key: "foo".to_string(),
                value: "bar".to_string(),
                enabled: true,
                ..Default::default()
            },
            KeyValue {
                id: "2".to_string(),
                key: "baz".to_string(),
                value: "qux".to_string(),
                enabled: true,
                ..Default::default()
            },
            KeyValue {
                id: "3".to_string(),
                key: "disabled".to_string(),
                value: "ignored".to_string(),
                enabled: false,
                ..Default::default()
            },
        ];

        let result = build_url_with_params(url, &params).unwrap();
        assert!(result.contains("foo=bar"));
        assert!(result.contains("baz=qux"));
        assert!(!result.contains("disabled"));
    }

    #[test]
    fn test_build_url_with_no_params() {
        let url = "https://api.example.com/endpoint";
        let params = vec![];
        let result = build_url_with_params(url, &params).unwrap();
        assert_eq!(result, url);
    }

    #[test]
    fn test_build_url_with_existing_query_params() {
        let url = "https://api.example.com/endpoint?existing=param";
        let params = vec![KeyValue {
            id: "1".to_string(),
            key: "new".to_string(),
            value: "value".to_string(),
            enabled: true,
            ..Default::default()
        }];
        let result = build_url_with_params(url, &params).unwrap();
        assert!(result.contains("existing=param"));
        assert!(result.contains("new=value"));
    }

    #[test]
    fn test_build_url_with_special_characters() {
        let url = "https://api.example.com/endpoint";
        let params = vec![KeyValue {
            id: "1".to_string(),
            key: "q".to_string(),
            value: "hello world".to_string(),
            enabled: true,
            ..Default::default()
        }];
        let result = build_url_with_params(url, &params).unwrap();
        assert!(result.contains("hello%20world") || result.contains("hello+world"));
    }

    #[test]
    fn test_build_url_with_invalid_url() {
        let url = "not a valid url";
        let params = vec![KeyValue {
            id: "1".to_string(),
            key: "foo".to_string(),
            value: "bar".to_string(),
            enabled: true,
            ..Default::default()
        }];
        let result = build_url_with_params(url, &params);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Invalid URL"));
    }

    // --- Response Parsing Tests ---

    #[test]
    fn test_parse_json_response() {
        let json_bytes = b"{\"message\": \"hello\"}";
        let (data, category) = parse_response_body(json_bytes, Some("application/json"));

        assert!(matches!(category, ContentCategory::Json));
        assert_eq!(data["message"], "hello");
    }

    #[test]
    fn test_parse_json_with_charset() {
        let json_bytes = b"{\"data\": 123}";
        let (data, category) =
            parse_response_body(json_bytes, Some("application/json; charset=utf-8"));

        assert!(matches!(category, ContentCategory::Json));
        assert_eq!(data["data"], 123);
    }

    #[test]
    fn test_parse_json_plus_content_type() {
        let json_bytes = b"{\"type\": \"test\"}";
        let (data, category) = parse_response_body(json_bytes, Some("application/hal+json"));

        assert!(matches!(category, ContentCategory::Json));
        assert_eq!(data["type"], "test");
    }

    #[test]
    fn test_parse_invalid_json_as_text() {
        let invalid_json = b"{not valid json}";
        let (data, category) = parse_response_body(invalid_json, Some("application/json"));

        assert!(matches!(category, ContentCategory::Text));
        assert!(data.is_string());
    }

    #[test]
    fn test_parse_text_response() {
        let text_bytes = b"Plain text response";
        let (data, category) = parse_response_body(text_bytes, Some("text/plain"));

        assert!(matches!(category, ContentCategory::Text));
        assert_eq!(data, "Plain text response");
    }

    #[test]
    fn test_parse_html_response() {
        let html_bytes = b"<html><body>Hello</body></html>";
        let (data, category) = parse_response_body(html_bytes, Some("text/html"));

        assert!(matches!(category, ContentCategory::Html));
        assert!(data.as_str().unwrap().contains("<html>"));
    }

    #[test]
    fn test_parse_xml_response() {
        let xml_bytes = b"<?xml version=\"1.0\"?><root><item>test</item></root>";
        let (data, category) = parse_response_body(xml_bytes, Some("application/xml"));

        assert!(matches!(category, ContentCategory::Xml));
        assert!(data.as_str().unwrap().contains("<?xml"));
    }

    #[test]
    fn test_parse_image_response() {
        // Use actual binary data (non-UTF8)
        let image_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF]; // PNG header + invalid UTF8
        let (data, category) = parse_response_body(&image_bytes, Some("image/png"));

        assert!(matches!(category, ContentCategory::Image));
        // Should be base64-encoded
        let b64 = data.as_str().unwrap();
        let decoded = BASE64.decode(b64).unwrap();
        assert_eq!(decoded, image_bytes);
    }

    #[test]
    fn test_parse_pdf_response() {
        let pdf_bytes = b"%PDF-1.4";
        let (data, category) = parse_response_body(pdf_bytes, Some("application/pdf"));

        assert!(matches!(category, ContentCategory::Pdf));
        // Should be base64-encoded
        let b64 = data.as_str().unwrap();
        let decoded = BASE64.decode(b64).unwrap();
        assert_eq!(decoded, pdf_bytes);
    }

    #[test]
    fn test_parse_binary_response() {
        // Use actual binary data (non-UTF8)
        let binary_bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, 0xFF]; // JPEG header + invalid UTF8
        let (_data, category) = parse_response_body(&binary_bytes, Some("image/jpeg"));

        assert!(matches!(category, ContentCategory::Image));
    }

    #[test]
    fn test_parse_json_without_content_type() {
        let json_bytes = b"{\"auto\": \"detected\"}";
        let (data, category) = parse_response_body(json_bytes, None);

        assert!(matches!(category, ContentCategory::Json));
        assert_eq!(data["auto"], "detected");
    }

    #[test]
    fn test_parse_invalid_utf8_as_binary() {
        let invalid_utf8 = vec![0xFF, 0xFE, 0xFD];
        let (data, category) = parse_response_body(&invalid_utf8, None);

        assert!(matches!(category, ContentCategory::Binary));
        // Should be base64-encoded
        let b64 = data.as_str().unwrap();
        let decoded = BASE64.decode(b64).unwrap();
        assert_eq!(decoded, invalid_utf8);
    }

    // --- Status Code Tests ---

    #[test]
    fn test_status_code_to_text() {
        assert_eq!(status_code_to_text(StatusCode::OK), "OK");
        assert_eq!(status_code_to_text(StatusCode::NOT_FOUND), "Not Found");
        assert_eq!(
            status_code_to_text(StatusCode::INTERNAL_SERVER_ERROR),
            "Internal Server Error"
        );
        assert_eq!(status_code_to_text(StatusCode::CREATED), "Created");
    }

    // --- HTTP Client Tests ---

    #[test]
    fn test_http_client_creation() {
        let client = HttpClient::new();
        assert!(client.is_ok());
    }

    #[test]
    fn test_http_client_default() {
        let _client = HttpClient::default();
        // Should not panic
    }

    // --- HTTP Method Conversion Tests ---

    #[test]
    fn test_standard_http_methods() {
        let methods = vec!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
        for m in &methods {
            let method = Method::from_bytes(m.as_bytes());
            assert!(method.is_ok(), "Standard method {} should be valid", m);
        }
    }

    #[test]
    fn test_custom_http_methods() {
        let custom = vec!["LIST", "SEARCH", "PURGE", "PROPFIND"];
        for m in &custom {
            let method = Method::from_bytes(m.as_bytes());
            assert!(method.is_ok(), "Custom method {} should be valid", m);
        }
    }

    // Integration tests would require a mock server, so we'll skip those for now
    // Those should be in a separate integration test file with a test server
}
