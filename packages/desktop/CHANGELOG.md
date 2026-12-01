# Changelog

All notable changes to the Nouto desktop app will be documented in this file.

## [Unreleased]

### Added

- Each field in the Benchmark and Rate limit test forms has an info button that explains what the field does. The rate limit test also has an **Extra headers** field for APIs that use other header names, such as `X-Rate-Limit-Remaining`.
- The Benchmark panel has a **Rate limit test** mode. Enter the limit and the window, and the test sends more requests than the limit allows and reports a verdict: how many requests were accepted, when the first `429` arrived, whether `Retry-After` and `X-RateLimit-Remaining` are right, and, with **Check recovery**, whether the limit resets after the window. It also checks `X-RateLimit-Limit` and `X-RateLimit-Reset`, counts a 401 or 409 as let through by the limiter so `/login` and `/register` can be tested, and warns when a clock-aligned window restarts during the test. The results state the settings that were tested, mark each request against what the test expected of it, and suggest common causes when no request is limited. Click a row to see that response's headers and body.
- Benchmarks show one column per response header listed in **Capture headers**, such as `X-RateLimit-Remaining`, and an **Elapsed** column with the time each request was sent. Both are included in the CSV export.
- Benchmark results show how many responses returned each status code and their mean response time. **Expected status** sets which statuses count as success, so a run that expects `429` responses can pass.
- **OpenAPI lint rules expanded** to 65 rules across eleven groups: path key and parameter hygiene (trailing slashes, query strings in keys, duplicate or ambiguous routes, duplicate parameters), tag and info metadata (undeclared tags, duplicate tags, missing contact), server hygiene (trailing slash, missing servers, undefined server variables, empty enums), schema checks (duplicate or mistyped enum values, required properties that are not defined, `nullable` in 3.1+, mixed range constraints), component integrity (`$ref` siblings, unused components of every kind, undefined security schemes and scopes, `value` + `externalValue`, invalid component keys, nested callbacks, webhook servers/callbacks), an OWASP API Security group (integer/string/array bounds, 401/429/500 responses, `Retry-After`, JWT best practices, insecure schemes, credentials in query, numeric ids, unprotected unsafe operations), OpenAPI 3.2 structures (`in: querystring`, tag parents, `discriminator.defaultMapping`, sequential encodings), and unsafe Markdown detection. Most new rules ship one-click quick fixes.
- **Example validation**: `example` / `examples` values on schemas, media types, and parameters are validated against their schema and reported as the `example-invalid-schema` / `example-invalid-media` lint rules (validated by the Rust `jsonschema` engine, honouring OpenAPI 3.0 `nullable`)
- **OpenAPI 3.2 IntelliSense**: `in: querystring` parameter location and `discriminator.defaultMapping` completions and hover documentation
- **Auto-updater** with in-app update banner (check, download, install)
- **Deep linking** with `nouto://` protocol registration and OAuth callback support
- **Onboarding flow** with redesigned welcome screen, sample collection (httpbin.org), and contextual hints
- **Collection-scoped variables in benchmarks**, resolving variables from the collection and folder hierarchy
- **Reset onboarding** option in the Settings panel
- **JSON Explorer sort keys toggle**: toolbar button to reorder object keys alphabetically in the tree view without modifying the document
- **JSON Explorer subtree navigation**: right-click any object or array and open it in the explorer; a "Back to previous document" button navigates the stack
- **JSON Explorer embedded JSON detection**: string values containing a JSON object or array show an inline badge, with a context-menu action to open the parsed value
- **JSON Explorer JSONL / NDJSON support**: NDJSON response bodies parse as arrays with line-numbered error reporting for malformed lines
- **JSON Explorer compare from file**: a "Choose file..." button in the compare dialog picks a JSON file from disk via the native Tauri dialog
- **JSON Explorer schema validation**: paste a JSON Schema to validate the document; failing nodes are marked in the tree and the error panel lists path and message per violation

### Fixed

- A request set to **Inherit** is sent with the auth of its folder or collection, and a request set to **No Auth** is sent without auth. Before, both were sent with whatever auth was still stored on the request. This applies to Send, gRPC calls, GraphQL schema fetches, benchmarks, rate limit tests, and the collection runner
- The collection runner and benchmarks send the headers set on the collection and on the request's folders. In the runner, a collection or folder variable overrides a global variable of the same name, and each request uses the variables of its own folders
- A rate limit test with **Check recovery** shows one notification when it finishes, instead of one after the burst and another after the recovery request
- Benchmark **Req/s** for a concurrent run is computed from the run's wall-clock time. Before, it used the sum of all response times and reported a lower rate
- **Delay between (ms)** stays visible when **Concurrency** is above 1, where it applies between batches. Before, the field was hidden but its last value still applied
- The benchmark CSV export fills the `StatusText` column
- A `Content-Type` or `Authorization` header is now sent once. Before, a `Content-Type` you set was sent next to the body type's default, and a hand-typed `Authorization` was sent next to the one from Basic, Bearer, Digest, NTLM or AWS auth (also in `nt.sendRequest`). The header you set wins for `Content-Type`; the configured auth wins for `Authorization`
- gRPC auth now reliably replaces an `authorization` or API key metadata entry written in a different letter case. Before, which of the two was sent could change from call to call
- The collection runner merges cookie jar cookies into a `Cookie` header written in any letter case instead of dropping the cookies you set
- Request header names and values are trimmed when the field loses focus and when the request is sent, so a header name or value with stray spaces no longer breaks the request ([#3](https://github.com/frostybee/nouto/issues/3))
- Response JSON key order is now preserved from the wire (enabled `serde_json` `preserve_order`); previously the Rust backend silently alphabetized all object keys
- Benchmark now correctly substitutes collection-scoped and folder-scoped variables
- A request that can't connect shows the categorized error view, for example **Connection refused** with a suggestion, and its error text names the cause instead of stopping at "error sending request for url". OAuth token requests and OpenAPI preview requests report the cause the same way
- The GraphQL query editor no longer overlaps the Variables section when the request pane is short; the tab content scrolls instead
- cURL snippets keep each option on the same line as its value, for example `-X POST` and `-H 'Accept: application/json'`
- Tooltips no longer stay open after hovering and clicking a button in quick succession
- A response with several `Set-Cookie` headers keeps every cookie in the Cookies tab and the cookie jar; before, only the last one survived
- Cancelling a benchmark shows the statistics and distribution for the iterations that finished, next to the **Cancelled** badge
- cURL snippets send the body with `--data-raw` and text form fields with `--form-string`, so a value that starts with `@` is sent as text, and a new **cURL (cmd.exe)** target produces a command for the Windows Command Prompt
- The gRPC Timeline places **Received trailers** and **Connection complete** at the time the call ended, shows the response metadata row for streams, and the schema badge says "1 proto file"
- gRPC server reflection works against servers built with grpc-js, whose descriptors list no file dependencies and use relative type names, and against protos that import well-known types such as `google.protobuf.Any`. Before, loading the schema failed with "name 'google.protobuf.Any' is not defined"
- gRPC calls report the trailers the server actually sent, for unary and streaming methods alike; before, a successful call showed only `grpc-status` and `grpc-message`. Binary (`-bin`) metadata values are shown base64-encoded
- A gRPC stream that fails or is cancelled ends with its real status, for example `CANCELLED 1` or `RESOURCE_EXHAUSTED 8`, instead of `OK 0`, and **Cancel** now stops an open stream
- A gRPC stream started while the schema is still loading gets **Send** and **Commit**, because the backend reports the method type as the call opens. Unary calls show as in flight while they run
- On an open gRPC client or bidirectional stream, the send shortcut (`Ctrl+Enter` by default) sends the next message, and a shortcut pressed in the URL bar no longer fires twice
- gRPC responses include fields at their default value, as the VS Code extension does, instead of leaving them out
- A gRPC response that cannot be rendered as JSON, for example a `google.protobuf.Any` of a type that is not in the schema, is shown in protobuf text format with the reason, instead of `{}`. Streaming requests resolve `Any` payload types through reflection like unary requests
- The show/hide button in password fields (OAuth 2.0 Client Secret, Basic, Digest, NTLM, and the AWS secret key) is centered in the field and visible on dark themes
- **Send** no longer appears while a gRPC server streaming call is open; the URL bar shows only **Cancel**, because the server doesn't accept messages on that call
- While a gRPC client or bidirectional stream is open with no server message yet, the Response tab says the stream is open instead of "Connecting..."
- The gRPC **Invoke** button waits for the schema to finish loading, so client and bidirectional streams always get their **Send** and **Commit** buttons
- Various UI improvements and bug fixes

## [0.0.1] - 2026-03-23

Initial development release.

### Features

- **Tauri 2.0** native desktop app with Rust backend and Svelte 5 frontend
- **HTTP requests** with support for all methods (GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS, and custom methods)
- **HTTP client powered by reqwest** with gzip, brotli, deflate, and zstd decompression
- **Collections** with unlimited folder nesting, drag-and-drop reordering, and batch operations
- **Environment variables** with `{{variable}}` substitution in URL, params, headers, body, and auth fields
- **Dynamic variables**: `{{$uuid.v4}}`, `{{$timestamp.unix}}`, `{{$random.int}}`, and more
- **Request history** with sidebar tab, stats dashboard, and export/import
- **GraphQL** support with schema introspection, queries, mutations, and subscriptions
- **WebSocket** support with session recording and replay
- **Server-Sent Events (SSE)** support
- **gRPC** support with unary calls, streaming, proto file loading, and server reflection
- **Collection runner** with pre/post-request scripts, flow control, and iteration support
- **Assertions engine** for automated response validation
- **Mock server** for local API simulation
- **Benchmarking** with configurable iterations, concurrency, and latency histograms
- **Code generation** for multiple languages (cURL, JavaScript, Python, Go, and more)
- **Collection import** from Postman, Insomnia, Thunder Client, HAR, and OpenAPI/Swagger
- **cURL import/export** (paste cURL in URL bar or export from context menu)
- **Auth**: Basic, Bearer, OAuth 2.0, AWS Signature V4, Digest
- **Pre/post-request scripts** with the `nt.*` scripting API
- **Cookie jar management** with per-jar isolation and redirect cookie capture
- **Path parameters** with `{param}` and `:param` URI template syntax
- **Response viewer** with JSON tree view, diff view, JSON path filtering, syntax highlighting, and minimap
- **PDF and image preview** in the response panel
- **Pinned tabs** and **pinned sidebar items** for quick access
- **Command palette** with fuzzy search and frecency scoring
- **Keyboard shortcuts** with customizable bindings
- **Custom themes** with a set of pre-built themes and VS Code theme migration
- **Secure secrets storage** via OS keychain
- **Workspace support** for creating and opening project directories
- **Single-instance enforcement** to prevent multiple windows
- **Undo/redo system** for request editing and collection operations
- **Runner result export** in JUnit XML and HTML formats
