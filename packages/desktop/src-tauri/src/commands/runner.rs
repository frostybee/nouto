// Collection Runner command handlers for Tauri
// Executes a sequence of HTTP requests from a collection, emitting progress events

use super::ProjectDirState;
use crate::error::AppError;
use crate::models::types::{
    AuthState, AuthType, CollectionRunConfig, CollectionRunRequestResult, CollectionRunResult,
    HttpMethod, KeyValue,
};
use crate::services::http_client::{set_default_header, HttpClient, HttpRequestConfig};
use crate::services::runner_history::RunnerHistory as RunnerHistorySvc;
use crate::services::storage::{ProjectStorageService, StorageService};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

/// Registry for cancelling in-flight collection runs (newtype to avoid Tauri manage collision)
pub struct RunnerRegistry(pub Arc<AtomicBool>);

pub fn init_runner_registry() -> RunnerRegistry {
    RunnerRegistry(Arc::new(AtomicBool::new(false)))
}

/// Payload for start_collection_run command
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartCollectionRunData {
    pub collection_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    pub config: CollectionRunConfig,
    pub request_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
}

/// Start a collection run: execute requests sequentially, emitting progress events
#[tauri::command]
pub async fn start_collection_run(
    data: StartCollectionRunData,
    app: AppHandle,
    registry: tauri::State<'_, RunnerRegistry>,
    project_dir: tauri::State<'_, ProjectDirState>,
) -> Result<(), AppError> {
    // Reset cancellation flag
    registry.0.store(false, Ordering::SeqCst);
    let cancelled = registry.0.clone();

    // Load collections from disk: use project storage if a project is open, else default
    let project_path: Option<PathBuf> = project_dir.lock().await.clone();
    let (collections_json, environments_json) = if let Some(ref dir) = project_path {
        let project_storage = ProjectStorageService::new(dir.clone());
        let cols = project_storage
            .load_collections()
            .await
            .unwrap_or(serde_json::json!([]));
        let envs = project_storage
            .load_environments()
            .await
            .unwrap_or(Value::Null);
        (cols, envs)
    } else {
        let storage = app.state::<StorageService>();
        let cols = storage
            .load_collections()
            .await
            .map_err(AppError::Storage)?;
        let envs = storage.load_environments().await.unwrap_or(Value::Null);
        (cols, envs)
    };
    // Variable layers, lowest to highest priority: globals, then the collection
    // and folder variables of each request (resolved per request below), then
    // the active environment. Variables set by scripts join the top layer.
    let global_variables = build_env_variable_map(&environments_json, None);
    let mut active_env_variables =
        active_environment_variable_map(&environments_json, data.environment_id.as_deref());

    // Find the target collection
    let collections = collections_json
        .as_array()
        .ok_or_else(|| AppError::Other("Collections is not an array".to_string()))?;

    let collection = collections
        .iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(&data.collection_id))
        .ok_or_else(|| AppError::Other("Collection not found".to_string()))?;

    let collection_name = collection
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown")
        .to_string();

    // Recursively collect all requests from items
    let items = if let Some(folder_id) = &data.folder_id {
        find_folder_items(
            collection.get("items").and_then(|v| v.as_array()),
            folder_id,
        )
        .ok_or_else(|| AppError::Other("Folder not found".to_string()))?
    } else {
        collection
            .get("items")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
    };

    let all_requests = collect_requests(&items);

    // Filter and order by request_ids
    let request_map: HashMap<&str, &Value> = all_requests
        .iter()
        .filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(|id| (id, *r)))
        .collect();

    let ordered_requests: Vec<&Value> = data
        .request_ids
        .iter()
        .filter_map(|id| request_map.get(id.as_str()).copied())
        .collect();

    let started_at = chrono::Utc::now().to_rfc3339();
    let collection_id = data.collection_id.clone();
    let stop_on_failure = data.config.stop_on_failure;
    let delay_ms = data.config.delay_ms;
    let data_rows = data.config.data_rows.clone();

    // Clone request data and collection for the async task
    let requests_owned: Vec<Value> = ordered_requests.into_iter().cloned().collect();
    let collection = collection.clone();

    // For data-driven testing: if data_rows is present, run the full sequence once per row
    let data_iterations: Vec<Option<HashMap<String, String>>> = match &data_rows {
        Some(rows) if !rows.is_empty() => rows.iter().map(|r| Some(r.clone())).collect(),
        _ => vec![None], // Single iteration with no substitution
    };

    let total_iterations = data_iterations.len();
    let requests_per_iteration = requests_owned.len();
    let total = requests_per_iteration * total_iterations;

    tokio::spawn(async move {
        let http_client = match HttpClient::new() {
            Ok(c) => c,
            Err(e) => {
                let _ = app.emit(
                    "collectionRunComplete",
                    serde_json::json!({
                        "data": {
                            "collectionId": collection_id,
                            "collectionName": collection_name,
                            "startedAt": started_at,
                            "completedAt": chrono::Utc::now().to_rfc3339(),
                            "totalRequests": total,
                            "passedRequests": 0,
                            "failedRequests": total,
                            "skippedRequests": 0,
                            "totalDuration": 0,
                            "results": [],
                            "stoppedEarly": true
                        }
                    }),
                );
                log::error!("Failed to create HTTP client: {}", e);
                return;
            }
        };

        let mut results: Vec<CollectionRunRequestResult> = Vec::new();
        let mut stopped_early = false;
        let mut global_index = 0;

        'outer: for (_iter_index, data_row) in data_iterations.iter().enumerate() {
            // Build name→index and id→index maps for setNextRequest jump support
            let name_to_idx: HashMap<String, usize> = requests_owned
                .iter()
                .enumerate()
                .filter_map(|(i, r)| r["name"].as_str().map(|n| (n.to_string(), i)))
                .collect();
            let id_to_idx: HashMap<String, usize> = requests_owned
                .iter()
                .enumerate()
                .filter_map(|(i, r)| r["id"].as_str().map(|id| (id.to_string(), i)))
                .collect();

            let mut cursor: usize = 0;
            let max_steps = requests_owned.len() * 10;
            let mut steps_taken: usize = 0;

            while cursor < requests_owned.len() {
                steps_taken += 1;
                if steps_taken > max_steps {
                    let _ = app.emit("collectionRunWarning", serde_json::json!({
                        "data": { "message": "setNextRequest loop guard triggered — stopping after too many jumps" }
                    }));
                    stopped_early = true;
                    break 'outer;
                }
                let request_json = &requests_owned[cursor];
                // Check cancellation
                if cancelled.load(Ordering::SeqCst) {
                    stopped_early = true;
                    break 'outer;
                }

                // Variables in scope for this request
                let raw_req_id = request_json
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let mut env_variables = request_variable_map(
                    &global_variables,
                    &collection,
                    raw_req_id,
                    &active_env_variables,
                );

                // Apply the auth and headers the request inherits from its folders and
                // collection, before substitution so their variables are resolved too
                let inherited_request = apply_inheritance(&collection, request_json);

                // Apply variable substitution: environment variables first, then data row overrides
                let mut effective_request =
                    substitute_env_variables(&inherited_request, &env_variables);
                if let Some(row) = data_row {
                    effective_request = substitute_data_variables(&effective_request, row);
                }

                let req_name = effective_request
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let req_id = effective_request
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let req_method_str = effective_request
                    .get("method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("GET")
                    .to_string();
                let req_url = effective_request
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                // Emit progress
                let _ = app.emit(
                    "collectionRunProgress",
                    serde_json::json!({
                        "data": {
                            "current": global_index + 1,
                            "total": total,
                            "requestName": req_name
                        }
                    }),
                );

                // Non-HTTP protocols (gRPC, WebSocket, SSE) cannot be executed by the runner
                if let Some(reason) = runner_skip_reason(&effective_request) {
                    let skipped_result = CollectionRunRequestResult {
                        request_id: req_id.clone(),
                        request_name: req_name.clone(),
                        method: HttpMethod(req_method_str.clone()),
                        url: req_url.clone(),
                        status: 0,
                        status_text: "Skipped".to_string(),
                        duration: 0,
                        size: 0,
                        passed: false,
                        skipped: true,
                        error: Some(reason),
                        assertion_results: None,
                        script_test_results: None,
                        response_data: None,
                        response_headers: None,
                        script_logs: None,
                    };
                    let _ = app.emit(
                        "collectionRunRequestResult",
                        serde_json::json!({ "data": &skipped_result }),
                    );
                    results.push(skipped_result);
                    cursor += 1;
                    global_index += 1;
                    continue;
                }

                // Resolve script chain (collection -> folders -> request)
                let (mut pre_scripts, mut post_scripts) =
                    resolve_script_chain(&collection, &req_id);

                // Add request-level scripts
                let script_inheritance = effective_request
                    .get("scriptInheritance")
                    .and_then(|v| v.as_str())
                    .unwrap_or("inherit");
                if script_inheritance == "own" {
                    // Only use request's own scripts
                    pre_scripts.clear();
                    post_scripts.clear();
                }
                if let Some(scripts) = effective_request.get("scripts") {
                    if let Some(pre) = scripts.get("preRequest").and_then(|v| v.as_str()) {
                        if !pre.trim().is_empty() {
                            pre_scripts.push((req_name.clone(), pre.to_string()));
                        }
                    }
                    if let Some(post) = scripts.get("postResponse").and_then(|v| v.as_str()) {
                        if !post.trim().is_empty() {
                            post_scripts.push((req_name.clone(), post.to_string()));
                        }
                    }
                }

                // Build script context environment data
                let env_vars_for_script: Vec<Value> = env_variables
                    .iter()
                    .map(|(k, v)| serde_json::json!({"key": k, "value": v, "enabled": true}))
                    .collect();
                let script_env = serde_json::json!({ "variables": env_vars_for_script });

                let mut all_test_results: Vec<crate::services::script_engine::ScriptTestResult> =
                    Vec::new();
                let mut all_logs: Vec<crate::services::script_engine::ScriptLogEntry> = Vec::new();
                let mut script_error: Option<String> = None;

                // Run pre-request scripts
                for (_source_name, script_code) in &pre_scripts {
                    let request_json = serde_json::json!({
                        "method": req_method_str,
                        "url": effective_request.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                        "headers": effective_request.get("headers")
                            .and_then(|v| v.as_array())
                            .map(|arr| arr.iter()
                                .filter(|h| h.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false))
                                .map(|h| (
                                    h.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                    h.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                ))
                                .collect::<std::collections::HashMap<String, String>>())
                            .unwrap_or_default(),
                    });

                    let ctx = crate::services::script_engine::ScriptContext {
                        request: request_json,
                        response: None,
                        environment: script_env.clone(),
                        global_variables: Value::Array(vec![]),
                        info: Some(serde_json::json!({
                            "requestName": req_name,
                            "currentIteration": _iter_index,
                            "totalIterations": total_iterations,
                        })),
                        cookies: vec![],
                    };

                    let result = crate::services::script_engine::ScriptEngine::execute_pre_request(
                        script_code,
                        &ctx,
                    )
                    .await;

                    if !result.cookie_mutations.is_empty() {
                        let _ = app.emit(
                            "cookieMutations",
                            serde_json::json!({ "data": result.cookie_mutations }),
                        );
                    }

                    all_logs.extend(result.logs);
                    all_test_results.extend(result.test_results);

                    // Apply variable mutations to runner env
                    for var in &result.variables_to_set {
                        env_variables.insert(var.key.clone(), var.value.clone());
                        active_env_variables.insert(var.key.clone(), var.value.clone());
                    }

                    // Apply request modifications
                    if let Some(ref modified) = result.modified_request {
                        if let Some(url) = modified["url"].as_str() {
                            if let Some(obj) = effective_request.as_object_mut() {
                                obj.insert("url".to_string(), Value::String(url.to_string()));
                            }
                        }
                        if let Some(method) = modified["method"].as_str() {
                            if let Some(obj) = effective_request.as_object_mut() {
                                obj.insert("method".to_string(), Value::String(method.to_string()));
                            }
                        }
                    }

                    if let Some(ref err) = result.error {
                        script_error = Some(err.clone());
                        break;
                    }
                }

                // Execute the HTTP request
                let result = execute_request_from_json(&http_client, &effective_request).await;

                let mut next_request_name: Option<String> = None;

                let request_result = match result {
                    Ok(response) => {
                        let passed = response.error.is_none() || !response.error.unwrap_or(false);

                        // Run post-response scripts (always, even on failed requests)
                        {
                            let response_json = serde_json::json!({
                                "status": response.status,
                                "statusText": response.status_text,
                                "headers": response.headers,
                                "body": response.data,
                                "duration": response.duration,
                                "size": response.size,
                                "error": response.error,
                            });

                            // Rebuild env vars for script (may have been updated by pre-request scripts)
                            let env_vars_for_post: Vec<Value> = env_variables.iter()
                                .map(|(k, v)| serde_json::json!({"key": k, "value": v, "enabled": true}))
                                .collect();
                            let script_env_post =
                                serde_json::json!({ "variables": env_vars_for_post });

                            for (_source_name, script_code) in &post_scripts {
                                let request_json = serde_json::json!({
                                    "method": response.request_url.as_deref().unwrap_or(&req_method_str),
                                    "url": req_url,
                                });

                                let ctx = crate::services::script_engine::ScriptContext {
                                    request: request_json,
                                    response: Some(response_json.clone()),
                                    environment: script_env_post.clone(),
                                    global_variables: Value::Array(vec![]),
                                    info: Some(serde_json::json!({
                                        "requestName": req_name,
                                        "currentIteration": _iter_index,
                                        "totalIterations": total_iterations,
                                    })),
                                    cookies: vec![],
                                };

                                let script_result = crate::services::script_engine::ScriptEngine::execute_post_response(
                                    script_code, &ctx
                                ).await;

                                if !script_result.cookie_mutations.is_empty() {
                                    let _ = app.emit("cookieMutations",
                                        serde_json::json!({ "data": script_result.cookie_mutations }));
                                }

                                all_logs.extend(script_result.logs);
                                all_test_results.extend(script_result.test_results);

                                // Apply variable mutations to runner env
                                for var in &script_result.variables_to_set {
                                    env_variables.insert(var.key.clone(), var.value.clone());
                                    active_env_variables.insert(var.key.clone(), var.value.clone());
                                }

                                // Capture setNextRequest
                                if let Some(ref next) = script_result.next_request {
                                    next_request_name = Some(next.clone());
                                }

                                if let Some(ref err) = script_result.error {
                                    script_error = Some(err.clone());
                                    break;
                                }
                            }
                        }

                        // Convert script engine types to runner types for the result
                        let test_results_for_result: Option<
                            Vec<crate::models::types::ScriptTestResult>,
                        > = if all_test_results.is_empty() {
                            None
                        } else {
                            Some(
                                all_test_results
                                    .iter()
                                    .map(|t| crate::models::types::ScriptTestResult {
                                        name: t.name.clone(),
                                        passed: t.passed,
                                        error: t.error.clone(),
                                    })
                                    .collect(),
                            )
                        };

                        let logs_for_result: Option<Vec<crate::models::types::ScriptLogEntry>> =
                            if all_logs.is_empty() {
                                None
                            } else {
                                Some(
                                    all_logs
                                        .iter()
                                        .map(|l| crate::models::types::ScriptLogEntry {
                                            level: l.level.clone(),
                                            args: vec![l.message.clone()],
                                            timestamp: chrono::Utc::now().timestamp_millis(),
                                        })
                                        .collect(),
                                )
                            };

                        // Check if any script tests failed
                        let script_tests_passed = all_test_results.iter().all(|t| t.passed);

                        CollectionRunRequestResult {
                            request_id: req_id.clone(),
                            request_name: req_name.clone(),
                            method: HttpMethod(req_method_str.clone()),
                            url: req_url.clone(),
                            status: response.status,
                            status_text: response.status_text.clone(),
                            duration: response.duration,
                            size: response.size,
                            passed: passed && script_tests_passed && script_error.is_none(),
                            skipped: false,
                            error: if !passed {
                                Some(
                                    response
                                        .data
                                        .as_str()
                                        .unwrap_or("Request failed")
                                        .to_string(),
                                )
                            } else if let Some(ref err) = script_error {
                                Some(format!("Script error: {}", err))
                            } else if !script_tests_passed {
                                let failed: Vec<&str> = all_test_results
                                    .iter()
                                    .filter(|t| !t.passed)
                                    .map(|t| t.name.as_str())
                                    .collect();
                                Some(format!("Failed tests: {}", failed.join(", ")))
                            } else {
                                None
                            },
                            assertion_results: None,
                            script_test_results: test_results_for_result,
                            response_data: Some(response.data),
                            response_headers: Some(response.headers),
                            script_logs: logs_for_result,
                        }
                    }
                    Err(error_msg) => CollectionRunRequestResult {
                        request_id: req_id.clone(),
                        request_name: req_name.clone(),
                        method: HttpMethod(req_method_str.clone()),
                        url: req_url.clone(),
                        status: 0,
                        status_text: "Error".to_string(),
                        duration: 0,
                        size: 0,
                        passed: false,
                        skipped: false,
                        error: Some(error_msg.to_string()),
                        assertion_results: None,
                        script_test_results: None,
                        response_data: None,
                        response_headers: None,
                        script_logs: None,
                    },
                };

                // Emit individual result
                let _ = app.emit(
                    "collectionRunRequestResult",
                    serde_json::json!({
                        "data": &request_result
                    }),
                );

                let failed = !request_result.passed;
                results.push(request_result);

                // Stop on failure if configured
                if failed && stop_on_failure {
                    stopped_early = true;
                    break 'outer;
                }

                // Handle setNextRequest — jump to named/id request, stop, or fall through
                if let Some(next_name) = next_request_name.take() {
                    if next_name == "null" || next_name == "__stop__" {
                        stopped_early = true;
                        break;
                    }
                    if let Some(&target_idx) = name_to_idx
                        .get(&next_name)
                        .or_else(|| id_to_idx.get(&next_name))
                    {
                        cursor = target_idx;
                        global_index += 1;
                        continue; // jump — skip delay and sequential cursor advance
                    }
                    log::warn!(
                        "setNextRequest: '{}' not found, advancing sequentially",
                        next_name
                    );
                }

                // Delay between requests
                if delay_ms > 0 && global_index < total - 1 {
                    tokio::time::sleep(tokio::time::Duration::from_millis(delay_ms as u64)).await;
                }

                cursor += 1;
                global_index += 1;
            } // end while cursor
        } // end 'outer data_iterations loop

        // Check if cancelled during delay
        if cancelled.load(Ordering::SeqCst) && results.len() < total {
            let _ = app.emit(
                "collectionRunCancelled",
                serde_json::json!({
                    "data": {}
                }),
            );
            return;
        }

        // Build summary
        let passed_count = results.iter().filter(|r| r.passed && !r.skipped).count();
        let failed_count = results.iter().filter(|r| !r.passed && !r.skipped).count();
        let explicitly_skipped = results.iter().filter(|r| r.skipped).count();
        let skipped_count = explicitly_skipped + total.saturating_sub(results.len());
        let total_duration: i64 = results.iter().map(|r| r.duration).sum();

        let run_result = CollectionRunResult {
            collection_id,
            collection_name,
            started_at,
            completed_at: chrono::Utc::now().to_rfc3339(),
            total_requests: total,
            passed_requests: passed_count,
            failed_requests: failed_count,
            skipped_requests: skipped_count,
            total_duration,
            results,
            stopped_early,
        };

        // Persist runner history to disk
        let history = app.state::<RunnerHistorySvc>();
        let run_value = serde_json::to_value(&run_result).unwrap_or(Value::Null);
        if let Err(e) = history.save_run(&run_value).await {
            log::error!("Failed to save runner history: {}", e);
        }

        let _ = app.emit(
            "collectionRunComplete",
            serde_json::json!({
                "data": &run_result
            }),
        );
    });

    Ok(())
}

/// Cancel the current collection run
#[tauri::command]
pub async fn cancel_collection_run(
    registry: tauri::State<'_, RunnerRegistry>,
) -> Result<(), AppError> {
    registry.0.store(true, Ordering::SeqCst);
    Ok(())
}

// --- Phase 14.4: Runner history persistence ---

use crate::services::runner_history::RunnerHistory;

/// Get all runner history entries (summaries without full results)
#[tauri::command]
pub async fn get_runner_history(data: Value, app: AppHandle) -> Result<(), AppError> {
    let collection_id = data["collectionId"].as_str();
    let history = app.state::<RunnerHistory>();
    let runs = history
        .list_runs(collection_id)
        .await
        .map_err(AppError::Storage)?;

    app.emit("runnerHistoryList", serde_json::json!({ "data": runs }))
        .map_err(|e| AppError::Other(format!("Failed to emit runnerHistoryList: {}", e)))?;

    Ok(())
}

/// Get a single runner history entry with full detail
#[tauri::command]
pub async fn get_runner_history_detail(data: Value, app: AppHandle) -> Result<(), AppError> {
    let id = data["id"].as_str().unwrap_or("").to_string();
    if id.is_empty() {
        return Err(AppError::Other("No run ID provided".to_string()));
    }

    let history = app.state::<RunnerHistory>();
    match history.get_run(&id).await.map_err(AppError::Storage)? {
        Some(run) => {
            app.emit("runnerHistoryDetail", serde_json::json!({ "data": run }))
                .map_err(|e| {
                    AppError::Other(format!("Failed to emit runnerHistoryDetail: {}", e))
                })?;
        }
        None => {
            return Err(AppError::Other(format!(
                "Runner history entry '{}' not found",
                id
            )));
        }
    }

    Ok(())
}

/// Delete a single runner history entry
#[tauri::command]
pub async fn delete_runner_history_entry(data: Value, app: AppHandle) -> Result<(), AppError> {
    let id = data["id"].as_str().unwrap_or("").to_string();
    if id.is_empty() {
        return Err(AppError::Other("No run ID provided".to_string()));
    }

    let history = app.state::<RunnerHistory>();
    history.delete_run(&id).await.map_err(AppError::Storage)?;

    // Emit updated list
    let runs = history.list_runs(None).await.map_err(AppError::Storage)?;
    app.emit("runnerHistoryList", serde_json::json!({ "data": runs }))
        .map_err(|e| AppError::Other(format!("Failed to emit runnerHistoryList: {}", e)))?;

    Ok(())
}

/// Clear all runner history
#[tauri::command]
pub async fn clear_runner_history(app: AppHandle) -> Result<(), AppError> {
    let history = app.state::<RunnerHistory>();
    history.clear_all().await.map_err(AppError::Storage)?;

    app.emit(
        "runnerHistoryList",
        serde_json::json!({ "data": Value::Array(vec![]) }),
    )
    .map_err(|e| AppError::Other(format!("Failed to emit runnerHistoryList: {}", e)))?;

    Ok(())
}

// --- Phase 14.5: Data-driven testing ---

/// Open a file dialog to select a data file (CSV, JSON, or XLSX) for data-driven testing
#[tauri::command]
pub async fn select_data_file(app: AppHandle) -> Result<(), AppError> {
    use tauri_plugin_dialog::DialogExt;

    let file_path = app
        .dialog()
        .file()
        .add_filter("Data Files", &["csv", "json", "xlsx"])
        .blocking_pick_file();

    if let Some(path_ref) = file_path {
        if let Some(path) = path_ref.as_path() {
            let file_name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let ext = path
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();

            let (rows, columns) = match ext.as_str() {
                "csv" => parse_csv_file(path).await?,
                "json" => parse_json_data_file(path).await?,
                "xlsx" => parse_xlsx_file(path)?,
                _ => return Err(AppError::Other(format!("Unsupported file format: {}", ext))),
            };

            app.emit(
                "dataFileLoaded",
                serde_json::json!({
                    "data": {
                        "rows": rows,
                        "columns": columns,
                        "fileName": file_name
                    }
                }),
            )
            .map_err(|e| AppError::Other(format!("Failed to emit dataFileLoaded: {}", e)))?;
        }
    }

    Ok(())
}

async fn parse_csv_file(
    path: &std::path::Path,
) -> Result<(Vec<HashMap<String, String>>, Vec<String>), AppError> {
    let content = tokio::fs::read_to_string(path)
        .await
        .map_err(|e| AppError::Other(format!("Failed to read CSV file: {}", e)))?;

    let mut reader = csv::Reader::from_reader(content.as_bytes());
    let headers: Vec<String> = reader
        .headers()
        .map_err(|e| AppError::Other(format!("Failed to read CSV headers: {}", e)))?
        .iter()
        .map(|h| h.to_string())
        .collect();

    let mut rows = Vec::new();
    for result in reader.records() {
        let record =
            result.map_err(|e| AppError::Other(format!("Failed to read CSV record: {}", e)))?;
        let mut row = HashMap::new();
        for (i, field) in record.iter().enumerate() {
            if let Some(header) = headers.get(i) {
                row.insert(header.clone(), field.to_string());
            }
        }
        rows.push(row);
    }

    Ok((rows, headers))
}

async fn parse_json_data_file(
    path: &std::path::Path,
) -> Result<(Vec<HashMap<String, String>>, Vec<String>), AppError> {
    let content = tokio::fs::read_to_string(path)
        .await
        .map_err(|e| AppError::Other(format!("Failed to read JSON file: {}", e)))?;

    let parsed: Vec<serde_json::Map<String, Value>> =
        serde_json::from_str(&content).map_err(|e| {
            AppError::Other(format!(
                "Failed to parse JSON data file (expected array of objects): {}",
                e
            ))
        })?;

    let mut columns: Vec<String> = Vec::new();
    let mut columns_seen = std::collections::HashSet::new();
    let mut rows = Vec::new();

    for obj in &parsed {
        let mut row = HashMap::new();
        for (key, value) in obj {
            if columns_seen.insert(key.clone()) {
                columns.push(key.clone());
            }
            let str_value = match value {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                other => other.to_string(),
            };
            row.insert(key.clone(), str_value);
        }
        rows.push(row);
    }
    Ok((rows, columns))
}

fn parse_xlsx_file(
    path: &std::path::Path,
) -> Result<(Vec<HashMap<String, String>>, Vec<String>), AppError> {
    use calamine::{open_workbook, Reader, Xlsx};

    let mut workbook: Xlsx<_> = open_workbook(path)
        .map_err(|e| AppError::Other(format!("Failed to open XLSX file: {}", e)))?;

    let sheet_names = workbook.sheet_names().to_vec();
    let first_sheet = sheet_names
        .first()
        .ok_or_else(|| AppError::Other("XLSX file has no sheets".to_string()))?
        .clone();

    let range = workbook
        .worksheet_range(&first_sheet)
        .map_err(|e| AppError::Other(format!("Failed to read sheet '{}': {}", first_sheet, e)))?;

    let mut row_iter = range.rows();

    // First row is headers
    let headers: Vec<String> = match row_iter.next() {
        Some(header_row) => header_row.iter().map(|cell| cell.to_string()).collect(),
        None => return Ok((vec![], vec![])),
    };

    let mut rows = Vec::new();
    for row in row_iter {
        let mut map = HashMap::new();
        for (i, cell) in row.iter().enumerate() {
            if let Some(header) = headers.get(i) {
                map.insert(header.clone(), cell.to_string());
            }
        }
        rows.push(map);
    }

    Ok((rows, headers))
}

/// Substitute {{column_name}} variables in a request JSON with values from a data row
fn substitute_data_variables(request: &Value, row: &HashMap<String, String>) -> Value {
    let json_str = serde_json::to_string(request).unwrap_or_default();
    let mut result = json_str;
    for (key, value) in row {
        let placeholder = format!("{{{{{}}}}}", key);
        result = result.replace(&placeholder, value);
    }
    serde_json::from_str(&result).unwrap_or_else(|_| request.clone())
}

/// Insert every enabled, named variable of a `variables` array into the map,
/// replacing an existing entry of the same name.
fn insert_enabled_variables(variables: Option<&Value>, vars: &mut HashMap<String, String>) {
    if let Some(list) = variables.and_then(|v| v.as_array()) {
        for v in list {
            let enabled = v.get("enabled").and_then(|b| b.as_bool()).unwrap_or(false);
            let key = v.get("key").and_then(|s| s.as_str()).unwrap_or("");
            let value = v.get("value").and_then(|s| s.as_str()).unwrap_or("");
            if enabled && !key.is_empty() {
                vars.insert(key.to_string(), value.to_string());
            }
        }
    }
}

/// The enabled variables of one environment. Empty when no environment is selected.
fn active_environment_variable_map(
    environments_json: &Value,
    environment_id: Option<&str>,
) -> HashMap<String, String> {
    let mut vars = HashMap::new();
    let id = match environment_id {
        Some(id) if !id.is_empty() => id,
        _ => return vars,
    };
    if let Some(envs) = environments_json
        .get("environments")
        .and_then(|v| v.as_array())
    {
        if let Some(env) = envs
            .iter()
            .find(|env| env.get("id").and_then(|v| v.as_str()) == Some(id))
        {
            insert_enabled_variables(env.get("variables"), &mut vars);
        }
    }
    vars
}

/// Build a map of environment variable names to values.
/// Priority (lowest to highest): global variables, active environment variables.
fn build_env_variable_map(
    environments_json: &Value,
    environment_id: Option<&str>,
) -> HashMap<String, String> {
    let mut vars = HashMap::new();
    insert_enabled_variables(environments_json.get("globalVariables"), &mut vars);
    vars.extend(active_environment_variable_map(
        environments_json,
        environment_id,
    ));
    vars
}

/// Substitute {{variable}} placeholders in a request JSON with environment variable values
fn substitute_env_variables(request: &Value, variables: &HashMap<String, String>) -> Value {
    if variables.is_empty() {
        return request.clone();
    }
    let json_str = serde_json::to_string(request).unwrap_or_default();
    let mut result = json_str;
    for (key, value) in variables {
        let placeholder = format!("{{{{{}}}}}", key);
        // Escape the value for JSON string context (handle quotes, backslashes, newlines)
        let escaped_value = value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
            .replace('\t', "\\t");
        result = result.replace(&placeholder, &escaped_value);
    }
    serde_json::from_str(&result).unwrap_or_else(|_| request.clone())
}

/// Collection and folder variables in scope for one request: the collection's
/// first, then each folder on the request's path from the top down, so a folder
/// overrides its parents.
fn scoped_variables_for_request(collection: &Value, request_id: &str) -> HashMap<String, String> {
    let mut vars = HashMap::new();
    insert_enabled_variables(collection.get("variables"), &mut vars);
    for folder in ancestor_folders(collection, request_id) {
        insert_enabled_variables(folder.get("variables"), &mut vars);
    }
    vars
}

/// Every variable one request can use. Priority, lowest to highest: globals,
/// collection, folders (top down), active environment.
fn request_variable_map(
    global_variables: &HashMap<String, String>,
    collection: &Value,
    request_id: &str,
    active_env_variables: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut vars = global_variables.clone();
    vars.extend(scoped_variables_for_request(collection, request_id));
    vars.extend(
        active_env_variables
            .iter()
            .map(|(k, v)| (k.clone(), v.clone())),
    );
    vars
}

/// The folders between the collection and a request, outermost first.
fn ancestor_folders(collection: &Value, request_id: &str) -> Vec<Value> {
    let mut path = Vec::new();
    if let Some(items) = collection.get("items").and_then(|v| v.as_array()) {
        if !find_path_to_request(items, request_id, &mut path) {
            path.clear();
        }
    }
    path
}

fn no_auth() -> Value {
    serde_json::json!({ "type": "none" })
}

/// The auth a request is sent with. Mirrors `resolveAuthForRequest` in
/// `@nouto/core`: `own` (or unset) keeps the request's auth, `none` sends no
/// auth, and `inherit` takes the auth of the nearest folder that defines its
/// own, then the collection's. A folder set to `none` stops the search.
fn resolve_inherited_auth(collection: &Value, folders: &[Value], request: &Value) -> Value {
    let mode = request.get("authInheritance").and_then(|v| v.as_str());
    match mode {
        Some("none") => return no_auth(),
        Some("inherit") => {}
        _ => return request.get("auth").cloned().unwrap_or_else(no_auth),
    }

    let own_auth = |item: &Value| item.get("auth").filter(|a| a.is_object()).cloned();
    for folder in folders.iter().rev() {
        match folder.get("authInheritance").and_then(|v| v.as_str()) {
            Some("none") => return no_auth(),
            Some("inherit") => continue,
            _ => {
                if let Some(auth) = own_auth(folder) {
                    return auth;
                }
            }
        }
    }
    own_auth(collection).unwrap_or_else(no_auth)
}

/// The header rows a request is sent with: the collection's, then each folder's
/// from the top down, then the request's own. A later row replaces an earlier
/// one with the same name, compared without case. Disabled rows are ignored.
fn resolve_inherited_headers(collection: &Value, folders: &[Value], request: &Value) -> Vec<Value> {
    let mut merged: Vec<(String, Value)> = Vec::new();
    let levels = std::iter::once(collection)
        .chain(folders.iter())
        .chain(std::iter::once(request));
    for level in levels {
        let rows = match level.get("headers").and_then(|v| v.as_array()) {
            Some(rows) => rows,
            None => continue,
        };
        for row in rows {
            let enabled = row
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let name = row
                .get("key")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_lowercase();
            if !enabled || name.is_empty() {
                continue;
            }
            match merged.iter_mut().find(|(existing, _)| *existing == name) {
                Some(entry) => entry.1 = row.clone(),
                None => merged.push((name, row.clone())),
            }
        }
    }
    merged.into_iter().map(|(_, row)| row).collect()
}

/// A copy of the request with its effective auth and headers filled in.
fn apply_inheritance(collection: &Value, request: &Value) -> Value {
    let request_id = request.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let folders = ancestor_folders(collection, request_id);
    let mut effective = request.clone();
    if let Some(obj) = effective.as_object_mut() {
        obj.insert(
            "auth".to_string(),
            resolve_inherited_auth(collection, &folders, request),
        );
        obj.insert(
            "headers".to_string(),
            Value::Array(resolve_inherited_headers(collection, &folders, request)),
        );
    }
    effective
}

/// Recursively find a folder's items by folder ID
fn find_folder_items(items: Option<&Vec<Value>>, folder_id: &str) -> Option<Vec<Value>> {
    let items = items?;
    for item in items {
        let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let item_id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");

        if item_type == "folder" && item_id == folder_id {
            return item.get("children").and_then(|v| v.as_array()).cloned();
        }

        // Recurse into nested folders
        if item_type == "folder" {
            if let Some(found) =
                find_folder_items(item.get("children").and_then(|v| v.as_array()), folder_id)
            {
                return Some(found);
            }
        }
    }
    None
}

/// Returns a reason string when a saved request uses a protocol the runner cannot execute
/// (gRPC, WebSocket, SSE, GraphQL subscriptions), or None for plain HTTP requests.
fn runner_skip_reason(request: &Value) -> Option<String> {
    let mode = request.get("connectionMode").and_then(|v| v.as_str())?;
    let label = match mode {
        "http" => return None,
        "grpc" => "gRPC",
        "websocket" => "WebSocket",
        "sse" => "SSE",
        "graphql-ws" => "GraphQL subscription",
        other => other,
    };
    Some(format!(
        "Skipped: {} requests are not supported by the collection runner",
        label
    ))
}

/// Recursively collect all request items from a list of collection items
fn collect_requests(items: &[Value]) -> Vec<&Value> {
    let mut requests = Vec::new();
    for item in items {
        let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if item_type == "request" {
            requests.push(item);
        } else if item_type == "folder" {
            if let Some(children) = item.get("children").and_then(|v| v.as_array()) {
                requests.extend(collect_requests(children));
            }
        }
    }
    requests
}

/// Resolve the script chain for a request: collection → folder(s) → request.
/// Returns (pre_request_scripts, post_response_scripts) as Vec<(source_name, script_code)>.
fn resolve_script_chain(
    collection: &Value,
    request_id: &str,
) -> (Vec<(String, String)>, Vec<(String, String)>) {
    let mut pre_scripts = Vec::new();
    let mut post_scripts = Vec::new();

    // Collection-level scripts
    let collection_name = collection
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Collection")
        .to_string();
    if let Some(scripts) = collection.get("scripts") {
        if let Some(pre) = scripts.get("preRequest").and_then(|v| v.as_str()) {
            if !pre.trim().is_empty() {
                pre_scripts.push((collection_name.clone(), pre.to_string()));
            }
        }
        if let Some(post) = scripts.get("postResponse").and_then(|v| v.as_str()) {
            if !post.trim().is_empty() {
                post_scripts.push((collection_name.clone(), post.to_string()));
            }
        }
    }

    // Walk the tree to find the path from root to the request, collecting folder scripts
    if let Some(items) = collection.get("items").and_then(|v| v.as_array()) {
        let mut path = Vec::new();
        if find_path_to_request(items, request_id, &mut path) {
            // path contains the ancestor folders (not the request itself)
            for folder in &path {
                let folder_name = folder
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Folder")
                    .to_string();
                if let Some(scripts) = folder.get("scripts") {
                    if let Some(pre) = scripts.get("preRequest").and_then(|v| v.as_str()) {
                        if !pre.trim().is_empty() {
                            pre_scripts.push((folder_name.clone(), pre.to_string()));
                        }
                    }
                    if let Some(post) = scripts.get("postResponse").and_then(|v| v.as_str()) {
                        if !post.trim().is_empty() {
                            post_scripts.push((folder_name.clone(), post.to_string()));
                        }
                    }
                }
            }
        }
    }

    // Request-level scripts
    // (These are added by the caller since the request JSON is already available)

    (pre_scripts, post_scripts)
}

/// Recursively find the path of ancestor folders to a request by ID.
/// Returns true if found, populating `path` with folder Values.
fn find_path_to_request(items: &[Value], request_id: &str, path: &mut Vec<Value>) -> bool {
    for item in items {
        let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let item_id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");

        if item_type == "request" && item_id == request_id {
            return true;
        }

        if item_type == "folder" {
            if let Some(children) = item.get("children").and_then(|v| v.as_array()) {
                path.push(item.clone());
                if find_path_to_request(children, request_id, path) {
                    return true;
                }
                path.pop();
            }
        }
    }
    false
}

/// Execute a single HTTP request from raw JSON (SavedRequest format from collections)
async fn execute_request_from_json(
    http_client: &HttpClient,
    request: &Value,
) -> Result<crate::models::types::ResponseData, AppError> {
    let mut headers_map: HashMap<String, String> = HashMap::new();
    let mut params_map: HashMap<String, String> = HashMap::new();

    // Parse headers
    if let Some(headers) = request.get("headers").and_then(|v| v.as_array()) {
        for h in headers {
            let enabled = h.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            let key = h.get("key").and_then(|v| v.as_str()).unwrap_or("");
            let value = h.get("value").and_then(|v| v.as_str()).unwrap_or("");
            if enabled && !key.is_empty() {
                headers_map.insert(key.to_string(), value.to_string());
            }
        }
    }

    // Parse params
    if let Some(params) = request.get("params").and_then(|v| v.as_array()) {
        for p in params {
            let enabled = p.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            let key = p.get("key").and_then(|v| v.as_str()).unwrap_or("");
            let value = p.get("value").and_then(|v| v.as_str()).unwrap_or("");
            if enabled && !key.is_empty() {
                params_map.insert(key.to_string(), value.to_string());
            }
        }
    }

    // Parse auth
    let auth: AuthState = request
        .get("auth")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();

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
    let (body_content, body_type) = if let Some(body) = request.get("body") {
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
            "xml" => {
                if let Some(c) = &content {
                    set_default_header(
                        &mut headers_map,
                        "Content-Type",
                        "application/xml".to_string(),
                    );
                    (Some(c.clone()), "xml".to_string())
                } else {
                    (None, "none".to_string())
                }
            }
            "x-www-form-urlencoded" => {
                if let Some(c) = &content {
                    set_default_header(
                        &mut headers_map,
                        "Content-Type",
                        "application/x-www-form-urlencoded".to_string(),
                    );
                    (Some(c.clone()), "x-www-form-urlencoded".to_string())
                } else {
                    (None, "none".to_string())
                }
            }
            "graphql" => {
                if let Some(query) = &content {
                    let mut payload = serde_json::json!({ "query": query });
                    if let Some(vars) = body.get("graphqlVariables").and_then(|v| v.as_str()) {
                        if let Ok(vars_json) = serde_json::from_str::<Value>(vars) {
                            payload["variables"] = vars_json;
                        }
                    }
                    if let Some(op) = body.get("graphqlOperationName").and_then(|v| v.as_str()) {
                        if !op.is_empty() {
                            payload["operationName"] = Value::String(op.to_string());
                        }
                    }
                    set_default_header(
                        &mut headers_map,
                        "Content-Type",
                        "application/json".to_string(),
                    );
                    (Some(payload.to_string()), "json".to_string())
                } else {
                    (None, "none".to_string())
                }
            }
            _ => (None, "none".to_string()),
        }
    } else {
        (None, "none".to_string())
    };

    // Convert to Vec<KeyValue>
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

    // Parse SSL and proxy from JSON
    let ssl = request
        .get("ssl")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let proxy = request
        .get("proxy")
        .and_then(|v| serde_json::from_value(v.clone()).ok());

    let timeout = request
        .get("timeout")
        .and_then(|v| v.as_u64())
        .unwrap_or(30000);
    let follow_redirects = request
        .get("followRedirects")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let max_redirects = request
        .get("maxRedirects")
        .and_then(|v| v.as_u64())
        .unwrap_or(10) as u32;

    let method_str = request
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("GET");
    let mut url = request
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Auto-prepend http:// if no protocol specified (matches Postman/Insomnia behavior;
    // servers requiring HTTPS will redirect via 301/302)
    if !url.is_empty() && !url.contains("://") {
        url = format!("http://{}", url);
    }

    let config = HttpRequestConfig {
        method: HttpMethod(method_str.to_string()),
        url,
        headers: headers_vec,
        params: params_vec,
        body: body_content,
        body_bytes: None,
        body_type,
        timeout_ms: timeout,
        follow_redirects,
        max_redirects,
        auth_username,
        auth_password,
        bearer_token,
        ssl,
        proxy,
    };

    http_client
        .execute(config, None::<fn(usize, Option<u64>)>)
        .await
        .map_err(AppError::Other)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::NamedTempFile;

    #[test]
    fn substitute_data_variables_replaces_column_placeholders() {
        let request = serde_json::json!({ "url": "{{host}}/api" });
        let mut row = HashMap::new();
        row.insert("host".to_string(), "example.com".to_string());
        let result = substitute_data_variables(&request, &row);
        assert_eq!(result["url"], "example.com/api");
    }

    #[test]
    fn build_env_variable_map_environment_overrides_global_and_excludes_disabled() {
        let environments = serde_json::json!({
            "globalVariables": [
                { "key": "foo", "value": "global", "enabled": true },
                { "key": "disabled", "value": "x", "enabled": false },
            ],
            "environments": [
                {
                    "id": "env-1",
                    "variables": [{ "key": "foo", "value": "env-specific", "enabled": true }],
                },
            ],
        });
        let vars = build_env_variable_map(&environments, Some("env-1"));
        assert_eq!(vars.get("foo").map(String::as_str), Some("env-specific"));
        assert!(!vars.contains_key("disabled"));
    }

    #[test]
    fn build_env_variable_map_without_environment_id_uses_only_globals() {
        let environments = serde_json::json!({
            "globalVariables": [{ "key": "foo", "value": "global", "enabled": true }],
            "environments": [],
        });
        let vars = build_env_variable_map(&environments, None);
        assert_eq!(vars.get("foo").map(String::as_str), Some("global"));
    }

    #[test]
    fn substitute_env_variables_escapes_special_chars() {
        let request = serde_json::json!({ "body": "{{val}}" });
        let mut vars = HashMap::new();
        vars.insert("val".to_string(), "line1\nwith \"quotes\"".to_string());
        let result = substitute_env_variables(&request, &vars);
        assert_eq!(result["body"], "line1\nwith \"quotes\"");
    }

    #[test]
    fn substitute_env_variables_noop_when_empty() {
        let request = serde_json::json!({ "url": "{{host}}" });
        let vars = HashMap::new();
        let result = substitute_env_variables(&request, &vars);
        assert_eq!(result, request);
    }

    fn inheritance_collection() -> Value {
        serde_json::json!({
            "name": "API",
            "auth": { "type": "basic", "username": "u", "password": "p" },
            "headers": [
                { "key": "Accept", "value": "text/plain", "enabled": true },
                { "key": "X-Tenant", "value": "acme", "enabled": true },
            ],
            "variables": [
                { "key": "shared", "value": "collection-val", "enabled": true },
                { "key": "base", "value": "https://api.example.com", "enabled": true },
            ],
            "items": [
                {
                    "type": "folder",
                    "id": "outer",
                    "name": "Outer",
                    "auth": { "type": "bearer", "token": "{{token}}" },
                    "headers": [{ "key": "X-Folder", "value": "outer", "enabled": true }],
                    "variables": [{ "key": "shared", "value": "outer-val", "enabled": true }],
                    "children": [
                        {
                            "type": "folder",
                            "id": "inner",
                            "name": "Inner",
                            "authInheritance": "inherit",
                            "variables": [
                                { "key": "shared", "value": "inner-val", "enabled": true },
                                { "key": "off", "value": "x", "enabled": false },
                            ],
                            "children": [
                                {
                                    "type": "request",
                                    "id": "req-1",
                                    "name": "Req",
                                    "authInheritance": "inherit",
                                    "auth": { "type": "bearer", "token": "stale" },
                                    "headers": [
                                        { "key": "accept", "value": "application/json", "enabled": true },
                                        { "key": "X-Tenant", "value": "ignored", "enabled": false },
                                    ],
                                }
                            ]
                        }
                    ]
                },
                { "type": "request", "id": "req-root", "name": "Root", "authInheritance": "inherit" },
            ]
        })
    }

    fn request_in(collection: &Value, id: &str) -> Value {
        let items = collection.get("items").and_then(|v| v.as_array()).unwrap();
        collect_requests(items)
            .into_iter()
            .find(|r| r["id"] == id)
            .unwrap()
            .clone()
    }

    #[test]
    fn scoped_variables_let_inner_folders_override_outer_ones() {
        let collection = inheritance_collection();
        let vars = scoped_variables_for_request(&collection, "req-1");
        assert_eq!(vars.get("shared").map(String::as_str), Some("inner-val"));
        assert_eq!(
            vars.get("base").map(String::as_str),
            Some("https://api.example.com")
        );
        assert!(!vars.contains_key("off"));

        let root = scoped_variables_for_request(&collection, "req-root");
        assert_eq!(
            root.get("shared").map(String::as_str),
            Some("collection-val")
        );
    }

    #[test]
    fn request_variable_map_orders_global_scoped_environment() {
        let collection = inheritance_collection();
        let mut globals = HashMap::new();
        globals.insert("shared".to_string(), "global-val".to_string());
        globals.insert("only_global".to_string(), "g".to_string());
        let mut env = HashMap::new();
        env.insert("base".to_string(), "https://env.example.com".to_string());

        let vars = request_variable_map(&globals, &collection, "req-1", &env);
        // A folder variable overrides a global of the same name
        assert_eq!(vars.get("shared").map(String::as_str), Some("inner-val"));
        // The active environment overrides the collection
        assert_eq!(
            vars.get("base").map(String::as_str),
            Some("https://env.example.com")
        );
        assert_eq!(vars.get("only_global").map(String::as_str), Some("g"));
    }

    #[test]
    fn inherited_auth_comes_from_the_nearest_folder_with_its_own_auth() {
        let collection = inheritance_collection();
        let request = request_in(&collection, "req-1");
        let folders = ancestor_folders(&collection, "req-1");
        let auth = resolve_inherited_auth(&collection, &folders, &request);
        assert_eq!(auth["type"], "bearer");
        assert_eq!(auth["token"], "{{token}}");
    }

    #[test]
    fn inherited_auth_falls_back_to_the_collection_then_to_none() {
        let mut collection = inheritance_collection();
        let request = request_in(&collection, "req-root");
        let auth = resolve_inherited_auth(&collection, &[], &request);
        assert_eq!(auth["type"], "basic");

        collection.as_object_mut().unwrap().remove("auth");
        let auth = resolve_inherited_auth(&collection, &[], &request);
        assert_eq!(auth["type"], "none");
    }

    #[test]
    fn inherited_auth_stops_at_a_folder_set_to_none() {
        let mut collection = inheritance_collection();
        collection["items"][0]["children"][0]["authInheritance"] = serde_json::json!("none");
        let request = request_in(&collection, "req-1");
        let folders = ancestor_folders(&collection, "req-1");
        let auth = resolve_inherited_auth(&collection, &folders, &request);
        assert_eq!(auth["type"], "none");
    }

    #[test]
    fn own_and_none_modes_do_not_inherit() {
        let collection = inheritance_collection();
        let folders = ancestor_folders(&collection, "req-1");
        let mut request = request_in(&collection, "req-1");

        request["authInheritance"] = serde_json::json!("own");
        assert_eq!(
            resolve_inherited_auth(&collection, &folders, &request)["token"],
            "stale"
        );

        request.as_object_mut().unwrap().remove("authInheritance");
        assert_eq!(
            resolve_inherited_auth(&collection, &folders, &request)["token"],
            "stale"
        );

        request["authInheritance"] = serde_json::json!("none");
        assert_eq!(
            resolve_inherited_auth(&collection, &folders, &request)["type"],
            "none"
        );
    }

    #[test]
    fn inherited_headers_merge_top_down_and_the_request_wins() {
        let collection = inheritance_collection();
        let request = request_in(&collection, "req-1");
        let folders = ancestor_folders(&collection, "req-1");
        let headers = resolve_inherited_headers(&collection, &folders, &request);
        let pairs: Vec<(&str, &str)> = headers
            .iter()
            .map(|h| (h["key"].as_str().unwrap(), h["value"].as_str().unwrap()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("accept", "application/json"),
                // The disabled request row does not hide the collection header
                ("X-Tenant", "acme"),
                ("X-Folder", "outer"),
            ]
        );
    }

    #[test]
    fn apply_inheritance_then_substitution_resolves_inherited_variables() {
        let collection = inheritance_collection();
        let request = request_in(&collection, "req-1");
        let mut vars = HashMap::new();
        vars.insert("token".to_string(), "abc123".to_string());
        let effective = substitute_env_variables(&apply_inheritance(&collection, &request), &vars);
        assert_eq!(effective["auth"]["token"], "abc123");
        assert_eq!(effective["headers"].as_array().unwrap().len(), 3);
        assert_eq!(effective["id"], "req-1");
    }

    fn nested_collection() -> Value {
        serde_json::json!({
            "name": "Collection",
            "items": [
                {
                    "type": "folder",
                    "id": "folderA",
                    "name": "Folder A",
                    "children": [
                        {
                            "type": "folder",
                            "id": "folderB",
                            "name": "Folder B",
                            "children": [
                                { "type": "request", "id": "req-1", "name": "Req" }
                            ]
                        }
                    ]
                }
            ]
        })
    }

    #[test]
    fn find_path_to_request_returns_ancestor_folders_in_order() {
        let collection = nested_collection();
        let items = collection.get("items").and_then(|v| v.as_array()).unwrap();
        let mut path = Vec::new();
        let found = find_path_to_request(items, "req-1", &mut path);
        assert!(found);
        assert_eq!(path.len(), 2);
        assert_eq!(path[0]["id"], "folderA");
        assert_eq!(path[1]["id"], "folderB");
    }

    #[test]
    fn find_path_to_request_returns_false_when_not_found() {
        let collection = nested_collection();
        let items = collection.get("items").and_then(|v| v.as_array()).unwrap();
        let mut path = Vec::new();
        assert!(!find_path_to_request(items, "missing", &mut path));
        assert!(path.is_empty());
    }

    #[test]
    fn runner_skip_reason_only_for_non_http_modes() {
        assert!(runner_skip_reason(&serde_json::json!({ "url": "x" })).is_none());
        assert!(runner_skip_reason(&serde_json::json!({ "connectionMode": "http" })).is_none());
        let grpc = runner_skip_reason(&serde_json::json!({ "connectionMode": "grpc" })).unwrap();
        assert!(grpc.contains("gRPC"));
        let ws = runner_skip_reason(&serde_json::json!({ "connectionMode": "websocket" })).unwrap();
        assert!(ws.contains("WebSocket"));
    }

    #[test]
    fn collect_requests_flattens_nested_folders() {
        let collection = nested_collection();
        let items = collection.get("items").and_then(|v| v.as_array()).unwrap();
        let requests = collect_requests(items);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["id"], "req-1");
    }

    #[tokio::test]
    async fn parse_csv_file_roundtrip() {
        let mut file = NamedTempFile::new().unwrap();
        use std::io::Write;
        writeln!(file, "name,value").unwrap();
        writeln!(file, "foo,1").unwrap();
        writeln!(file, "bar,2").unwrap();

        let (rows, headers) = parse_csv_file(file.path()).await.unwrap();
        assert_eq!(headers, vec!["name".to_string(), "value".to_string()]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("name").map(String::as_str), Some("foo"));
        assert_eq!(rows[1].get("value").map(String::as_str), Some("2"));
    }
}
