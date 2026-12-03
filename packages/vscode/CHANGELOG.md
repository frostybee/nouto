# Changelog

All notable changes to the Nouto VS Code extension will be documented in this file.

## [Unreleased]

## [1.7.1] - 2026-12-03

### Changed

- A URL without a scheme gets one chosen from its host and port, the same way in **Send**, the collection runner, benchmarks, rate limit tests, and GraphQL **Fetch Schema**: `http://` for a local host (`localhost`, an IP address, a single-word name such as `myserver`, or a name ending in `.local`, `.localhost`, `.test`, `.internal`, `.lan`, or `.home.arpa`) and `https://` for any other host. Port 80 always means `http://` and port 443 always means `https://`. A host held in a variable is judged by the variable's value. Before, **Send** used `http://` for every host, so `api.github.com` was sent over HTTP and followed a redirect. To use a different scheme, type it in the URL.
- **Auto-correct URLs** applies its fix when you leave the URL field, not while you type, and the URL bar's scheme suggestion follows the rule above.

### Fixed

- **Cancel** works on benchmarks with thousands of iterations. Before, the panel fell behind on large runs and the click was not handled. While a run is in progress the iteration table shows the latest 200 requests; the results list all of them.
- A benchmark or rate limit test on a URL without a scheme, such as `localhost/api` or a bare IP address, no longer fails with a certificate error. It was sent over HTTPS where **Send** used HTTP.
- WebSocket, GraphQL subscription, and SSE requests connect when the URL has no scheme. WebSocket and subscription URLs get `ws://` or `wss://` by the same host and port rule, and a URL that starts with `http://` or `https://` connects over `ws://` or `wss://`. Before, `localhost:9000` failed to connect, and the URL bar suggested `https://` for a WebSocket URL.
- GraphQL **Fetch Schema** resolves variables in the URL.

## [1.7.0] - 2026-12-01

### Added

- The Benchmark panel has a **Rate limit test** mode. Enter the limit and the window, and the test sends more requests than the limit allows and reports a verdict: how many requests were accepted, when the first `429` arrived, whether `Retry-After` and `X-RateLimit-Remaining` are right, and, with **Check recovery**, whether the limit resets after the window. It also checks `X-RateLimit-Limit` and `X-RateLimit-Reset`, counts a 401 or 409 as let through by the limiter so `/login` and `/register` can be tested, and warns when a clock-aligned window restarts during the test. The results state the settings that were tested, mark each request against what the test expected of it, and suggest a cause for common failures, such as a limit that was already used up when the test started. Click a row to see that response's headers and body. Each field has an info button, and an **Extra headers** field covers APIs that use other header names, such as `X-Rate-Limit-Remaining`.
- Benchmarks show one column per response header listed in **Capture headers**, such as `X-RateLimit-Remaining`, and an **Elapsed** column with the time each request was sent. Both are included in the CSV export.
- Benchmark results show how many responses returned each status code and their mean response time. **Expected status** sets which statuses count as success, so a run that expects `429` responses can pass.

### Fixed

- A request set to **Inherit** is sent with the auth of its folder or collection in benchmarks, the collection runner, gRPC calls, and GraphQL schema fetches. Before, these used the auth stored on the request itself. Variables in inherited auth are also resolved on Send: a folder or collection token such as `{{authToken}}` was sent as written. Benchmarks now send API Key auth too.
- The collection runner sends the headers set on the collection and on the request's folders, and resolves folder variables for each request. A request set to **Own Only** no longer runs the collection and folder scripts.
- The Benchmark tab title and header match the request tab the benchmark was opened from, instead of the name the request had when it was first saved. A benchmark also sends the request as last saved, not as it was when the panel opened.
- **Delay between (ms)** applies between batches when **Concurrency** is above 1. Before, the field was hidden and the delay was ignored.

## [1.6.10] - 2026-11-26

### Fixed

- A `Content-Type` header you set is no longer replaced by the body type's default when its name is written in a different letter case, such as `content-type`. This also applies to the collection runner and benchmarks.
- The collection runner merges cookie jar cookies into a `Cookie` header written in any letter case, such as `cookie`, instead of dropping the cookies you set.

## [1.6.9] - 2026-11-19

### Fixed

- Sending a multipart form with a **File** field no longer fails with `The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object`. The file is uploaded, and the part uses the file's name when no file name is set ([#5](https://github.com/frostybee/nouto/issues/5)).

## [1.6.8] - 2026-11-08

### Fixed

- Request header names and values are trimmed when the field loses focus and when the request is sent, so a header name with a trailing space no longer fails the request with `ERR_INVALID_HTTP_TOKEN` ([#3](https://github.com/frostybee/nouto/issues/3)).
- The response panel shows the standard reason phrase for standard status codes, for example `400 Bad Request`, even when the server puts its own text in the status line. The server's text appears only for codes with no standard phrase ([#4](https://github.com/frostybee/nouto/issues/4)).
- Updated `protobufjs`, `@grpc/grpc-js`, `form-data`, `js-yaml`, `dompurify`, `ws` and `httpntlm` to fix known security vulnerabilities in those packages and their dependencies.

## [1.6.7] - 2026-10-15

### Fixed

- Opening a folder no longer creates a `.nouto/` directory in it. Nouto only writes there when you save a collection in workspace storage or switch to workspace storage. The storage mode is now saved per folder in `.vscode/settings.json` instead of in user settings, and a `"workspace"` value that earlier versions wrote to user settings is removed once on startup.

## [1.6.6] - 2026-10-12

### Added

- A **cURL (cmd.exe)** code generation target for the Windows Command Prompt, with double quotes and `^` line continuations. The CLI lists it as `curl-cmd`.
- **Export JSON** and **Export CSV** on the Benchmark panel save the last run to a file you choose. Before, they only showed a message.

### Fixed

- A response with several `Set-Cookie` headers stores every cookie in the cookie jar, including cookies set during redirects. Before, only the first one was kept.
- Cancelling a benchmark keeps the **Cancelled** badge and shows the statistics for the iterations that finished. The request in flight when you cancelled is no longer counted as a failure.
- cURL snippets send the body with `--data-raw` and text form fields with `--form-string`, so a value that starts with `@` is sent as text instead of being read from a file.
- gRPC `bytes` fields are shown base64-encoded instead of as Buffer JSON, a `google.protobuf.Any` in a response is expanded to the `@type` form that requests accept, and the Timeline places **Received trailers** at the time the call ended.
- On an open gRPC client or bidirectional stream, the send shortcut (`Ctrl+Enter` by default) sends the next message, and a shortcut pressed in the URL bar no longer fires twice.
- Tooltips no longer stay open after hovering and clicking a button in quick succession, and Collection Runner URLs and variable preview values render as plain text instead of a boxed code chip.

### Removed

- The VS Code settings `nouto.environments`, `nouto.activeEnvironment`, `nouto.autoCorrectUrls`, `nouto.shortcuts`, `nouto.minimap`, `nouto.ssl.rejectUnauthorized` and `nouto.history.saveResponseBody`, which the extension never read. The in-app Settings page controls these options.

## [1.6.5] - 2026-10-09

### Fixed

- gRPC works in the extension installed from the Marketplace. Loading a schema and invoking a method failed with "gRPC support requires @grpc/grpc-js" because the package didn't include the gRPC libraries.
- gRPC client streaming and bidirectional streaming calls work end to end. **Send** and **Commit** appear as soon as the call starts, messages sent while the schema is still loading are queued, the Response tab says when a stream is open, and a failed or cancelled stream shows its real status, for example `CANCELLED 1`, instead of `OK 0`.
- The gRPC Timeline lists the trailers the server actually sent, not only `grpc-status` and `grpc-message`.
- gRPC `map` fields decode as objects over server reflection, as they already did from `.proto` files.
- Closing a request panel while a gRPC stream is open no longer records the cancelled call in history.
- The Generate Code dialog no longer draws a box behind each line, cURL snippets keep each option on one line with its value, and the show/hide button in password fields is centered and visible on dark themes.

## [1.6.4] - 2026-10-06

### Fixed

- A request to a `localhost` port where nothing is listening shows **Connection refused** with the error text and a suggestion, instead of "An unknown error occurred". The collection runner, benchmarks, GraphQL schema fetches, OAuth token requests, and WebSocket and SSE connections also report the cause instead of an empty error.
- **Try it** in the OpenAPI preview reports a failed connection as an error instead of an empty `200` response.
- The GraphQL query editor no longer overlaps the Variables section when the request pane is short. The tab content scrolls instead.

## [1.6.3] - 2026-10-05

### Added

- An environment picker to switch the active environment. Open it from the status bar item that shows the active environment, the `{x}` icon in the API Testing view's title bar, or **Nouto: Select Environment**. Its **Manage Environments...** entry opens the Environments panel.
- The **Nouto: Cookie Jars** command opens the Environments panel on the Cookie Jar tab.

### Changed

- The toolbar above the New Request button is replaced by icons in the API Testing view's title bar: the environment picker, Cookie Jars, Mock Server, and Settings. The title bar also shows the name of the active environment.

### Fixed

- The response panel shows the HTTP reason phrase for every status code, for example `406 Not Acceptable`, and the server's own phrase when it sends one ([#1](https://github.com/frostybee/nouto/issues/1)).

## [1.6.2] - 2026-10-05

### Changed

- Environments, Cookie Jars, Mock Server, and Settings moved from the vertical rail on the sidebar's left edge to a toolbar above the New Request button, so collections and history use the full sidebar width. About is still available from the view's `...` menu and from Settings.
- The collection and folder context menus group the request types under a New Request submenu, and the collection menu groups the Postman, Nouto, and OpenAPI exports under an Export submenu. When the sidebar is too narrow to show a submenu beside the menu, the submenu opens in place with a back row.

### Fixed

- Context menus in the sidebar are no longer cut off at the bottom of a short window. They stay inside the view and scroll when they are taller than it.

## [1.6.1] - 2026-09-22

### Changed

- **Unified upper chrome**: the action bar, tab strip, and URL row are consolidated into a single compact toolbar with a request breadcrumb showing the collection path

### Fixed

- Sort and import dropdown menus in the Collections sidebar no longer render behind the panel
- Sort and import dropdown menus are now centered under their trigger buttons instead of right-aligned
- Variable autocomplete namespace labels now use the badge foreground color for better contrast
- OpenAPI editor-title buttons (Preview, Generate Collection, Open in Browser) no longer appear over webview panels

## [1.6.0] - 2026-09-05

### Added

- **OpenAPI lint rules expanded** to 65 rules across eleven groups: path key and parameter hygiene (trailing slashes, query strings in keys, duplicate or ambiguous routes, duplicate parameters), tag and info metadata (undeclared tags, duplicate tags, missing contact), server hygiene (trailing slash, missing servers, undefined server variables, empty enums), schema checks (duplicate or mistyped enum values, required properties that are not defined, `nullable` in 3.1+, mixed range constraints), component integrity (`$ref` siblings, unused components of every kind, undefined security schemes and scopes, `value` + `externalValue`, invalid component keys, nested callbacks, webhook servers/callbacks), an OWASP API Security group (integer/string/array bounds, 401/429/500 responses, `Retry-After`, JWT best practices, insecure schemes, credentials in query, numeric ids, unprotected unsafe operations), OpenAPI 3.2 structures (`in: querystring`, tag parents, `discriminator.defaultMapping`, sequential encodings), and unsafe Markdown detection. Most new rules ship one-click quick fixes.
- **Example validation**: `example` / `examples` values on schemas, media types, and parameters are validated against their schema and reported as the `example-invalid-schema` / `example-invalid-media` lint rules (Ajv on the extension host, honouring OpenAPI 3.0 `nullable`)
- **OpenAPI 3.2 IntelliSense**: `in: querystring` parameter location and `discriminator.defaultMapping` completions and hover documentation
- **Opt-in lint rules** stay off until you pick a severity for them in Settings, so upgrades that add opt-in rules never turn them on silently
- **OpenAPI editing** for 3.0 / 3.1 / 3.2 documents (YAML and JSON): diagnostics with syntax, meta-schema, and lint checks plus quick fixes, schema-aware completion and hover documentation gated by an IntelliSense setting, and scaffolding of required child keys in completions
- **OpenAPI lint quick fixes**: lightbulb fixes for missing 4xx/5xx responses (adds a `default` response), unbounded string/array parameters (`maxLength`/`maxItems`), unconstrained `additionalProperties`, missing tags, missing `operationId` (derived from method and path), operations without security (require an existing scheme on the operation or globally), API keys in the query string (move to header), plaintext `http://` server URLs (switch to https), server URLs embedding credentials (strip userinfo), unused component schemas (remove), rate-limit header stubs on 2xx responses (opt-in rule), and derived operation summaries and an info description for the free-text rules; lint findings about something absent underline the owning key rather than the whole block, and policy-style rules are grouped separately in Settings
- **OpenAPI go-to-definition**: Ctrl+hover or F12 on a `$ref` value jumps to the referenced node, with the full reference value underlined; works for internal pointers and refs into other workspace files
- **OpenAPI external refs**: `./file.yaml#/Pointer` references to local workspace files resolve across diagnostics, go-to-definition, and the bundled preview
- **OpenAPI documentation preview**: sandboxed preview panel with Swagger UI and RapiDoc renderers, Try It execution proxied through the extension host to avoid CORS limits, Generate Collection, and an open-in-browser live-refreshing snapshot
- **OpenAPI outline**: tree view with editor sync, per-node context menus for add/delete/copy-pointer spec editing, method-colored Try It operations, a sort toggle, a welcome view with Open and Create actions, and parse-failure resilience that explains errors inline and retains the last successfully parsed tree
- **OpenAPI generation**: build an OpenAPI contract from a collection or HAR file via the collection context menu, and infer JSON Schema from response bodies with copy and add-to-spec actions
- **New OpenAPI spec command**: scaffold a new specification as an untitled document from a starter template
- **Example OpenAPI specifications**: open a bundled Swagger Petstore spec (OpenAPI 3.0 or 3.2) as an untitled document from the command palette, the outline menu, or the outline welcome view
- **JSON Explorer query filter**: filter the tree and table with a field comparison language (`=`, `!=`, `>`, `<`, `>=`, `<=`, `~` regex, `contains`, `startsWith`, `endsWith`, combined with `AND`, `OR`, `NOT`, and parentheses) opened with `Ctrl+Shift+K`, with a slide-out Query Reference panel and next/previous match navigation
- **JSON Explorer compare**: diff the loaded document against a second JSON document pasted into the compare dialog, with an added/removed/changed/unchanged summary, separate from the response diff, which compares a response against the previous response for the same request
- **JSON Explorer type generation**: produce TypeScript, Zod, Rust, Go, Python, or JSON Schema definitions from the whole document or the selected node
- **JSON Explorer statistics**: key, object, array, depth, and value counts with a type distribution breakdown, array and string length stats, and a unique key list
- **JSON Explorer minimap**: canvas overview of the document with a viewport indicator and click to scroll, shown for documents with more than 20 visible nodes
- **JSON Explorer pinned nodes**: pin nodes into an always visible Pinned strip with live value previews, separate from the Bookmarks panel and persisted across sessions
- **JSON Explorer timestamp detection**: Unix seconds, Unix milliseconds, and ISO 8601 values show an inline formatted date hint and hover tooltip in tree rows and table cells
- **JSON Explorer multi-select**: `Ctrl`/`Cmd`+click, `Shift`+click range selection, `Ctrl+A`, and `Escape`, with a selection count in the status bar and bulk copy and bookmark actions in the context menu
- **JSON Explorer copy formats**: copy as CSV, TypeScript, Python, PHP array, or Markdown table in addition to JSON and YAML, plus a Save to File action for JSON, YAML, and CSV
- **JSON Explorer sort keys toggle**: toolbar button that reorders object keys alphabetically in the tree view without touching the document
- **JSON Explorer subtree extraction**: right-click any object or array and open it as its own explorer panel, titled with the node path
- **JSON Explorer embedded JSON detection**: string values containing a JSON object or array show an inline badge, with a context-menu action to open the parsed value in a new panel
- **JSON Explorer JSONL / NDJSON support**: NDJSON response bodies parse as arrays, and `.jsonl` / `.ndjson` files can be opened via the Open in JSON Explorer command
- **JSON Explorer compare from file**: a "Choose file..." button in the compare dialog picks a JSON file from disk alongside the existing paste flow
- **JSON Explorer schema validation**: paste a JSON Schema into the new schema panel to validate the document; failing nodes are marked in the tree, the error panel lists path and message per violation with click-to-navigate
- **Schema-aware path-ambiguous lint rule**: the ambiguous-path lint rule now considers the OpenAPI schema, reducing false positives on endpoints that differ only by path parameter type
- **Collection runner skip reporting**: gRPC, WebSocket, and SSE items in a collection run are reported as skipped instead of silently attempted as HTTP requests

### Fixed

- Invalid component key meta-schema errors now underline the key instead of the enclosing block
- Missing-path-param diagnostic now targets the operation key instead of the full path item
- Pasted URLs with leading or trailing whitespace no longer cause "Invalid URL" errors
- Template variables are now substituted in gRPC message bodies
- gRPC TLS key passphrase is now honored on the desktop app
- `google.protobuf.Any` types resolved via reflection in the gRPC client
- Proto-file schema generation fixed in the Node gRPC client

### Changed

- **JSON Explorer table pinning**: replaced the fixed first data column with user-toggleable per-column pinning, and added a dedicated CSV export button and timestamp hints in cells

## [1.4.0] - 2026-04-15

### Added

- **Faker data generation**: 60+ `{{$faker.*}}` template variables for realistic mock data (names, emails, addresses, phone numbers, and more) powered by Faker
- **Prompt at send time**: `{{$prompt.keyName}}` variables show a dialog to collect values before sending, used once and not saved
- **File read variables**: `{{$file.read, /path/to/file}}` reads file content at send time and substitutes it inline
- **Body editor autocomplete**: typing `{{` in the JSON, Text, or XML body editor now triggers variable autocomplete with environment variables, dynamic variables, and faker functions
- **Ctrl+Enter to send from body editor**: send requests directly while editing the body without switching focus
- **JSON Explorer table view for nested arrays**: view nested arrays as a table in the JSON Explorer panel

### Fixed

- JSON validation errors no longer show when the body contains template variables (`{{...}}`)

## [1.3.2] - 2026-04-13

### Fixed

- Saved requests no longer open all at once in new tabs when the extension loads

## [1.3.1] - 2026-04-08

### Fixed

- Updated README screenshot

## [1.3.0] - 2026-04-08

### Added

- **JSON Explorer sync**: response body data is automatically sent to the JSON Explorer panel when a request completes

### Fixed

- WebSocket disconnect error when the socket is still in CONNECTING state
- SSE duplicate key error on high-frequency streams (e.g., Wikimedia)
- WebSocket and GraphQL subscription handshake headers not being sent correctly
- SSE and WebSocket session recording and playback
- Default `User-Agent` header now sent for SSE, WebSocket, and GraphQL subscription connections

## [1.2.0] - 2026-04-02

### Added

- **Open .json files in JSON Explorer** from the file explorer, editor tabs, or command palette
- **Search and query in table view** with cell highlighting, filter mode, and match navigation
- **Double-click column auto-fit** in table view
- **Minimap click-and-drag** scrolling
- **New keyboard shortcuts**: JSONPath filter (Ctrl+/), query (Ctrl+Shift+K)
- **Reorganized JSON Explorer toolbar** with grouped buttons and split expand/collapse controls
- **Expand/collapse all folders** toggle in the sidebar toolbar

### Fixed

- "Create Assertion" and "Save as Variable" from JSON Explorer now work correctly
- Search and query match highlighting no longer obscured by row selection
- Context menu closes properly on outside click or Escape
- New Request (Ctrl+N) no longer opens a tab before the type picker

## [1.1.0] - 2026-03-25

### Added

- **Undo/redo system** for request editing and collection operations
- **Runner result export** in JUnit XML and HTML formats
- **Onboarding flow** with a redesigned welcome screen, sample collection (httpbin.org examples), and contextual hints for new users
- **Collection-scoped variables in benchmarks**, resolving variables from the collection and folder hierarchy
- **Reset onboarding** option in the Settings panel to re-show hints and the welcome screen

### Fixed

- Benchmark now correctly substitutes collection-scoped and folder-scoped variables
- Various UI improvements and bug fixes

## [1.0.0] - 2026-03-23

Initial public release.

### Features

- **HTTP requests** with support for all methods (GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS, and custom methods)
- **Collections** with unlimited folder nesting, drag-and-drop reordering, and batch operations (multi-select, bulk delete/move)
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
- **Download progress** bar for large responses
- **Pinned tabs** and **pinned sidebar items** for quick access
- **Command palette** with fuzzy search and frecency scoring
- **Keyboard shortcuts** with customizable bindings via the Settings panel
- **Resizable panels** with horizontal/vertical layout options
- **HTTP proxy** support with per-request configuration
- **SSL/TLS** configuration (custom certificates, reject unauthorized toggle)
- **Request notes** for documenting individual requests and collections
- **Workspace and global storage** modes with optional per-request file strategy for clean git diffs
- **Settings panel** with network, appearance, and editor configuration
- **Collection/folder-level auth and headers** with inheritance
- **Header autocomplete** for common HTTP headers
- **URL autocomplete** from request history
- **Variable indicator** showing unresolved variables in the Auth tab
