# DualForge

DualForge is a local-first foundation for connecting and coordinating existing AI coding agents. It includes project management, typed adapter contracts, persisted events, workspace monitoring, a local Ollama Supervisor connection, and a real OpenCode integration. The coordination layer persists assignments, dependencies, execution modes, collaboration messages, and file/Git observations. Autonomous planning and delegation remain future work.

## Requirements

- Windows 11 (Tauri desktop builds require Microsoft C++ Build Tools and the WebView2 runtime)
- Node.js 20.19+ or 22.12+
- npm 10+
- Rust stable and the MSVC Windows target for Tauri
- Git on `PATH` for Git status and diff monitoring
- Ollama is optional; install `gemma3:1b` to use the Supervisor chat
- OpenCode 1.x is optional; install it and configure at least one provider before using the OpenCode panel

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

The desktop shell wraps the same Vite UI. The installer does not bundle or supervise the backend executable.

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

DualForge uses the default model from the user's OpenCode configuration. If that default is unavailable, set an explicit model for DualForge tasks. The value is `provider/model`:

```powershell
$env:OPENCODE_MODEL = "opencode/deepseek-v4.1-flash-free"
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

## Freebuff integration

DualForge detects the Freebuff CLI without launching it. [Freebuff's official CLI workflow](https://github.com/CodebuffAI/freebuff/blob/main/freebuff/cli/release/README.md) is interactive; its [implementation guide](https://freebuff.com/perspectives/blog/implementation-guide/how-to-try-ai-assisted-development-for-free-with-zero-setup) describes running it in a project terminal. DualForge does not automate its terminal interface or claim support for headless task submission, session control, streaming, or cancellation. The Agents page shows this as a limited integration, and unsupported operations return `AGENT_CAPABILITY_UNSUPPORTED`.

## Multi-agent coordination

The Multi-Agent page can assign tasks to adapters that report task-submission capability. OpenCode is currently the only external task adapter. Tasks and their dependencies, priority, sequential/parallel mode, status, session, and workspace reference are persisted in SQLite. The default concurrency limit is one; set `DUALFORGE_MAX_CONCURRENT_TASKS` to a value from 1 to 4 to configure it.

Tasks in the same project use the canonical project folder and are serialized. A parallel request against that same folder is queued and recorded as a workspace conflict. Independent tasks in different project directories may run concurrently when the configured limit permits. Git worktree creation is not automatic yet; Git conflicts are detected and shown for manual review, never resolved automatically.

The Supervisor can summarize bounded task, agent, file, Git, and conflict context using a strict JSON response. It does not start agents, dispatch tasks, or execute commands.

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

## Capabilities and boundaries

- Register existing folders or create new project directories, select active projects, and remove entries without deleting project files.
- Control a DualForge-owned OpenCode server: detection/version, process and session status, project-bound sessions, prompt submission, streamed output, cancellation, history, and persisted lifecycle state.
- Detect Freebuff and inspect its limited capability report without starting its interactive CLI.
- Assign supported tasks through the deterministic coordinator, track dependencies, queue same-workspace work, cancel OpenCode tasks, and persist collaboration messages and change/conflict records.
- Inspect the built-in mock adapter contract and lifecycle. It is a test harness, not a coding agent.
- Receive persisted and deduplicated events over a local WebSocket; watch active project file and Git changes and query Git status/diffs.
- Check Ollama health/model availability, send basic messages, and request structured project observations.
- Detected external executables other than OpenCode are metadata only. They are not launched or controlled.
- SQLite uses a WASM-backed SQLite engine for Windows portability. Tauri packaging and backend bundling remain separate follow-up work.
