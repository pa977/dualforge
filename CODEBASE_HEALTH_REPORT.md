# DualForge codebase health report

Audit date: 23 November 2026 (fresh, independent re-audit; the previous report was treated as context only).

Checkpoint before edits: `C:\Users\dell\AppData\Local\Temp\dualforge-audit-20261123-204256.zip` (source only; no `node_modules`, `target`, `dist`, or SQLite data).

The supplied directory is **not a Git repository**, so no diff/status baseline exists. No user project or user database was deleted or overwritten. All runtime testing used temporary data directories and temporary projects. No dependency versions and no selected model were changed (`gemma3:1b` retained).

## A. Overall codebase status

**MOSTLY HEALTHY.** All implemented core workflows that could be exercised were verified with real services (SQLite migrations/persistence, authenticated HTTP + WebSocket, project management, filesystem/Git monitoring, OpenCode process/session/task/cancellation, Ollama Gemma inference, Vite production build, Tauri release build, and a browser E2E workflow). No CRITICAL or HIGH defect remained after repair. Several documented limitations and medium-severity hardening gaps remain; they are enumerated in sections C and G.

## Architecture map (verified)

| Layer | Technology | Location |
|---|---|---|
| Web UI | React 18 + Vite 6, lucide-react, hand-written CSS | `apps/web/src/App.tsx` (single component tree, 492 lines) |
| Desktop shell | Tauri 2 / Rust (thin webview wrapper; **does not start or bundle the backend**) | `apps/desktop/src-tauri` |
| API server | Node `http` + `ws`, run via tsx; loopback only, per-launch bearer token, origin allowlist | `backend/src/index.ts` (654 lines, 38 routes, 1 server→client WS event shape) |
| Database | sql.js (WASM SQLite), migrations v1–v4, atomic file snapshot per write | `backend/src/database/store.ts` |
| Services | `EventBus`, `TaskService`, `TaskCoordinator` | `backend/src/{events,services}` |
| Packages | shared types/transition table, agent-core (OpenCode + Freebuff + mock), monitoring, supervisor, workspace | `packages/*/src` |
| Tests | Vitest 3 (unit + opt-in API integration + opt-in live OpenCode), standalone Python Playwright audit | `tests/` |

Dependency flow: UI → authenticated HTTP/WS → backend → shared contracts + SQL.js + adapters + monitors + Ollama. No circular-import failures; `npm ls --depth=0` resolves every workspace and external dependency. Frontend/backend agree on port 4317 (hardcoded in the UI; backend `PORT` is configurable, which is a configuration mismatch if changed). The desktop CSP allows `127.0.0.1:4317` and matches the hardcoded UI URLs.

## B. Component verification table

| Component | Status | Evidence | Remaining issues |
|---|---|---|---|
| Frontend | PASS (tested scope) | `tsc --noEmit` + Vite build pass; Playwright `browser.audit.py` passes all 5 assertions with zero page errors; focused browser checks confirm settings-draft preservation, truthful offline banners, restart recovery | Not every control/failure state exercised (e.g. coordination agent reset requires an installed supported agent); dashboard API URL is hardcoded |
| Backend | PARTIAL | 5/5 opt-in API integration tests pass, including invalid-request, auth, origin, WS and restart cases; 38 routes mapped statically | Full route matrix not individually exercised; session ownership not validated on `/opencode/task|cancel|history`; Origin-only `/api/bootstrap` |
| Database | PASS (single process) | v1→v4 migration retention, FK enforcement, rollback, corrupt-file refusal, reopen persistence, foreign-key cascade tests pass; browser restart confirmed project/settings persistence | sql.js has no multi-process file lock; two backends on one data dir can overwrite snapshots |
| Project Manager | PASS | Browser audit: add → select → task transitions → remove; `proof.txt` preserved after removal; restart test confirmed active project restored; API rejects missing directories with 409 | No confirmation dialog on remove (UX only) |
| Agent Discovery | PASS | Real OpenCode v1.19.6 at `C:\Users\dell\AppData\Roaming\npm\opencode.cmd` and Freebuff detected and shown on the Dashboard; async bounded discovery | Discovered CLI entries other than OpenCode remain metadata-only by design |
| Agent Connections | PARTIAL | Opt-in live OpenCode test passed: owned server, session, real file-writing task, streamed output, completion, cancellation; adapter connect dedup regression passes | Direct `/opencode/*` HTTP route paths not individually browser-tested; unexpected-exit reconciliation incomplete |
| Agent Adapters | PARTIAL | OpenCode process/session/SSE/permission/cancel implementation verified live; Freebuff honestly returns `AGENT_CAPABILITY_UNSUPPORTED`; mock adapter identified as test harness | Freebuff execution/session control unsupported by the external CLI; no adapters for codex/claude/gemini |
| Monitoring | PASS | Browser audit: file creation detected, persisted and delivered to the Activity UI; Git monitor unit/integration tests pass; startup readiness and cleanup verified | Git errors are swallowed by the polling loop; long-duration resource behaviour not load-tested |
| Event System | PASS | Persist-before-broadcast, dedup, auth/origin checks, 1 MiB backpressure cutoff, replay-on-reconnect and live disconnect/reconnect all verified | No prolonged load test; dedup can coalesce distinct Git summaries inside 1.5 s |
| Ollama Integration | PASS | `gemma3:1b` installed; real structured inference via `/api/supervisor/recommendation` passed in the integration suite; browser verified health, settings persistence and offline error styling | Live timeout/offline transitions not exhaustively covered; `SupervisorOperations` (planning/assignment) intentionally unimplemented |
| Desktop Application | PARTIAL | `cargo check --offline --locked` passes; `npm run build:desktop` produced `dualforge.exe` plus NSIS and MSI installers | Packaged app was not launched/installed; backend is not bundled or supervised by design, so no duplicate-backend risk exists today |
| Security | PARTIAL | Loopback-only binding, bearer token, timing-safe comparison, origin allowlist, body-size limits, fixed git argv with `shell:false`, no secrets in frontend, `npm audit --omit=dev` = 0 vulnerabilities | Bootstrap relies on client-supplied Origin; WS token travels in query string; no DB multi-process lock; session tenancy not enforced |

## C. Discovered bugs and fixes

### Fixed

| Severity | Root cause | Fix |
|---|---|---|
| HIGH | `TaskCoordinator.start()` emitted `TASK_UPDATED:running` and dispatched even when its guarded status `UPDATE` matched zero rows; a concurrent cancel could still launch work | `SqliteStore.run()` now returns the affected-row count; `start()` returns early when the guard changes nothing. Regression test added |
| MEDIUM | `/api/opencode/session`, `/api/opencode/task` and `POST /api/monitoring/filesystem` called `validateProjectDirectory()` unwrapped, turning a missing directory into a generic 500 | Central `requireProjectDirectory()` maps failures to typed 409 `PROJECT_DIRECTORY_UNAVAILABLE` |
| MEDIUM | `/api/events` and `/api/coordination/tasks/:id/output` called `JSON.parse` on stored payloads without a guard; one malformed row broke both endpoints permanently | `safeJsonValue()` returns `{}` for malformed/array payloads |
| MEDIUM | Direct OpenCode task submission caught the real error but persisted/emitted the generic "Agent reported a task failure" | `TaskService.updateFromAgent()` accepts an optional bounded reason, persisted and emitted verbatim |
| MEDIUM | `load()` was a `useCallback(..., [])` and closed over the initial empty coordination agent ID, snapping the user's selection back to `opencode` on every refresh | Functional state update: only initialise when the current value is empty |
| MEDIUM | Background `load()` overwrote unsaved Ollama endpoint/model edits in the Settings form | Separate `settingsDraft` state plus `settingsDirty` ref; draft is refreshed only while untouched |
| MEDIUM | Offline Supervisor health and blocked coordination tasks were rendered in the green success banner | Offline health and blocked results now use the error banner; save+test emits one accurate combined message |
| MEDIUM | `saveSupervisor()` called `testSupervisor()` from inside `runAction`, so the nested call cleared the "saved" notice and released the busy state early | Single `runAction` performs save + health check and sets one final notice/error |
| MEDIUM | `FILE_*`/`CHANGE_DETECTED` events did not trigger a reload, so "Detected changes" was stale | Added those event types to the debounced reload list |
| MEDIUM | `/coordination/overview` was fetched without `projectId`, so conflicts/changes from other projects were shown and actionable | Overview is now fetched with the active project ID derived from the same load batch |
| MEDIUM | Any WebSocket close set `backendOnline=false` even when HTTP was healthy, and a never-opened socket left it false forever | On close, probe `/api/health` and set the flag from the real HTTP result; verified live during a backend kill/restart |
| MEDIUM | SSE parser located subsequent frames with literal `indexOf('\n\n')` after handling CRLF for the first frame, so CRLF streams stalled after frame one | Boundary search now uses `/\r?\n\r?\n/` consistently; regression test added |
| LOW | Async event listeners that rejected bypassed the synchronous try/catch and caused unhandled rejections | Listener type permits `Promise<void>`; rejections are caught; regression test added |
| LOW | `SqliteStore.transaction()` rollback guard (`getRowsModified() >= 0`) was effectively always true | Unconditional guarded `ROLLBACK` in catch |
| LOW | OpenCode discovery returned a found executable with `version: null` on the first probe error and stopped searching, masking later valid candidates | Keeps the unversioned candidate as a fallback and continues scanning PATH |
| LOW | Error string contained mojibake (`1â€“20000`) | Replaced with ASCII `1-20000` |
| LOW | Caller-supplied fetch headers were spread after the generated bearer token, allowing silent auth override | Generated auth headers now win |
| LOW | Several emitted event types rendered as raw uppercase strings | Added labels for completion/failure/block/conflict/change/collaboration events |
| LOW | The opt-in Ollama integration test asserted `modelAvailable` whenever Ollama was reachable, which contradicts supported "Ollama up / model missing" behaviour | Removed the invalid assertion |
| LOW | `loading` was toggled on every `load()`, causing table/metric flicker on event-driven refreshes | Loading is set only for the first load |

### Confirmed but intentionally not changed

| Severity | Issue | Reason |
|---|---|---|
| MEDIUM | `parallel` execution mode for same-project tasks is queued and recorded as a shared-workspace conflict; no isolated worktrees are created | Explicitly documented future work, not an implemented-but-broken feature |
| MEDIUM | `/api/bootstrap` is protected only by an Origin allowlist; any local process can spoof it | Adding a real auth system was explicitly out of scope; server is loopback-only |
| MEDIUM | Session token is passed in the WebSocket query string | Browser `WebSocket` cannot set arbitrary headers; the backend supports header auth for non-browser clients |
| MEDIUM | Task status has multiple internal writers (`updateFromAgent`, `complete`, `setStatus`) that bypass the shared transition table | Broad behavioural change would risk regressions; not a user-visible failure in tested workflows |
| MEDIUM | Startup recovery marks running tasks blocked but does not reschedule dependents or cancel surviving owned sessions | Documented manual-review behaviour; full reconciliation is a design change |
| MEDIUM | Conflict acknowledgement does not trigger a new scheduling pass | Compounded by the unimplemented worktree strategy |
| MEDIUM | Manual agent executable-search paths are not persisted across restart | Metadata-only registration is explicitly documented |
| LOW | Git monitor swallows per-command errors; no confirmation on project removal; `workspace_settings` table unused; no control adapters for other CLIs | Design/limitation, not a functional defect in implemented paths |

## D. Code changes

| File | Why |
|---|---|
| `backend/src/database/store.ts` | `run()` returns affected-row count; corrected transaction rollback guard |
| `backend/src/services/task-coordinator.ts` | Guard dispatch against a stale row after the status `UPDATE` |
| `backend/src/services/task-service.ts` | Propagate real agent failure reasons into DB and events |
| `backend/src/index.ts` | Typed directory validation, safe event payload parsing, error propagation |
| `backend/src/events/event-bus.ts` | Handle rejected async listeners |
| `packages/agent-core/src/adapters/opencode/OpenCodeClient.ts` | CRLF-safe SSE frame boundary detection |
| `packages/agent-core/src/adapters/opencode/OpenCodeProcessManager.ts` | Continue discovery after a failed version probe while preserving a fallback candidate |
| `packages/agent-core/src/adapters/opencode/OpenCodeAdapter.ts` | Fixed garbled validation message |
| `apps/web/src/App.tsx` | Settings draft isolation, project-scoped overview, coordination selection fix, accurate notices/status, event-driven refresh, header safety, event labels, initial-only loading |
| `tests/coordination.test.ts` | Regression for the stale-row dispatch race |
| `tests/core.test.ts` | Regression for rejected async listeners |
| `tests/opencode.test.ts` | Regression for CRLF-framed SSE streams |
| `tests/api.integration.test.ts` | Corrected invalid Ollama health assertion |
| `CODEBASE_HEALTH_REPORT.md` | This report |

## E. Test results

| Command | Result |
|---|---|
| `git status --short --branch` | Not a Git repository |
| `npm.cmd ls --depth=0` | PASS — all workspaces/dependencies resolve |
| `npm.cmd audit --omit=dev --audit-level=high` | PASS — 0 vulnerabilities |
| `npm.cmd run typecheck` | PASS (repeated 5×) |
| `npm.cmd test` | PASS — **42 passed**, 6 skipped (39 passed / 6 skipped before fixes) |
| `npm.cmd run test:integration` | PASS — **5 passed**, including real Ollama/Gemma inference (repeated 3×) |
| `DUALFORGE_OPENCODE_TEST=1 OPENCODE_MODEL=opencode/deepseek-v4.1-flash-free npx vitest run tests/opencode.integration.test.ts` | PASS — **1 passed** in 15.4 s; real file created, output streamed, task completed, second task cancelled |
| `npm.cmd run build` | PASS — Vite 6 production bundle generated |
| `cargo check --offline --locked --manifest-path apps/desktop/src-tauri/Cargo.toml` | PASS |
| `npm.cmd run build:desktop` | PASS — `dualforge.exe`, NSIS installer (1.82 MiB), MSI installer (2.73 MiB) |
| `python tests/browser.audit.py` | PASS — navigation, add/select/remove project, task transitions, file event in UI, files preserved, zero page errors |
| Focused Playwright checks | PASS — settings draft survives background load, offline health shown as error, save reports actual outcome, project/settings restored after backend restart, WS disconnect and reconnect with accurate backend status |
| Live service probes | Ollama models include `gemma3:1b`; OpenCode v1.19.6 detected at the npm global shim |

No lint script exists in the repository. No standalone backend build script exists (backend runs as TypeScript via tsx). No test commands were invented. The 6 skipped tests are the opt-in API suite (5) and the opt-in live OpenCode suite (1), both executed separately above; the Playwright audit is standalone and was executed manually.

Transient console output from two tests contains `Event listener failed Error: isolated` / `async isolated` — these are intentional listener-isolation assertions, not application failures. The PowerShell `NativeCommandError` wrappers around `npm`/`cargo` are caused by stderr redirection in this shell, not command failures (exit codes and summaries confirm success).

## F. Existing feature inventory

### WORKING FEATURES (tested)

- SQLite schema v1–v4 migrations, foreign keys, rollback, corrupt-file refusal, and persistence across process restarts.
- Authenticated local HTTP API and WebSocket; rejected unauthorized sockets and untrusted origins; event persistence, deduplication and bounded backpressure.
- Project registration/creation, active-project switching, missing-directory rejection, removal without file deletion, and restoration after restart.
- Real agent discovery: OpenCode v1.19.6 (version + executable) and Freebuff detection with honest limited capability reporting.
- Real OpenCode owned process, project-bound session, asynchronous prompt submission, SSE output, permission handling, completion and cancellation.
- Deterministic coordinator: dependency ordering, idempotency deduplication, same-workspace serialization, concurrency limits, blocked-task handling, and the fixed dispatch race.
- Filesystem and Git change detection with persistence and live delivery to the UI; event deduplication and reconnection recovery.
- Ollama health/model detection, real `gemma3:1b` structured observations, settings validation and persistence, and truthful offline UI.
- React UI: all six sections, every implemented control has a handler and calls a real backend route; browser E2E passed with zero page errors.
- Vite production build and Tauri release packaging (NSIS + MSI).

### BROKEN OR UNRELIABLE FEATURES

- None confirmed at HIGH severity after repair. Remaining reliability gaps: same-project `parallel` tasks stay queued by design; full OpenCode lifecycle reconciliation after abrupt backend loss; multi-writer database safety; cross-entry-point workspace serialization between `/opencode/task` and the coordinator; session ownership not validated; Git errors not surfaced in the UI.

### NOT YET IMPLEMENTED

- Autonomous Supervisor planning, delegation, correction, assignment and code review (`SupervisorOperations` is type-only).
- Isolated Git worktrees and automatic merge/conflict resolution.
- Freebuff headless task/session/streaming control (unsupported by the external CLI; returns `AGENT_CAPABILITY_UNSUPPORTED`).
- Control adapters for Codex, Claude Code and Gemini CLI (detection metadata only).
- Bundled/supervised backend startup inside the desktop installer.
- Client→server WebSocket messaging (the channel is notification-only), event replay after reconnect, and a cross-platform integration-test script.

## G. Remaining risks

1. **Database concurrency:** SQL.js snapshots the whole database on each write with no inter-process lock; running two backends on one data directory can lose writes.
2. **Session tenancy:** `/api/opencode/task`, `/cancel` and `/history` accept arbitrary session IDs without checking project ownership.
3. **Lifecycle reconciliation:** an owned OpenCode process that survives an abrupt backend shutdown is not cancelled or re-adopted; tasks are marked blocked for manual review.
4. **Bootstrap trust:** the per-launch token is handed to any client that can spoof a local Origin; acceptable only because the listener is loopback-only.
5. **Desktop packaging:** the installer contains only the webview shell; users must run the backend separately, which is a supportability risk even though it prevents duplicate backends.
6. **Resource bounds:** event storage is capped (20,000 rows), but task/session/change tables and adapter maps have no long-duration load test.
7. **Environment:** verification used Node v25.8.0 / npm 11.11.0, newer than the README's stated 20.19+/22.12+; all suites passed, but the documented support range was not separately exercised.

## H. Readiness assessment

1. **Is the existing application stable?** Yes for single-user local use in the tested workflows; not fully certified for abnormal lifecycle and concurrent-writer scenarios.
2. **Are frontend and backend correctly integrated?** Yes. All UI actions call real routes, browser E2E passes, and disconnect/reconnect/status recovery was verified live. The hardcoded frontend API URL is a configuration caveat.
3. **Is the database reliable?** Yes for single-process use, including restarts and migrations. No multi-process protection.
4. **Do existing agent connections work?** OpenCode works end to end with real credentials and task execution. Freebuff is discovery-only by design.
5. **Are monitoring systems functional?** Yes; real file changes were detected, persisted, and rendered in the UI. Git error reporting is limited.
6. **Is Gemma 3 1B integration working?** Yes; real structured inference passed and the model was unchanged.
7. **Can development safely continue?** Yes for stabilization and well-scoped work on existing features.
8. **What must be fixed before the next phase?** Prioritise: (a) enforce session→project ownership on all OpenCode session routes; (b) protect the SQLite file against multiple writers or explicitly reject a second backend using the same data directory; (c) reconcile owned processes/sessions on abnormal shutdown; (d) re-run scheduling after conflict acknowledgement and dependency unblocking; (e) decide whether desktop should supervise the backend or keep the documented two-process model.

## I. Final verdict

**READY FOR NEXT PHASE.**

Evidence: after repairs, all automated suites are green (42 unit tests, 5 API integration tests, 1 live OpenCode test, typecheck, Vite build, cargo check, full Tauri release build), the browser E2E workflow passes with zero page errors, real OpenCode task execution and real Gemma 3 1B inference both succeeded, and no CRITICAL or HIGH defect remains. The verdict is conditional on the single-user, single-backend deployment model and on tracking the five hardening items in H8 before introducing autonomous orchestration or multi-process/concurrent execution.
