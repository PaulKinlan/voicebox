# Voicebox

Voicebox is a local-first, voice-first AI workspace in the browser. Speak naturally over low-latency, full-duplex audio (`models/gemini-3.8-live` or OpenAI Realtime) while creating and editing files, running sandboxed Mini-Apps (Web MCP), executing digest-pinned WebAssembly tools, and delegating tasks to coding agent harnesses.

> [!IMPORTANT]
> **Security & Loopback Boundary:** `server.mjs` binds strictly to `127.0.0.1` with the **loopback session gate ON by default**—browsers must redeem the single-use `?bootstrap=` URL printed at startup (or supply `.host-token`). Setting `VOICEBOX_LOOPBACK_AUTH=0` disables this local-process boundary and prints a warning. API keys stay in `0600` host custody outside project roots, file operations enforce root containment (`core/root.ts`), and Mini-Apps run in a double-iframe sandbox (`docs/18-loopback-session-auth.md`, `docs/17-mini-apps-architecture.md`).

## Quick Start

Requires **Node.js >= 22**, a Chromium browser (for File System Access API & AudioWorklet), and an API key (`GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`).

```bash
git clone https://github.com/PaulKinlan/voicebox.git
cd voicebox
npm install
npm start        # http://127.0.0.1:8787 — open the printed ?bootstrap= link
```

- **Configure keys:** Open **Settings (⚙)** in the top bar (enter `.host-token` from the host directory) or export `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` before starting.
- **Dev HMR (two terminals):** Run `npm run serve` (`:8787`) and `npm run dev` (`:5173`, proxying `/api`, `/live`, `/channel`); open the printed bootstrap ticket on `http://localhost:5173/?bootstrap=<ticket>`.
- **Diagnostics:** Run `npm run doctor` (`node server.mjs --doctor`) to inspect installed coding harnesses and host status.

## Architecture

```mermaid
flowchart LR
  Browser["Browser Room (public/fused.js, live-voice.js)"] <-->|"WebSocket /live & /channel"| Host["Loopback Host (server.mjs, lib/)"]
  Browser <-->|"HTTP /api/* (session cookie)"| Host
  Host -->|"Full-duplex PCM & tool calls"| Live["Voice Providers (Gemini 3.8 Live, OpenAI)"]
  Host -->|"Containment & policy"| Core["Portable Core (core/root.ts, core/extensions.ts)"]
  Host -->|"Sandboxed tools & ACP"| Workers["Wasm Shelf, Mini-Apps & Coding Harnesses"]
```

## Documentation Index

Full documentation lives in [`docs/`](docs/README.md) (published via `.github/workflows/pages.yml` at [paulkinlan.github.io/voicebox](https://paulkinlan.github.io/voicebox/)).

| Area | Document | What it covers |
| --- | --- | --- |
| **Overview** | [`docs/00-architectural-overview.md`](docs/00-architectural-overview.md) | System layers, Mermaid sequence flows, and module ownership map |
| **Operations** | [`docs/08-how-it-runs.md`](docs/08-how-it-runs.md) | Startup, ports, API key setup, invariants, and test/docs verification |
| **Browser UI** | [`docs/31-browser-ui.md`](docs/31-browser-ui.md) | Hero mic stage, SQEH pop-over deck, dialogs, declarative commands, CSS |
| **Agent Loop** | [`docs/09-agent-loop.md`](docs/09-agent-loop.md) | Turn resolution (`lib/resolver.mjs`), execution, and `.audit/` trail |
| **Live Models** | [`docs/23-pluggable-live-models.md`](docs/23-pluggable-live-models.md) | Reusable `lib/live-harness.mjs` API, audio rate negotiation, Gemini video |
| **Voice Commands** | [`docs/21-voice-system-commands.md`](docs/21-voice-system-commands.md) | Zero-latency deterministic voice command catalogue (`lib/system-commands.mjs`) |
| **Loopback & Auth** | [`docs/18-loopback-session-auth.md`](docs/18-loopback-session-auth.md) | Bootstrap tickets, `HttpOnly` cookies, Host allowlist, CSWSH & CSRF guards |
| **Custody & Sandboxes** | [`docs/15-sandbox.md`](docs/15-sandbox.md) | L1/L1.5 OS sandboxes, `/api/probe`, and [proxied custody / pairing](docs/09-proxied-custody.md) |
| **Extensions & Routes** | [`docs/07-extension-admission.md`](docs/07-extension-admission.md) | Capability gate, proposals, and [guarded HTTP routes](docs/30-guarded-routes.md) |
| **Mini-Apps & Wasm** | [`docs/17-mini-apps-architecture.md`](docs/17-mini-apps-architecture.md) | Double-iframe Web MCP sandbox, relay policy, and [Wasm shelf](docs/20-webassembly-tools.md) |
| **Task Delegation** | [`docs/10-delegate-task-d1.md`](docs/10-delegate-task-d1.md) | Durable handles, [ACP adapters](docs/11-acp-adapter.md), and [zero-server placement](docs/16-zero-server-delegation.md) |
| **Architecture & Gates** | [`docs/07-architecture.md`](docs/07-architecture.md) | Detailed subsystem boundaries, CSS invariants, and [pre-push gates](docs/12-pre-push-gate.md) |

## Verification & Quality Gates

- `npm run test:unit` / `npm test`: Concurrent unit lane and full server/CDP integration suite.
- `npm run docs:check` / `npm run docs:write`: Verifies and regenerates the live-probed blocks below (`scripts/docs-check.mjs`, `docs/claims.json`).

---

## Live-Probed System Reference

<!-- BEGIN GENERATED: providers — values below are derived and re-checked; the prose around them is written by a person and is only as true as its last reading -->
**Registered turn resolvers** (`lib/resolver.mjs`): `claude`, `gemini`, `openai`, `script`

* **Registration & Dispatch**: `registerResolver(name, fn)` registers a text turn resolver; `resolveTurn(transcript, provider)` resolves a user transcript into a structured action; with no provider (no model key) it refuses the turn instead of guessing.
* **Deterministic Script Resolver (`script`)**: A test and development resolver, chosen only with `VOICEBOX_RESOLVER=script`; it is never the default, and with no model key a turn is refused with `NO_MODEL_NOTE`. It maps common file and tool commands (for example, `"create a file called hello.txt with hi"` → `{"verb":"write","name":"hello.txt","content":"hi"}`).
* **Supported Verbs**: `write`, `read`, `list`, `make-tool`, `tool`. Prompts outside the deterministic grammar return an explicit `unresolved` response (for example, `"book me a flight to Lisbon"` → `"the script resolver only knows create/read…"`).
* **Live Voice Providers**: Full-duplex audio providers (`claude`, `gemini`, `openai`) are registered separately via `registerLiveProvider` in `lib/live-session.mjs` and stream audio and tool calls over `/live`.
<!-- END GENERATED: providers -->

<!-- BEGIN GENERATED: live-session — values below are derived and re-checked; the prose around them is written by a person and is only as true as its last reading -->
**Live Voice Providers (`lib/live-session.mjs`)**: `claude` (`(registered, but this check has no capture for it)`), `gemini` (`models/gemini-3.8-live`), `openai` (`gpt-realtime`). The default fallback provider is `gemini` (configurable via `VOICEBOX_LIVE_PROVIDER` or selected per session in the UI Settings dialog).
<!-- END GENERATED: live-session -->

<!-- BEGIN GENERATED: loop — values below are derived and re-checked; the prose around them is written by a person and is only as true as its last reading -->
The table below traces a complete turn executed against a temporary workspace during documentation generation:

| Step | Stage | Mechanism | Verified Output |
|---|---|---|---|
| **1. Turn Request** | Client submits transcript | `POST /api/turn { transcript }` | `"create a file called hello.txt with hi"` |
| **2. Turn Resolution** | Resolver parses transcript into an action | `resolveTurn(transcript, "script")` in `lib/resolver.mjs` | `{"verb":"write","name":"hello.txt","content":"hi"}` |
| **3. Action Execution** | Executor runs action inside the active root | `execute(action)` in `server.mjs` (`POST /api/root`) | `wrote hello.txt (2 bytes)` (`root.kind: "machine"`) |
| **4. Turn Response** | Server returns structured result to client | `{ transcript, action, result }` | `ok: true`, `logged: 2` |
| **5. Audit Trail** | Append-only log records **2 entries** (`attempt`/`attempted` → `allow`/`writes-inside`, linking outcome to attempt sequence) and 1 entry for pre-flight refusal | `<root>/.audit/<writer>.jsonl` (`core/shared-log.ts`), `GET /api/audit` | seq 1 `attempt`, seq 2 `allow`; refusal: seq 3 `refuse`/`outside-root` |

**Boundary & Admission Guarantees (Verified Against Live Server):**
* **Undeclared Root Refusal**: Running the turn before declaring a project root returns `refused: "root-not-declared"` (`logged: null`). Once declared via `POST /api/root` (`ok: true`, `reachableFromThisProcess: true`), the turn succeeds.
* **Path Containment**: Attempting to read outside the workspace (`"read .."`) is refused with `refused: "outside-root"` and logged at audit sequence `3`.
* **Extension Lifecycle (`make-tool` → `admit` → `tool`)**:
  1. **Propose**: `"create a tool called peek that lists files"` resolves to `make-tool` and writes a pending descriptor (`proposed tool 'peek-tool'`, state `pending`) under `proposals/` without loading code.
  2. **Inspect Plan**: `GET /api/extensions/proposals/peek-tool/plan` previews the admission verdict (`admitted`; enforced: read via `host-primitive-scope`).
  3. **Host Admission**: `POST /api/extensions/admit` with `x-voicebox-host-token` admits the descriptor (`admitted`); requests without the host token fail with HTTP 403 (`host-token-required`).
  4. **Invoke**: `"run the tool peek"` dispatches `tool` → `callTool("peek")` in `lib/extensions.mjs` (`ok: true`, files `["hello.txt"]`).
  5. **Inventory**: `GET /api/extensions` lists `peek-tool` with declared capabilities `[read]`, enforcement `{"read":"host-primitive-scope"}`, and tools `[peek]`.

**Unified Workspace Root**: Admitted file extensions operate on the active project root (`["hello.txt"]`).
<!-- END GENERATED: loop -->

<!-- BEGIN GENERATED: tool-path — values below are derived and re-checked; the prose around them is written by a person and is only as true as its last reading -->
User input reaches the shared action executor through three paths:

| Input Path | Active | Transport | Execution Pipeline |
|---|---|---|---|
| **Text Composer** | Yes | `public/fused.js` → `POST /api/turn` | `resolveTurn()` (`lib/resolver.mjs`, default `script`) → `execute()` (`server.mjs`) → `callTool()` (`lib/extensions.mjs`) |
| **Live Voice Audio** | Audio: Yes; Tools: **Yes** | `public/live-voice.js` → `/live` → `lib/live-session.mjs` | Provider tool call → `commandToAction()` → `execute()` → correlated tool response + `{type:"tool"}` UI notification |

**Live Session Tool Declarations**: `claude` declares: (not captured); `gemini` declares: `list_extensions`, `call_extension`, `propose_extension`, `write_file`, `read_file`, `list_files`, `delete_file`, `edit_file`, `diff_file`, `grep_files`, `list_agents`, `delegate_task`, `contact_agent`, `launch_mini_app`, `list_mini_apps`, `open_mini_app`, `git_status`, `git_diff`, `git_log`, `inspect_environment`, `undo_last_action`, `list_tools`, `search_tools`, `run_command`, `open_workspace`; `openai` declares: `list_extensions`, `call_extension`, `propose_extension`, `write_file`, `read_file`, `list_files`, `delete_file`, `edit_file`, `diff_file`, `grep_files`, `list_agents`, `delegate_task`, `contact_agent`, `launch_mini_app`, `list_mini_apps`, `open_mini_app`, `git_status`, `git_diff`, `git_log`, `inspect_environment`, `undo_last_action`, `list_tools`, `search_tools`, `run_command`, `open_workspace`.

**Script Resolver Sample Utterances**: `"create a file called hello.txt with hi"` → `write`, `"read hello.txt"` → `read`, `"list files"` → `list`, `"create a tool called clock that tells the time"` → `make-tool`, `"run the tool clock"` → `tool`.
<!-- END GENERATED: tool-path -->

<!-- BEGIN GENERATED: tools — values below are derived and re-checked; the prose around them is written by a person and is only as true as its last reading -->
**Built-In Extension Primitives** (`6` closed primitives in `core/extensions.ts`; extensions parameterize primitives as pure JSON descriptors rather than executing arbitrary model-authored code):

| Primitive | Capability Required | Host-Mediated Interface |
|---|---|---|
| `now` | — | Returns current host timestamp |
| `read-file` | read | a root-scoped read function: paths resolve inside the project root or refuse |
| `write-file` | write | a root-scoped write function: paths resolve inside the project root, writes are reported and revertible |
| `list-files` | read | a root-scoped read function: paths resolve inside the project root or refuse |
| `http-get` | network | a mediated fetch: hosts outside bounds.hosts are refused by name — INCLUDING across redirects, every hop charged to bounds.maxRequests — and the audit records the URL that actually served the bytes |
| `wasm` | — | Isolated WebAssembly module verified by SHA-256 digest at admission and invocation under strict host memory and timeout ceilings |

**Capabilities Prohibited on `machine` Placement**:
* exec — absent: no mechanism on this placement bounds a spawned child: --allow-run bounds which binary, never what it can do, and a child does not inherit the parent's flags. Admission requires a container that bounds the child.
* eval — absent: eval is not a tool path (design §1.7): the evaluator bypasses whatever the substrate would otherwise enforce.
* import — absent: no import boundary on this placement: dynamic import executes fetched code with no flags by default.

**Extension Catalogue (`catalogue/*.json`, 4 descriptors)**:

| Extension ID | Tools | Declared Capabilities | Bounds | Admission Verdict |
|---|---|---|---|---|
| `brave-search` | `brave_search` → `http-get` | network | hosts: api.search.brave.com; maxRequests: 20 | admitted — network via `mediated-fetch` |
| `mcp-server-local` | `mcp_list_tools` → `process` | exec | command: npx -y @modelcontextprotocol/server-filesystem /tmp | **refused** `exec-absent` |
| `mcp-server-remote` | `mcp_remote_list_tools` → `http-get` | network | hosts: mcp.example.com; maxRequests: 20 | admitted — network via `mediated-fetch` |
| `web-search` | `web_search` → `http-get` | network | hosts: api.duckduckgo.com; maxRequests: 5 | admitted — network via `mediated-fetch` |

**Named Refusal Codes by Subsystem**:
* **Extension admission gate (`core/extensions.ts`)**: `absent-capability`, `bad-tool-name`, `capability-unmediated`, `duplicate-tool`, `eval-not-a-tool-path`, `exec-absent`, `network-unbounded`, `no-tools`, `under-declared`, `unknown-capability`, `unknown-primitive`, `unsupported-abi`
* **Mini-app store (`lib/mini-app-store.mjs`)**: `mini-app-name-taken`, `mini-app-not-found`, `missing-html`, `outside-root`
* **HTTP routes and workspace root boundary (`server.mjs`, `lib/routes/*.mjs`, `core/root.ts`, `browser/acts.ts`)**: `adapter-not-configured`, `approval-invalid-id`, `approval-json-required`, `audit-unreadable`, `authority-required`, `bad-answer`, `bad-json`, `bad-request`, `bearer-refused`, `body-too-large`, `bounds-invalid`, `cannot-delete-directory`, `cannot-delete-local`, `cross-environment-unauthorized`, `cross-origin-request-refused`, `dotfile-refused`, `environment-not-paired`, `environment-unknown`, `environment-unreachable`, `exec-threw`, `executor-unavailable`, `extension-not-admitted`, `git-failed`, `host-authority-required`, `host-token-refused`, `host-token-required`, `invalid-environment-origin`, `invalid-task`, `loopback-auth-disabled`, `loopback-unauthenticated`, `mini-app-timeout`, `mini-app-unreachable`, `missing-argument`, `missing-content`, `no-project`, `not-a-directory`, `not-a-git-repo`, `not-found`, `not-supported-in-browser`, `nothing-to-undo`, `outside-root`, `pairing-revoked`, `path-missing`, `pattern-not-found`, `pattern-not-unique`, `probe-failed`, `provider-not-configured`, `room-session-required`, `root-not-mine`, `root-not-reachable-from-here`, `root-unreachable`, `server-error`, `task-root-unavailable`, `unauthenticated-call`, `undo-failed`, `unknown-command`, `unknown-environment`, `unknown-mini-app-tool`, `unknown-root-kind`, `unknown-verb`, `unreadable`, `unsupported-content-type`, `write-error`
* **Extension runtime (`lib/extensions.mjs`)**: `approval-audit-unwritable`, `approval-no-proposal`, `approval-plan-changed`, `approval-unavailable`, `bad-descriptor`, `bad-redirect`, `bad-tool-name`, `bounds-invalid`, `credentials-not-allowed`, `descriptor-missing`, `extension-not-admitted`, `fetch-failed`, `gate-refused-at-load`, `invalid-id`, `missing-description`, `missing-name`, `network-unbounded`, `no-tools`, `over-budget`, `params-invalid`, `params-unknown-tool`, `private-address-not-allowed`, `redirect-host-not-allowed`, `redirect-without-location`, `scheme-not-allowed`, `too-many-redirects`, `unknown-primitive`, `unreadable`
* **Task delegation and lifecycle (`core/tasks.ts`, `lib/tasks.mjs`)**: `agent-environment-mismatch`, `agent-not-configured`, `agent-required`, `executor-unavailable`, `invalid-task`, `invalid-task-address`, `invalid-task-context`, `task-audit-unavailable`, `task-authority-field`, `task-call-id-conflict`, `task-call-id-required`, `task-cancelled`, `task-capacity-exhausted`, `task-context-unavailable`, `task-deadline`, `task-environment-changed`, `task-environment-unverified`, `task-input-over-budget`, `task-invalid-result`, `task-not-found`, `task-not-running`, `task-output-over-budget`, `task-owner-mismatch`, `task-owner-unconfirmed`, `task-owner-unverified`, `task-persistence-failed`, `task-root-replaced`, `task-root-unavailable`, `unbounded-executor`, `unknown-tool`, `unsupported-runtime-capability`

**Runtime Inspection & Admission Endpoints**:
* `GET /api/extensions`: Returns `{ placement, extensions, proposals, present, failedLoads, catalogueCount }` (placement: `machine`, catalogueCount: 4).
* `GET /api/extensions/catalogue`: Previews admission verdicts for all catalogue descriptors.
* `GET /api/extensions/{proposals|catalogue}/<id>/plan`: Returns capability and enforcement disclosure prior to admission.
* `GET /api/probe`: Runs `tools/sandbox-probe.mjs` and returns an observed environment report (HTTP 200; sections: `identity`, `sandboxHints`, `filesystem`, `limits`, `tools`, `network`).
* `POST /api/extensions/admit`: Requires `x-voicebox-host-token` (unauthenticated requests fail with HTTP 403 `host-token-required`).
<!-- END GENERATED: tools -->

<!-- BEGIN GENERATED: config — values below are derived and re-checked; the prose around them is written by a person and is only as true as its last reading -->
Environment variables read by the server and runtime libraries:

| Variable | Read In | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | `lib/live-providers/claude.mjs`, `lib/pi-acp.mjs`, `lib/resolver.mjs`, `server.mjs` | Anthropic API key used by the `claude` resolver/provider and forwarded to the `pi-acp` adapter as a fallback when no store credential exists (can also be configured in the UI Settings dialog). |
| `BRAVE_API_KEY` | `lib/extensions.mjs` | Brave Search API subscription token used by `http-get` extensions targeting `api.search.brave.com`. |
| `FORCE_COLOR` | `lib/logger.mjs` | Terminal color override (`0` disables ANSI colors in `lib/logger.mjs`; non-zero enables them when stdout is not a TTY). |
| `GEMINI_API_KEY` | `lib/gemini-models.mjs`, `lib/live-providers/gemini.mjs`, `lib/resolver.mjs`, `server.mjs` | Google Gemini API key for Gemini Live voice sessions and the `gemini` text turn resolver (can also be configured in the UI Settings dialog). |
| `LIVE_PROVIDER` | `lib/live-session.mjs`, `server.mjs` | Deprecated alias for `VOICEBOX_LIVE_PROVIDER`, retained for backward compatibility. |
| `NODE_DISABLE_COLORS` | `lib/logger.mjs` | Node.js built-in flag that disables ANSI terminal colors alongside `NO_COLOR`. |
| `NO_COLOR` | `lib/logger.mjs` | Disables ANSI color sequences in `lib/logger.mjs` when set to a non-empty value. |
| `OPENAI_API_KEY` | `lib/live-providers/openai.mjs`, `lib/resolver.mjs`, `server.mjs` | OpenAI API key for OpenAI Realtime voice sessions and the `openai` text turn resolver (can also be configured in the UI Settings dialog). |
| `PATH` | `lib/acp-agents.mjs`, `lib/claude-acp.mjs`, `lib/tool-index.mjs` | System executable search path, also inherited by task-adapter child processes. |
| `PORT` | `server.mjs` | HTTP server port bound on `127.0.0.1` (default `8787`). |
| `VOICEBOX_ACP_ADAPTER` | `lib/pi-acp.mjs` | Path or command override for the `pi-acp` stdio adapter binary in `lib/pi-acp.mjs`. |
| `VOICEBOX_ACP_AGENTS_FILE` | `lib/acp-agents.mjs` | Path to a JSON list of ACP agent specs (`{ id, command, args }`) this host may delegate to, in place of `acp-agents.json` in the host directory. See `docs/11-acp-adapter.md`. |
| `VOICEBOX_ACP_PI` | `lib/pi-acp.mjs` | Path or command override for the `pi` coding agent CLI used by `lib/pi-acp.mjs`. |
| `VOICEBOX_ALLOWED_HOSTS` | `server.mjs` | (undocumented — add a line to ENV_MEANING in scripts/docs-check.mjs) |
| `VOICEBOX_BIND_DEADLINE_MS` | `server.mjs` | Maximum duration in milliseconds to retry binding the server port before failing. |
| `VOICEBOX_BIND_RETRY_MS` | `server.mjs` | Interval in milliseconds between port bind retries at startup. |
| `VOICEBOX_CLAUDE_CLI` | `lib/claude-acp.mjs` | Path override for the Claude Code CLI executable (`CLAUDE_CODE_EXECUTABLE`) used by `lib/claude-acp.mjs`. |
| `VOICEBOX_CLAUDE_KEEP_API_KEY` | `lib/claude-acp.mjs` | Set to `1` to retain `ANTHROPIC_API_KEY` in the Claude Code adapter child environment (omitted by default so CLI login takes precedence). |
| `VOICEBOX_ENABLE_STUB_PROVIDER` | `server.mjs` | Set to `1` to register the key-free `stub` live voice provider for local audio testing. |
| `VOICEBOX_EXTENSIONS_DIR` | `lib/state-dirs.mjs` | Host state directory storing admitted extensions, `.host-token`, `.ledger.jsonl`, `.pairings.json`, `.api-keys.json`, and `.harness-settings.json` (mode `0600`). |
| `VOICEBOX_HARNESS` | `server.mjs` | Default host coding agent harness (`pi` or `claude`; can also be switched at runtime in the Harnesses UI dialog). |
| `VOICEBOX_HELLO_BOUND_MS` | `server.mjs` | Timeout in milliseconds to receive an authentication `hello` frame on `/channel` or `/live` (default `5000`). |
| `VOICEBOX_INSTANCE` | `server.mjs` | Writer identifier recorded in the active workspace's `.audit/<writer>.jsonl` log (default `machine`). |
| `VOICEBOX_LIVE_PROVIDER` | `lib/live-session.mjs`, `server.mjs` | Fallback live voice provider (`gemini`, `openai`, or `claude`) when the client session does not specify one. |
| `VOICEBOX_LOOPBACK_AUTH` | `server.mjs` | The loopback session gate, **on by default**: local browser access needs a single-use bootstrap ticket (`?bootstrap=<ticket>`) that redeems into an `HttpOnly` session cookie. Set to `0` to turn the gate off for local testing. One ticket is minted at startup, and its startup text names the host it must be opened on: a cookie is scoped to the host that redeemed it, so a `127.0.0.1:8787` ticket opened from a `localhost:5173` page leaves every `/api` call on that page answering `401` (open the same ticket on `localhost:5173` when that is the dev front you browse). Redemption answers `303` to the plain route with the ticket removed, so the first refresh is authenticated rather than a re-used-ticket `401`. The session is kept `0600` in the host directory (`.loopback-session`) so a restart does not sign the browser out. With `VOICEBOX_LOOPBACK_AUTH=0`, unauthenticated loopback clients — any local process — can reach state-mutating routes such as workspace writes and command execution, so the server prints a startup warning naming the exposure (see `docs/18-loopback-session-auth.md`). |
| `VOICEBOX_OPENAI_INPUT_TRANSCRIPTION` | `lib/live-providers/openai.mjs` | Set to `1` to enable `gpt-4o-mini-transcribe` input audio transcription in the OpenAI Realtime session handshake. |
| `VOICEBOX_PROVIDER` | `server.mjs` | Deprecated alias for `VOICEBOX_RESOLVER`, retained for backward compatibility. |
| `VOICEBOX_RESOLVER` | `server.mjs` | Text turn resolver used by `POST /api/turn` (`gemini`, `openai` or `claude`). Unset, it follows the model key that is present; with no key, turns are refused. `script` is a keyless test/development parser and is never the default. |
| `VOICEBOX_SANDBOX_HOMES` | `lib/state-dirs.mjs` | Base directory for fenced sandbox home directories (default `~/sandbox-homes/<key>`, located outside `/tmp` for `PrivateTmp` compatibility). |
| `VOICEBOX_WASM_SHELF_DIR` | `lib/state-dirs.mjs` | Directory containing the digest-pinned WebAssembly tool shelf (`manifest.json` and `.wasm` binaries; default `~/.isocan/modules/wasm-tools`). |
| `VOICEBOX_WORKSPACE` | `lib/state-dirs.mjs` | Declares an active machine project root at startup and stores extension proposals (`proposals/`) and extension audit logs (`audit.jsonl`). |
<!-- END GENERATED: config -->

<!-- BEGIN GENERATED COMPONENT INVENTORY -->
| Component Module | Description |
|---|---|
| `public/components/activity-log-ui.mjs` | Work activity log and project-change notification surface. |
| `public/components/audio-device-controller.mjs` | Audio input/output device enumeration, selection, and routing controller. |
| `public/components/changelog-dialog.mjs` | Change log modal dialog and commit history viewer. |
| `public/components/deck-controller.mjs` | SQEH deck navigation, quick files, mini-app tray, and sheet controller. |
| `public/components/environment-list.mjs` | Environment inventory list and active root status renderer. |
| `public/components/environment-root-dialog.mjs` | Environments root configuration and project creation dialog. |
| `public/components/harnesses-dialog.mjs` | Harness inventory, configuration, and task delegation dialog. |
| `public/components/mic-hotkey-controller.mjs` | Configurable microphone push-to-talk and toggle hotkey controller. |
| `public/components/mini-app-network.mjs` | The room's side of the Mini-App network policy: remembered approvals, the Allow/Keep offline prompt and the blocked-load notice. |
| `public/components/mini-app-surface.mjs` | Interactive mini-app iframe bridge and container surface. |
| `public/components/sync-toast.mjs` | Revision-mismatch notification toast and build stamp controller. |
| `public/components/system-command-bus.mjs` | Declarative system command bus for feature command handlers, decoupled from public/fused.js. |
| `public/components/vision-controls.mjs` | Live camera/screen capture streaming and push-to-talk controls. |
<!-- END GENERATED COMPONENT INVENTORY -->

<!-- BEGIN GENERATED ROUTE INVENTORY -->
| Route Module | Description |
|---|---|
| `lib/routes/activity.mjs` | Work activity log HTTP endpoints (GET/DELETE /api/activity). |
| `lib/routes/agents-read.mjs` | Agent inventory and admission status query endpoint (GET /api/agents). |
| `lib/routes/agents.mjs` | Agent registration and update HTTP endpoints (POST /api/agents, PATCH /api/agents/:id). |
| `lib/routes/branches.mjs` | Candidate branch inspection, diff viewing, and landing endpoints. |
| `lib/routes/changelog.mjs` | Repository commit history and changelog query endpoint (GET /api/changelog). |
| `lib/routes/commands.mjs` | Direct command routes: undo, delegate, exec and task status (GET/POST /api/undo, POST /api/delegate, POST /api/exec, GET /api/task), each a thin door onto the host's one execute path. |
| `lib/routes/doctor.mjs` | In-browser system diagnostics and environment health endpoint (GET /api/doctor). |
| `lib/routes/extensions.mjs` | Extension proposal, registration, and catalogue HTTP endpoints. |
| `lib/routes/fleet.mjs` | Public agent fleet discovery endpoint (GET /api/fleet). |
| `lib/routes/gemini-media.mjs` | Gemini media capabilities and processing endpoints. |
| `lib/routes/guarded.mjs` | Declared-guard route table: each route states its boundary as data and one dispatcher enforces it. |
| `lib/routes/harnesses.mjs` | Harness inventory and configuration HTTP endpoints. |
| `lib/routes/mini-apps.mjs` | Mini-App shelf and Web MCP tool-registration HTTP endpoints (/api/mini-apps, /api/mini-app/tools). |
| `lib/routes/pairing.mjs` | Pairing between environments: issue, record and revoke the bearer one host uses to call another (POST /api/pair, POST /api/pair/complete, DELETE /api/pair), all the host's act. |
| `lib/routes/permissions.mjs` | Pending permission requests and their resolution (GET /api/permissions/pending, POST /api/permissions/resolve). |
| `lib/routes/presence.mjs` | Multi-participant room presence and floor control endpoints. |
| `lib/routes/tool-catalog.mjs` | Tool catalog HTTP query endpoint (GET /api/tools). |
| `lib/routes/transport.mjs` | Transport bundles: export the declared machine root as a bundle and import one into it (GET /api/transport/export, POST /api/transport/import), both the host's act. |
| `lib/routes/workspace.mjs` | Workspace file reading, writing, and directory search endpoints. |
<!-- END GENERATED ROUTE INVENTORY -->
