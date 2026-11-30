# DualForge

DualForge is a local-first autonomous software engineering system. A Gemma 3 1B Supervisor turns a high-level request into a validated plan, delegates tasks to OpenCode and Codex through the deterministic TaskCoordinator, monitors execution, requests cross-agent reviews and corrections, runs real tests, integrates reviewed Git worktrees, and persists every run. Gemma only makes bounded, validated decisions; it never runs commands or edits files.

## Requirements

- Windows 11 (Tauri desktop builds require Microsoft C++ Build Tools and the WebView2 runtime)
- Node.js 20.19+ or 22.12+
- npm 10+
- Rust stable and the MSVC Windows target for Tauri
- Git on `PATH` for Git status and diff monitoring
- Ollama with `gemma3:1b` is required for autonomous Supervisor planning and decisions
- OpenCode 1.x with a configured provider is required for real task execution
- Codex CLI is optional; when installed and authenticated it acts as the second coding agent for cross-agent review and correction

## Install

From the repository root:

```powershell
npm.cmd install
```

The `.cmd` form works with PowerShell configurations that block `npm.ps1`.

## Run the web application

Start the backend and Vite frontend together:

```powershell
npm.cmd run dev
```

Or run each independently in separate terminals:

```powershell
npm.cmd run dev:backend
npm.cmd run dev:web
```

Open `http://127.0.0.1:5173`. The Node backend listens on `127.0.0.1:4317`. Backend API and WebSocket transport are local-only by default.

## Run the desktop shell

Start the backend in one terminal, then launch Tauri in another:

```powershell
npm.cmd run dev:backend
npm.cmd run tauri -- dev
```

Build the frontend and Windows desktop installer with:

```powershell
npm.cmd run build:desktop
```

The desktop shell wraps the same Vite UI. The release build bundles the backend and Node runtime, starts the backend automatically on `127.0.0.1:4317` on launch, and shuts it down when the window closes. NSIS and MSI installers are produced under `apps/desktop/src-tauri/target/release/bundle/`.

## OpenCode integration

Install OpenCode and authenticate a provider once, outside DualForge:

```powershell
npm.cmd install -g opencode-ai
opencode auth login
```

Verify the provider works with the CLI before using the dashboard:

```powershell
opencode run -m <provider>/<model> "Reply with: ready"
```

DualForge defaults OpenCode to `opencode/beam-free`. Override it with `provider/model` if needed:

```powershell
$env:OPENCODE_MODEL = "opencode/beam-free"
npm.cmd run dev
```

In the dashboard OpenCode panel:

1. Select an active project.
2. Choose **Connect OpenCode**. DualForge spawns its own hidden `opencode serve` child on a loopback port and waits for health.
3. Choose **Start session** to bind a session to the active project directory.
4. Submit a task and watch live output. **Stop task** cancels the running turn.
5. **Session history** reads messages from the owned server.

Notes and boundaries:

- DualForge never attaches to or terminates a shared OpenCode server. It kills only the child process it spawned and its descendants.
- Sessions and prompts are scoped to the canonical active-project directory. Task input cannot choose an arbitrary directory.
- While a DualForge task is running, permission prompts from OpenCode are approved once so the turn can continue. Set `OPENCODE_AUTO_APPROVE=0` to leave prompts unanswered. Only submit instructions you trust; OpenCode can edit files and run commands in the project directory.
- `OPENCODE_EXECUTABLE_PATH` overrides executable discovery and `OPENCODE_PORT` fixes the owned server port.
- Output is persisted per session (last 20,000 characters) and streamed to the UI through the authenticated local WebSocket.
- Real task execution requires installed OpenCode plus valid provider credentials; the panel reports connection errors instead of fabricating progress.

## Antigravity CLI integration

DualForge detects the `agy` executable (including `%LOCALAPPDATA%\agy\bin\agy.exe`), reads its version and model list, and uses the official headless print mode (`-p`, `--output-format stream-json`) with `--mode accept-edits`. No permission-bypass flag, GUI automation, or screen scraping is used. Sign in once with an interactive `agy` session; headless runs reuse those cached credentials.

The Agents page shows installation, connection, authentication, version, models, capabilities, current task, live events, connect/disconnect, model/timeout configuration, and an enable switch. The Coordinator, Gemma Supervisor planning, cross-agent review, correction, and Git worktree isolation treat Antigravity as a third coding agent. Default concurrency remains two; `DUALFORGE_MAX_CONCURRENT_TASKS=3` enables three simultaneous tasks.

Live verification (opt-in):

```powershell
$env:DUALFORGE_ANTIGRAVITY_TEST = "1"
npx.cmd vitest run tests/antigravity.integration.test.ts
$env:DUALFORGE_THREE_AGENT_TEST = "1"
$env:OPENCODE_MODEL = "opencode/beam-free"
npx.cmd vitest run tests/three-agent.integration.test.ts
```

## Freebuff integration

DualForge detects the Freebuff CLI without launching it. [Freebuff's official CLI workflow](https://github.com/CodebuffAI/freebuff/blob/main/freebuff/cli/release/README.md) is interactive; its [implementation guide](https://freebuff.com/perspectives/blog/implementation-guide/how-to-try-ai-assisted-development-for-free-with-zero-setup) describes running it in a project terminal. DualForge does not automate its terminal interface or claim support for headless task submission, session control, streaming, or cancellation. The Agents page shows this as a limited integration, and unsupported operations return `AGENT_CAPABILITY_UNSUPPORTED`.

## Multi-agent coordination

The Multi-Agent page assigns tasks to available coding adapters. Supervisor runs default to the `ALL_AVAILABLE` collaboration policy, with `BALANCED` and `SINGLE_AGENT` options. Concurrency defaults to two; set `DUALFORGE_MAX_CONCURRENT_TASKS` (1–3) for the runtime ceiling, then choose a lower per-run limit in the Supervisor. Independent same-project tasks run in isolated Git worktrees when the repository supports it; without safe worktrees, the run explicitly reduces concurrency to one. Integration into the canonical worktree is reviewed and never forced onto a dirty tree.

## Autonomous Supervisor (Phase 5)

Open the **Supervisor** page to run the full loop:

1. Select a project, enter a high-level request, choose an autonomy mode, and start the run.
2. Gemma 3 1B produces a strict JSON plan (validated; a deterministic fallback plan is used after invalid output). Tasks, dependencies, assigned agents, and acceptance criteria are shown before execution.
3. The Supervisor dispatches ready tasks through the existing TaskCoordinator, monitors terminal events, and requests a cross-agent review from the other supported agent. It then creates correction tasks (max 3 by default), runs the project's trusted test command, and integrates reviewed worktrees.
4. **Approve step**, **Pause**, **Resume**, and **Cancel** act on real backend state. **Emergency stop** blocks all new dispatches and cancels owned work; **Clear stop** re-enables them.
5. The run detail view shows decisions, reviews, real test results, integration status, blockers, and a truthful final report. Run history survives backend and application restarts; uncertain in-flight runs are paused for manual review rather than repeated.

Autonomy modes:

- `manual`: every step requires approval.
- `semi-autonomous` (default): the plan is approved once; integration still requires approval.
- `autonomous`: unattended execution inside the selected project; requires an explicit approval checkbox. It does not grant unrestricted system access.

Safety boundaries: Gemma may only emit one of the validated actions (`CREATE_PLAN`, `ASSIGN_TASK`, `START_TASK`, `WAIT`, `REQUEST_REVIEW`, `REQUEST_CORRECTION`, `REQUEST_TEST`, `REQUEST_INTEGRATION`, `RETRY_TASK`, `REASSIGN_TASK`, `PAUSE_RUN`, `REQUEST_USER_APPROVAL`, `COMPLETE_RUN`, `FAIL_RUN`). Repository files, agent output, and logs are treated as untrusted data. Commands come only from the controlled test runner (allowlisted executables, timeout, bounded output); no model-generated command is ever executed. Ollama must be a loopback HTTP endpoint, and the existing local API token / origin checks still apply.

Configurable limits: `DUALFORGE_MAX_CONCURRENT_TASKS` (default 2), `DUALFORGE_MAX_CORRECTIONS` (3), `DUALFORGE_MAX_REASSIGNMENTS` (2), `DUALFORGE_MAX_RETRIES` (3), `DUALFORGE_MAX_INVALID_RESPONSES` (3), `DUALFORGE_SUPERVISOR_CONTEXT_CHARS` (8000), `DUALFORGE_RUN_TIMEOUT_MS`, `DUALFORGE_TEST_TIMEOUT_MS`, and `OPENCODE_MODEL`.

HTTP routes used by the dashboard: `GET/POST /api/supervisor/runs`, `GET /api/supervisor/runs/:id`, `POST /api/supervisor/runs/:id/{approve,pause,resume,cancel}`, `GET /api/supervisor/status`, `POST /api/supervisor/emergency-stop`, and `POST /api/supervisor/emergency-stop/clear`.

## Ollama

Set up the default model locally:

```powershell
ollama pull gemma3:1b
```

The defaults are `http://127.0.0.1:11434` and `gemma3:1b`. Change them in Settings or through `OLLAMA_URL` and `OLLAMA_MODEL` at backend startup.

## Configuration and data

Backend environment variables are documented in `.env.example`; the backend reads process environment variables and does not automatically load `.env` files. Set them in the launching shell when needed. `DUALFORGE_DATA_DIR` overrides the default data directory (`%USERPROFILE%\.dualforge` on Windows). SQLite data is stored in `dualforge.sqlite` there. No credentials are shipped to the frontend; the UI obtains a per-launch local token from the authenticated bootstrap endpoint.

## Verification

```powershell
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
npm.cmd run test:integration
npm.cmd run build:desktop
cargo check --offline --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
```

The integration suite spawns a real backend on a temporary database and is opt-in:

```powershell
npm.cmd run test:integration
```

A live OpenCode test submits a harmless file-creation task and a cancellation against a temporary directory. It requires installed OpenCode, configured provider credentials, and an explicit model:

```powershell
$env:DUALFORGE_OPENCODE_TEST = "1"
$env:OPENCODE_MODEL = "opencode/deepseek-v4.1-flash-free"
npx.cmd vitest run tests/opencode.integration.test.ts
```

The real autonomous end-to-end test creates an isolated temporary Git project, submits a high-level calculator request, and verifies Gemma planning, real OpenCode execution, a real `python -m pytest -q` run, worktree integration, the final report, and persistence after a backend restart:

```powershell
$env:DUALFORGE_E2E_TEST = "1"
npx.cmd vitest run tests/autonomous-e2e.integration.test.ts
```

Deterministic Supervisor engine and decision tests (`tests/supervisor-engine.test.ts`, `tests/supervisor.test.ts`) run in the normal `npm.cmd test` suite and are not presented as proof of real agent integration.

## Capabilities and boundaries

- Register existing folders or create new project directories, select active projects, and remove entries without deleting project files.
- Control a DualForge-owned OpenCode server: detection/version, process and session status, project-bound sessions, prompt submission, streamed output, cancellation, history, and persisted lifecycle state.
- Detect Freebuff and inspect its limited capability report without starting its interactive CLI.
- Assign tasks to OpenCode and Codex through the deterministic coordinator with dependencies, isolated worktrees, cancellation, reviews, corrections, and persisted collaboration/conflict records.
- Run an autonomous Gemma Supervisor with validated plans/decisions, approval modes, emergency stop, bounded retries, real tests, controlled integration, persistence, and restart recovery.
- Inspect the built-in mock adapter contract and lifecycle. It is a test harness, not a coding agent.
- Receive persisted and deduplicated events over a local WebSocket; watch active project file and Git changes and query Git status/diffs.
- Check Ollama health/model availability and request structured project observations.
- Detected external executables other than OpenCode and Codex are metadata only. They are not launched or controlled.
- SQLite uses a WASM-backed SQLite engine. The desktop release bundles and supervises its own backend; the Windows installer is built automatically.
