import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { AgentDiscoveryService, AgentManager, AgentRegistry, FreebuffAdapter, MockAgentAdapter } from '@dualforge/agent-core';
import { OpenCodeAdapter, type OpenCodeSessionStatus } from '@dualforge/agent-core/adapters/opencode';
import { CodexAdapter } from '@dualforge/agent-core/adapters/codex';
import { AntigravityAdapter } from '@dualforge/agent-core/adapters/antigravity';
import { TaskService } from './services/task-service.js';
import { TaskCoordinator } from './services/task-coordinator.js';
import { GitWorktreeManager } from './services/git-worktree-manager.js';
import { matchesProcessIdentity, readProcessIdentity } from './services/process-identity.js';
import { FilesystemMonitor, GitMonitor } from '@dualforge/monitoring';
import type { AgentDescriptor, AppEvent, EventType, Project, SupervisorSettings, TaskStatus } from '@dualforge/shared';
import { OllamaSupervisor, SupervisorContextEngine } from '@dualforge/supervisor';
import { SupervisorEngine } from './services/supervisor-engine.js';
import { createProjectDirectory, validateProjectDirectory } from '@dualforge/workspace';
import { EventBus } from './events/event-bus.js';
import { SqliteStore } from './database/store.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 4317);
if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') throw new Error('HOST must resolve only to loopback');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
const apiToken = randomBytes(32).toString('hex');
const baseUrl = `http://${host === '::1' ? '[::1]' : host}:${port}`;
const dataDirectory = process.env.DUALFORGE_DATA_DIR || path.join(homedir(), '.dualforge');
const store = await SqliteStore.open(path.join(dataDirectory, 'dualforge.sqlite'));
const clients = new Set<import('ws').WebSocket>();
const monitors = new Map<string, FilesystemMonitor>();
const monitorStarts = new Map<string, Promise<void>>();
const gitWatches = new Map<string, () => void>();
const configuredAgentPaths = (process.env.AGENT_EXECUTABLE_PATHS ?? '').split(path.delimiter).filter(Boolean);
type AntigravitySettings = { executablePath: string | null; model: string; timeoutMs: number; enabled: boolean; connected: boolean };
const defaultAntigravitySettings: AntigravitySettings = { executablePath: null, model: process.env.ANTIGRAVITY_MODEL ?? 'gemini-3.8-flash-low', timeoutMs: 30 * 60 * 1000, enabled: true, connected: false };
function parseAntigravitySettings(raw: string | undefined): AntigravitySettings {
  try {
    const value = JSON.parse(raw ?? '{}') as Record<string, unknown>;
    const timeoutMs = Number(value.timeoutMs);
    return {
      executablePath: typeof value.executablePath === 'string' && value.executablePath.length <= 1000 ? value.executablePath : null,
      model: typeof value.model === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,99}$/i.test(value.model) ? value.model : defaultAntigravitySettings.model,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 6 * 60 * 60 * 1000 ? Math.trunc(timeoutMs) : defaultAntigravitySettings.timeoutMs,
      enabled: value.enabled !== false,
      connected: value.connected === true,
    };
  } catch { return { ...defaultAntigravitySettings }; }
}
const antigravitySettings = parseAntigravitySettings(store.all<{ value: string }>("SELECT value FROM workspace_settings WHERE key='antigravity.settings'")[0]?.value);
async function saveAntigravitySettings(): Promise<void> {
  await store.run("INSERT INTO workspace_settings (key,value) VALUES ('antigravity.settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify(antigravitySettings)]);
}
const savedSupervisorSettings = store.all<Record<string, unknown>>('SELECT endpoint, model FROM supervisor_settings WHERE id=1')[0];
const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
const supervisorContextEngine = new SupervisorContextEngine();
try {
  supervisor.updateSettings({ provider: 'ollama', endpoint: String(process.env.OLLAMA_URL || savedSupervisorSettings?.endpoint || 'http://127.0.0.1:11434'), model: String(process.env.OLLAMA_MODEL || savedSupervisorSettings?.model || 'gemma3:1b') });
} catch (error) {
  console.error('Stored Supervisor settings were invalid; using safe defaults', error instanceof Error ? error.message : 'invalid settings');
}
const registry = new AgentRegistry();
registry.register(new MockAgentAdapter());
const freebuffAdapter = new FreebuffAdapter({ configuredPaths: configuredAgentPaths });
registry.register(freebuffAdapter);
const agentManager = new AgentManager(registry);
const discovery = new AgentDiscoveryService(configuredAgentPaths);
for (const [id, name, command] of [['codex', 'Codex', 'codex'], ['claude-code', 'Claude Code', 'claude'], ['gemini-cli', 'Gemini CLI', 'gemini']] as const) {
  discovery.registerManually({ id, name, command });
}
for (const agent of store.all<Record<string, unknown>>('SELECT id,name,command FROM agents WHERE command IS NOT NULL')) {
  if (typeof agent.id === 'string' && typeof agent.name === 'string' && typeof agent.command === 'string' && !registry.get(agent.id) && !discovery.listManualRegistrations().some((registration) => registration.id === agent.id)) {
    discovery.registerManually({ id: agent.id, name: agent.name, command: agent.command });
  }
}
const gitMonitor = new GitMonitor();
let persistedEventCount = 0;
const bus = new EventBus(async (event) => {
  await store.run('INSERT INTO events (id,type,payload,timestamp) VALUES (?,?,?,?)', [event.id, event.type, JSON.stringify(event.payload), event.timestamp]);
  if (++persistedEventCount % 100 === 0) await store.run('DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY timestamp DESC LIMIT -1 OFFSET 20000)');
}, (event) => {
  const encoded = JSON.stringify(event);
  for (const client of clients) {
    if (client.bufferedAmount > 1_048_576) client.terminate();
    else if (client.readyState === 1) client.send(encoded);
  }
});
await store.run('DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY timestamp DESC LIMIT -1 OFFSET 20000)');
const taskService = new TaskService(store, bus);
const worktreeManager = new GitWorktreeManager(path.join(dataDirectory, 'worktrees'));

async function persistAgentDescriptor(agent: AgentDescriptor): Promise<void> {
  const disabled = agent.id === 'antigravity' && !antigravitySettings.enabled;
  const supportLevel = disabled ? 'limited' : agent.supportLevel;
  const available = agent.available && !disabled;
  const details = disabled ? 'Antigravity integration is disabled in settings.' : agent.integrationDetails ?? null;
  await store.transaction((database) => {
    database.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,integration_type=excluded.integration_type,detection_state=excluded.detection_state,connection_status=excluded.connection_status,support_level=excluded.support_level,executable_path=excluded.executable_path,capabilities=excluded.capabilities,available=excluded.available,updated_at=excluded.updated_at', [agent.id, agent.name, agent.integrationType, agent.detectionState, agent.connectionStatus, supportLevel, agent.executablePath, JSON.stringify(agent.capabilities), available ? 1 : 0, agent.updatedAt]);
    database.run('DELETE FROM agent_capabilities WHERE agent_id=?', [agent.id]);
    for (const capability of agent.capabilities) database.run('INSERT INTO agent_capabilities (agent_id,capability,supported,details,updated_at) VALUES (?,?,?,?,?)', [agent.id, capability, 1, details, agent.updatedAt]);
  });
}

function toOpenCodeSession(row: Record<string, unknown>): OpenCodeSessionStatus {
  return {
    id: String(row.id), openCodeSessionId: String(row.open_code_session_id), projectId: String(row.project_id), directory: String(row.directory),
    taskId: row.task_id ? String(row.task_id) : null, status: String(row.status) as OpenCodeSessionStatus['status'],
    startedAt: String(row.started_at), endedAt: row.ended_at ? String(row.ended_at) : null, lastOutput: String(row.last_output ?? ''),
  };
}

function parseOpenCodeModel(value: string | undefined): { providerID: string; modelID: string } | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) };
}

const DEFAULT_OPENCODE_MODEL = 'opencode/beam-free';
const requestedOpenCodeModel = process.env.OPENCODE_MODEL?.trim();
const configuredOpenCodeModel = parseOpenCodeModel(requestedOpenCodeModel) ? requestedOpenCodeModel! : DEFAULT_OPENCODE_MODEL;
const openCodeAdapter = new OpenCodeAdapter({
  executablePath: process.env.OPENCODE_EXECUTABLE_PATH ?? null,
  hostname: '127.0.0.1',
  model: parseOpenCodeModel(configuredOpenCodeModel),
  autoApprovePermissions: process.env.OPENCODE_AUTO_APPROVE !== '0',
  ...(process.env.OPENCODE_PORT ? { port: Number(process.env.OPENCODE_PORT) } : {}),
  initialSessions: store.all<Record<string, unknown>>('SELECT * FROM opencode_sessions ORDER BY started_at').map(toOpenCodeSession),
  persistAgent: persistAgentDescriptor,
  persistProcess: async (status) => {
    const id = 'opencode-owned';
    const identity = JSON.stringify({ executablePath: openCodeAdapter.getIntegrationStatus().executablePath });
    await store.run('INSERT INTO agent_processes (id,agent_id,pid,endpoint,status,started_at,stopped_at,last_error,identity) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET pid=excluded.pid,endpoint=excluded.endpoint,status=excluded.status,started_at=CASE WHEN excluded.status=\'running\' THEN excluded.started_at ELSE agent_processes.started_at END,stopped_at=excluded.stopped_at,last_error=excluded.last_error,identity=excluded.identity', [id, 'opencode', status.pid, status.endpoint, status.running ? 'running' : 'stopped', status.startedAt, status.running ? null : new Date().toISOString(), status.lastError, identity]);
  },
  persistSession: async (session, openCodeSessionId, directory, taskId, status, lastOutput) => {
    await store.run('INSERT INTO opencode_sessions (id,open_code_session_id,agent_id,project_id,task_id,directory,status,started_at,ended_at,last_output) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,status=excluded.status,ended_at=excluded.ended_at,last_output=excluded.last_output', [session.id, openCodeSessionId, 'opencode', session.projectId, taskId, directory, status, session.startedAt, session.endedAt, lastOutput]);
    await store.run('INSERT INTO agent_sessions (id,agent_id,project_id,status,started_at,ended_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,ended_at=excluded.ended_at', [session.id, 'opencode', session.projectId, session.status, session.startedAt, session.endedAt]);
  },
  persistTaskStatus: async (taskId, status, reason) => taskService.updateFromAgent(taskId, status, reason),
  completeTask: async (taskId, projectId, sessionId, agentId) => taskService.complete(taskId, projectId, sessionId, agentId),
  emit: async (type, payload) => { await bus.emit(type as EventType, payload as never); },
});
registry.register(openCodeAdapter);
const codexAdapter = new CodexAdapter({
  executablePath: process.env.CODEX_EXECUTABLE_PATH ?? null,
  timeoutMs: Number(process.env.CODEX_TASK_TIMEOUT_MS ?? 30 * 60 * 1000),
  persistSession: async (session, directory, taskId) => {
    const projectId = session.projectId;
    if (!projectId) return;
    await store.run('INSERT INTO codex_sessions (id,agent_id,project_id,task_id,directory,status,started_at,ended_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,status=excluded.status,ended_at=excluded.ended_at', [session.id, 'codex', projectId, taskId, directory, session.status, session.startedAt, session.endedAt]);
    await store.run('INSERT INTO agent_sessions (id,agent_id,project_id,status,started_at,ended_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,ended_at=excluded.ended_at', [session.id, 'codex', projectId, session.status, session.startedAt, session.endedAt]);
  },
  persistProcess: async (taskId, pid, status, lastError, executablePath) => {
    const now = new Date().toISOString();
    const identity = JSON.stringify({ executablePath, taskId });
    await store.run('INSERT INTO agent_processes (id,agent_id,pid,status,started_at,stopped_at,last_error,identity) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET pid=excluded.pid,status=excluded.status,stopped_at=excluded.stopped_at,last_error=excluded.last_error,identity=excluded.identity', [`codex-task:${taskId}`, 'codex', pid, status, now, status === 'running' ? null : now, lastError, identity]);
  },
  emit: async (type, payload) => {
    if (type === 'AGENT_OUTPUT' || type === 'AGENT_ERROR') await bus.emit(type, payload as never);
    if (type === 'AGENT_ERROR') await taskService.updateFromAgent(String(payload.taskId ?? ''), 'failed', String(payload.message ?? 'Codex execution failed'));
    if (type === 'TASK_UPDATED' && payload.status === 'completed') await taskService.complete(String(payload.taskId), String(payload.projectId), String(payload.sessionId), 'codex');
    else if (type === 'TASK_UPDATED' && payload.status === 'cancelled') await taskService.updateFromAgent(String(payload.taskId), 'cancelled');
    else if (type === 'TASK_UPDATED' && payload.status === 'failed') await taskService.updateFromAgent(String(payload.taskId), 'failed', String(payload.message ?? 'Codex execution failed'));
  },
});
registry.register(codexAdapter);
const antigravityAdapter = new AntigravityAdapter({
  executablePath: antigravitySettings.executablePath,
  model: antigravitySettings.model,
  timeoutMs: antigravitySettings.timeoutMs,
  persistSession: async (session, directory, taskId) => {
    if (!session.projectId) return;
    await store.run('INSERT INTO agent_sessions (id,agent_id,project_id,status,started_at,ended_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,ended_at=excluded.ended_at', [session.id, 'antigravity', session.projectId, session.status, session.startedAt, session.endedAt]);
    void directory; void taskId;
  },
  persistProcess: async (taskId, pid, status, lastError, executablePath) => {
    const now = new Date().toISOString();
    const identity = JSON.stringify({ executablePath, taskId });
    await store.run('INSERT INTO agent_processes (id,agent_id,pid,status,started_at,stopped_at,last_error,identity) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET pid=excluded.pid,status=excluded.status,stopped_at=excluded.stopped_at,last_error=excluded.last_error,identity=excluded.identity', [`antigravity-task:${taskId}`, 'antigravity', pid, status, now, status === 'running' ? null : now, lastError, identity]);
  },
  emit: async (type, payload) => {
    if (type === 'AGENT_OUTPUT' || type === 'AGENT_ERROR') await bus.emit(type, payload as never);
    if (type === 'AGENT_ERROR') await taskService.updateFromAgent(String(payload.taskId ?? ''), 'failed', String(payload.message ?? 'Antigravity execution failed'));
    if (type === 'TASK_UPDATED' && payload.status === 'completed') await taskService.complete(String(payload.taskId), String(payload.projectId), String(payload.sessionId), 'antigravity');
    else if (type === 'TASK_UPDATED' && payload.status === 'cancelled') await taskService.updateFromAgent(String(payload.taskId), 'cancelled');
    else if (type === 'TASK_UPDATED' && payload.status === 'failed') await taskService.updateFromAgent(String(payload.taskId), 'failed', String(payload.message ?? 'Antigravity execution failed'));
  },
});
if (antigravitySettings.enabled && antigravitySettings.connected) void antigravityAdapter.connect().catch((error) => console.error('Antigravity reconnect failed', error instanceof Error ? error.message : 'unknown error'));
registry.register(antigravityAdapter);
const taskCoordinator = new TaskCoordinator(
  store,
  bus,
  taskService,
  async (task) => {
    const directory = await validateProjectDirectory(task.workspaceRef);
    const correctionSource = task.title.startsWith('Correction:') ? task.dependencies?.[0] : undefined;
    const correctionDirectory = correctionSource
      ? store.all<{ directory: string }>('SELECT directory FROM worktree_metadata WHERE task_id=? AND project_id=?', [correctionSource, task.projectId])[0]?.directory
      : undefined;
    if (task.assignedAgentId === 'codex') {
      const worktree = correctionDirectory ? null : task.executionMode === 'parallel' && await worktreeManager.canIsolate(directory) ? await worktreeManager.create(task.projectId, task.id, directory) : null;
      const workspace = correctionDirectory ? await validateProjectDirectory(correctionDirectory) : worktree ? await validateProjectDirectory(worktree.directory) : directory;
      if (worktree) await store.run('INSERT INTO worktree_metadata (id,project_id,task_id,agent_id,repository,directory,branch,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)', [randomUUID(), task.projectId, task.id, 'codex', worktree.repository, workspace, worktree.branch, 'active', new Date().toISOString()]);
      if (!codexAdapter.isConnected) await codexAdapter.connect();
      const session = await codexAdapter.createSession(task.projectId, workspace);
      await codexAdapter.submitTask(session.id, task.id, task.projectId, task.description);
      return { sessionId: session.id, workspaceRef: workspace, ...(worktree ? { strategy: 'git-worktree' } : {}) };
    }
    if (task.assignedAgentId === 'antigravity') {
      if (!antigravitySettings.enabled) throw new Error('Antigravity integration is disabled in settings');
      const worktree = correctionDirectory ? null : task.executionMode === 'parallel' && await worktreeManager.canIsolate(directory) ? await worktreeManager.create(task.projectId, task.id, directory) : null;
      const workspace = correctionDirectory ? await validateProjectDirectory(correctionDirectory) : worktree ? await validateProjectDirectory(worktree.directory) : directory;
      if (worktree) await store.run('INSERT INTO worktree_metadata (id,project_id,task_id,agent_id,repository,directory,branch,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)', [randomUUID(), task.projectId, task.id, 'antigravity', worktree.repository, workspace, worktree.branch, 'active', new Date().toISOString()]);
      if (!antigravityAdapter.isConnected) await antigravityAdapter.connect();
      const session = await antigravityAdapter.createSession(task.projectId, workspace);
      const prompt = [
        `Project ID: ${task.projectId}`, `Task ID: ${task.id}`, `Session ID: ${session.id}`,
        `Authorized workspace: ${workspace}`,
        'Work only inside the authorized workspace. Do not push to Git or edit files outside it.',
        `Task timeout: ${Math.round(antigravitySettings.timeoutMs / 1000)} seconds`,
        'Task instructions:', task.description,
      ].join('\n');
      await antigravityAdapter.submitTask(session.id, task.id, task.projectId, prompt, { timeoutMs: antigravitySettings.timeoutMs, model: antigravitySettings.model });
      return { sessionId: session.id, workspaceRef: workspace, ...(worktree ? { strategy: 'git-worktree' } : {}) };
    }
    if (task.assignedAgentId !== 'opencode') throw new Error(`Agent ${task.assignedAgentId ?? 'unknown'} does not have an executable task adapter`);
    if (!openCodeAdapter.isConnected) await openCodeAdapter.connect();
    const worktree = correctionDirectory ? null : task.executionMode === 'parallel' && await worktreeManager.canIsolate(directory) ? await worktreeManager.create(task.projectId, task.id, directory) : null;
    const workspace = correctionDirectory ? await validateProjectDirectory(correctionDirectory) : worktree ? await validateProjectDirectory(worktree.directory) : directory;
    if (worktree) await store.run('INSERT INTO worktree_metadata (id,project_id,task_id,agent_id,repository,directory,branch,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)', [randomUUID(), task.projectId, task.id, 'opencode', worktree.repository, workspace, worktree.branch, 'active', new Date().toISOString()]);
    const session = await openCodeAdapter.createSession({ id: task.projectId, directory: workspace }, task.title, task.id);
    if (!session) throw new Error('OpenCode did not return a session');
    await openCodeAdapter.submitTask(session.id, task.projectId, task.id, workspace, task.description);
    return { sessionId: session.id, workspaceRef: workspace, ...(worktree ? { strategy: 'git-worktree' } : {}) };
  },
  async (task) => {
    if (!task.sessionId) throw new Error('This task has no cancellable agent session');
    if (task.assignedAgentId === 'codex') await codexAdapter.cancelSession(task.sessionId);
    else if (task.assignedAgentId === 'antigravity') await antigravityAdapter.cancelSession(task.sessionId);
    else if (task.assignedAgentId === 'opencode') await openCodeAdapter.cancelSession(task.sessionId);
    else throw new Error('This task has no cancellable agent session');
  },
  Number(process.env.DUALFORGE_MAX_CONCURRENT_TASKS ?? 2),
  async (directory) => worktreeManager.canIsolate(directory),
);
const supervisorEngine = new SupervisorEngine({ store, bus, tasks: taskCoordinator, worktrees: worktreeManager, supervisor, contextEngine: supervisorContextEngine, getRegisteredAgents: () => registry.list().map((agent) => ({ id: agent.id, capabilities: agent.capabilities })) });

async function startProjectMonitoring(project: Project): Promise<void> {
  if (monitors.has(project.id)) { await monitorStarts.get(project.id); return; }
  const monitor = new FilesystemMonitor(({ type, path: relativePath }) => {
    const activeTask = store.all<{ id: string }>("SELECT id FROM tasks WHERE project_id=? AND status IN ('running','in_progress') ORDER BY started_at DESC LIMIT 1", [project.id])[0];
    void bus.emit(type, { projectId: project.id, path: relativePath, taskId: activeTask?.id ?? null }).catch((error: unknown) => console.error('Filesystem event persistence failed', error));
    void taskCoordinator.recordChange(project.id, relativePath, 'filesystem', type.toLowerCase().replace('file_', '')).catch((error: unknown) => console.error('Filesystem change persistence failed', error));
  });
  const start = monitor.start(project.id, project.directory);
  monitors.set(project.id, monitor);
  const stopGit = gitMonitor.watch(project.directory, async (status, changedPaths) => {
    await bus.emit('GIT_CHANGE_DETECTED', { projectId: project.id, summary: `Branch ${status.branch}; ${status.changes.length} working tree change(s)` });
    for (const changedPath of changedPaths) await taskCoordinator.recordChange(project.id, changedPath, 'git', 'status_changed');
    for (const conflictPath of status.conflicts) await taskCoordinator.recordConflict(project.id, conflictPath, `Git reports an unresolved merge conflict in ${conflictPath}.`, 'concurrent-change');
  });
  gitWatches.set(project.id, stopGit);
  const ready = Promise.all([start, stopGit.ready]).then(() => undefined);
  monitorStarts.set(project.id, ready);
  try { await ready; }
  catch (error) {
    stopGit(); gitWatches.delete(project.id);
    await monitor.stop(); monitors.delete(project.id);
    monitorStarts.delete(project.id);
    throw error;
  } finally { monitorStarts.delete(project.id); }
}

for (const processRow of store.all<{ id: string; pid: number | null; agent_id: string; identity: string | null; started_at: string | null }>("SELECT id,pid,agent_id,identity,started_at FROM agent_processes WHERE status='running'")) {
  let alive = false;
  if (processRow.pid) {
    try { process.kill(processRow.pid, 0); alive = true; }
    catch (error) { alive = (error as NodeJS.ErrnoException).code === 'EPERM'; }
  }
  const identityMatches = alive && processRow.pid && processRow.started_at && processRow.identity
    ? matchesPersistedProcessIdentity(processRow.pid, processRow.identity, processRow.started_at)
    : false;
  const status = !alive ? 'stopped' : identityMatches ? 'recovery-review' : 'identity-mismatch';
  const detail = !alive ? 'Owned process was not running after backend restart.' : identityMatches ? 'Recorded executable and process start time match. Manual session review is required before adoption.' : 'A process exists at the recorded PID, but its executable or start identity could not be verified. It was left untouched.';
  await store.run('UPDATE agent_processes SET status=?,last_error=?,stopped_at=CASE WHEN ? THEN stopped_at ELSE ? END WHERE id=?', [status, detail, alive ? 1 : 0, new Date().toISOString(), processRow.id]);
}
await taskCoordinator.recoverInterruptedTasks();
await supervisorEngine.recoverRuns();
const activeProject = getActiveProject();
if (activeProject) await startProjectMonitoring(activeProject).catch((error: unknown) => console.error('Project monitoring failed to start', error instanceof Error ? error.message : error));
bus.subscribe('TASK_COMPLETED', async (event) => {
  const taskId = String(event.payload.taskId ?? '');
  const current = store.all<{ project_id: string; directory: string; agent_id: string }>('SELECT project_id,directory,agent_id FROM worktree_metadata WHERE task_id=?', [taskId])[0];
  if (!current) return;
  const currentFiles = new Set(await worktreeManager.changedFiles(current.directory));
  const siblings = store.all<{ task_id: string; directory: string; agent_id: string }>("SELECT task_id,directory,agent_id FROM worktree_metadata WHERE project_id=? AND task_id<>? AND status IN ('active','completed')", [current.project_id, taskId]);
  for (const sibling of siblings) {
    const siblingFiles = await worktreeManager.changedFiles(sibling.directory).catch(() => []);
    for (const file of siblingFiles) if (currentFiles.has(file)) {
      await taskCoordinator.recordConflict(current.project_id, file, `Tasks ${taskId} (${current.agent_id}) and ${sibling.task_id} (${sibling.agent_id}) changed the same file. Review both worktrees before integration.`, 'concurrent-change');
    }
  }
  await store.run("UPDATE worktree_metadata SET status='completed',last_inspected_at=? WHERE task_id=?", [new Date().toISOString(), taskId]);
});

async function antigravityStatus() {
  const detected = await antigravityAdapter.discover();
  const status = antigravityAdapter.getStatus();
  const descriptor: AgentDescriptor = {
    id: 'antigravity', name: 'Antigravity CLI', integrationType: 'cli',
    detectionState: detected.detected ? 'detected' : 'not-found',
    connectionStatus: antigravityAdapter.isConnected ? 'connected' : 'disconnected',
    supportLevel: antigravitySettings.enabled && detected.authenticated ? 'supported' : 'limited',
    executablePath: detected.executablePath, capabilities: antigravityAdapter.capabilities,
    available: detected.detected && detected.authenticated === true && antigravitySettings.enabled,
    updatedAt: new Date().toISOString(),
    ...(status.version ? { version: status.version } : {}),
    integrationDetails: !antigravitySettings.enabled ? 'Antigravity integration is disabled in settings.' : detected.message,
  };
  await persistAgentDescriptor(descriptor);
  await store.run('INSERT INTO agent_installations (agent_id,executable_path,version,detected_at,supported) VALUES (?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET executable_path=excluded.executable_path,version=excluded.version,detected_at=excluded.detected_at,supported=excluded.supported', ['antigravity', detected.executablePath, status.version, new Date().toISOString(), detected.authenticated ? 1 : 0]);
  const activeProject = getActiveProject();
  const currentTask = store.all<{ id: string; title: string; status: string; session_id: string | null }>("SELECT id,title,status,session_id FROM tasks WHERE assigned_agent_id='antigravity' AND status IN ('running','in_progress') ORDER BY started_at DESC LIMIT 1", [])[0] ?? null;
  const lastEvent = store.all<{ timestamp: string }>("SELECT timestamp FROM events WHERE payload LIKE '%\"antigravity\"%' ORDER BY timestamp DESC LIMIT 1", [])[0] ?? null;
  return {
    installed: detected.detected, detectionState: descriptor.detectionState,
    connectionStatus: descriptor.connectionStatus, supportLevel: descriptor.supportLevel,
    executablePath: detected.executablePath, version: status.version, detectedVersion: detected.version ?? null,
    authenticated: detected.authenticated, models: status.models, model: antigravitySettings.model,
    timeoutMs: antigravitySettings.timeoutMs, enabled: antigravitySettings.enabled,
    activeTaskCount: status.activeTaskCount, sessions: antigravityAdapter.getSessions(),
    capabilities: antigravityAdapter.inspectCapabilities(),
    currentTask, lastActivityAt: lastEvent?.timestamp ?? null,
    activeProject: activeProject ? { id: activeProject.id, name: activeProject.name, directory: activeProject.directory } : null,
    error: antigravityAdapter.getErrors()[0] ?? (!antigravitySettings.enabled ? 'Antigravity integration is disabled in settings.' : null),
  };
}

class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) { super(message); }
}

function matchesPersistedProcessIdentity(pid: number, rawIdentity: string, startedAt: string): boolean {
  try {
    const identity = JSON.parse(rawIdentity) as { executablePath?: unknown };
    if (typeof identity.executablePath !== 'string' || !identity.executablePath) return false;
    const actual = readProcessIdentity(pid);
    return actual !== null && matchesProcessIdentity({ executablePath: identity.executablePath, startedAt }, actual);
  } catch { return false; }
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS' });
  response.end(JSON.stringify(body));
}

function isAuthorized(header: string | undefined): boolean {
  const supplied = header?.startsWith('Bearer ') ? header.slice(7) : '';
  const expectedBuffer = Buffer.from(apiToken);
  const suppliedBuffer = Buffer.from(supplied);
  return suppliedBuffer.length === expectedBuffer.length && timingSafeEqual(suppliedBuffer, expectedBuffer);
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  let text = '';
  for await (const chunk of request) {
    text += chunk.toString();
    if (text.length > 1_000_000) throw new HttpError(413, 'BODY_TOO_LARGE', 'Request body is too large');
  }
  const parsed: unknown = text ? JSON.parse(text) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'INVALID_BODY', 'Request body must be an object');
  return parsed as Record<string, unknown>;
}

function toProject(row: Record<string, unknown>): Project {
  return { id: String(row.id), name: String(row.name), directory: String(row.directory), createdAt: String(row.created_at), lastOpenedAt: row.last_opened_at ? String(row.last_opened_at) : null, isActive: Number(row.is_active) === 1 };
}

function getActiveProject(): Project | undefined {
  const row = store.all<Record<string, unknown>>('SELECT * FROM projects WHERE is_active = 1 LIMIT 1')[0];
  return row ? toProject(row) : undefined;
}

function safeJsonArray(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

function safeJsonValue(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

async function requireProjectDirectory(directory: string): Promise<string> {
  try { return await validateProjectDirectory(directory); }
  catch (error) { throw new HttpError(409, 'PROJECT_DIRECTORY_UNAVAILABLE', error instanceof Error ? error.message : 'Project directory is unavailable'); }
}

async function api(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', baseUrl);
  const method = request.method ?? 'GET';
  if (method === 'OPTIONS') { send(response, 204, {}); return; }
  if (url.pathname === '/api/health' && method === 'GET') { send(response, 200, { status: 'ok' }); return; }
  if (url.pathname === '/api/desktop/shutdown' && method === 'POST') {
    const expected = process.env.DUALFORGE_DESKTOP_SHUTDOWN_TOKEN ?? '';
    const suppliedHeader = request.headers['x-dualforge-shutdown'];
    const supplied = Array.isArray(suppliedHeader) ? suppliedHeader[0] ?? '' : suppliedHeader ?? '';
    const expectedBuffer = Buffer.from(expected);
    const suppliedBuffer = Buffer.from(supplied);
    if (!expected || suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) throw new HttpError(403, 'FORBIDDEN', 'Desktop shutdown token is invalid');
    send(response, 202, { shuttingDown: true });
    setTimeout(() => { void shutdown().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); }); }, 25).unref();
    return;
  }
  if (url.pathname === '/api/bootstrap' && method === 'GET') {
    if (!request.headers.origin || !allowedOrigins.has(request.headers.origin)) throw new HttpError(403, 'FORBIDDEN', 'A local application origin is required');
    send(response, 200, { token: apiToken }); return;
  }
  if (!isAuthorized(request.headers.authorization)) { send(response, 401, { error: 'A valid local session token is required', code: 'UNAUTHORIZED' }); return; }
  if (url.pathname === '/api/projects' && method === 'GET') {
    send(response, 200, store.all<Record<string, unknown>>('SELECT * FROM projects ORDER BY is_active DESC, COALESCE(last_opened_at, created_at) DESC').map(toProject)); return;
  }
  if (url.pathname === '/api/projects' && method === 'POST') {
    const body = await readBody(request);
    const requestedDirectory = String(body.directory ?? '').trim();
    if (!requestedDirectory) throw new HttpError(400, 'INVALID_PROJECT_PATH', 'Project directory is required');
    const requestedName = typeof body.name === 'string' ? body.name.trim() : '';
    if (requestedName.length > 100) throw new HttpError(400, 'INVALID_PROJECT_NAME', 'Project name cannot exceed 100 characters');
    let directory: string;
    try { directory = body.create === true ? path.resolve(requestedDirectory) : await validateProjectDirectory(requestedDirectory); }
    catch (error) { throw new HttpError(400, 'INVALID_PROJECT_PATH', error instanceof Error ? error.message : 'Project directory is invalid'); }
    const name = (requestedName || path.basename(directory)).trim();
    if (!name) throw new HttpError(400, 'INVALID_PROJECT_NAME', 'Project name is required');
    if (store.all('SELECT id FROM projects WHERE directory = ?', [directory]).length) throw new HttpError(409, 'PROJECT_EXISTS', 'This project is already registered');
    if (body.create === true) {
      try { directory = await createProjectDirectory(directory); }
      catch (error) { throw new HttpError(400, 'INVALID_PROJECT_PATH', error instanceof Error ? error.message : 'Could not create project directory'); }
    }
    const id = randomUUID(); const now = new Date().toISOString();
    try { await store.run('INSERT INTO projects (id,name,directory,created_at,last_opened_at,is_active) VALUES (?,?,?,?,?,0)', [id, name, directory, now, null]); }
    catch (error) { if (isUniqueConstraint(error)) throw new HttpError(409, 'PROJECT_EXISTS', 'This project is already registered'); throw error; }
    send(response, 201, toProject(store.all<Record<string, unknown>>('SELECT * FROM projects WHERE id = ?', [id])[0]!)); return;
  }
  const selectProject = url.pathname.match(/^\/api\/projects\/([^/]+)\/select$/);
  if (selectProject && method === 'POST') {
    const id = decodeURIComponent(selectProject[1]!);
    const selected = store.all<{ directory: string }>('SELECT directory FROM projects WHERE id = ?', [id])[0];
    if (!selected) throw new HttpError(404, 'NOT_FOUND', 'Project not found');
    try { await validateProjectDirectory(selected.directory); }
    catch { throw new HttpError(409, 'PROJECT_DIRECTORY_UNAVAILABLE', 'The saved project directory is missing or unreadable'); }
    const now = new Date().toISOString();
    await store.transaction((database) => {
      database.run('UPDATE projects SET is_active=0 WHERE is_active=1');
      database.run('UPDATE projects SET is_active=1,last_opened_at=? WHERE id=?', [now, id]);
    });
    const selectedProject = toProject(store.all<Record<string, unknown>>('SELECT * FROM projects WHERE id=?', [id])[0]!);
    await startProjectMonitoring(selectedProject).catch((error: unknown) => console.error('Project monitoring failed to start', error instanceof Error ? error.message : error));
    send(response, 200, selectedProject); return;
  }
  const deleteProject = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (deleteProject && method === 'DELETE') {
    const id = decodeURIComponent(deleteProject[1]!);
    const existed = store.all('SELECT id FROM projects WHERE id=?', [id]).length > 0;
    if (!existed) throw new HttpError(404, 'NOT_FOUND', 'Project not found');
    if (store.all("SELECT id FROM tasks WHERE project_id=? AND status IN ('running','in_progress','queued','waiting','assigned')", [id]).length) {
      throw new HttpError(409, 'PROJECT_HAS_ACTIVE_TASKS', 'Finish or cancel active tasks before removing this project');
    }
    await monitorStarts.get(id);
    await monitors.get(id)?.stop(); monitors.delete(id);
    gitWatches.get(id)?.(); gitWatches.delete(id);
    await store.run('DELETE FROM projects WHERE id=?', [id]);
    send(response, 200, { removed: true, filesDeleted: false }); return;
  }
  if (url.pathname === '/api/opencode/status' && method === 'GET') {
    const detected = await openCodeAdapter.discover();
    const detectionInfo = openCodeAdapter.getIntegrationStatus();
    await store.run('INSERT INTO agent_installations (agent_id,executable_path,version,detected_at,supported) VALUES (?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET executable_path=excluded.executable_path,version=excluded.version,detected_at=excluded.detected_at,supported=excluded.supported', ['opencode', detected.executablePath, detectionInfo.version, new Date().toISOString(), detectionInfo.supportedVersion ? 1 : 0]);
    const activeProject = getActiveProject();
    const status = openCodeAdapter.getIntegrationStatus();
    const savedInstallation = store.all<Record<string, unknown>>('SELECT executable_path,version FROM agent_installations WHERE agent_id=?', ['opencode'])[0];
    const latestSession = store.all<Record<string, unknown>>('SELECT * FROM opencode_sessions WHERE project_id=? ORDER BY started_at DESC LIMIT 1', [activeProject?.id ?? ''])[0];
    const processStatus = openCodeAdapter.processStatus;
    const session = latestSession ? toOpenCodeSession(latestSession) : null;
    send(response, 200, {
      installed: status.installed,
      model: configuredOpenCodeModel,
      executablePath: status.executablePath ?? (savedInstallation?.executable_path ? String(savedInstallation.executable_path) : null),
      version: status.version ?? (savedInstallation?.version ? String(savedInstallation.version) : null),
      supportedVersion: status.supportedVersion,
      detectionState: status.installed ? 'detected' : 'not-found',
      connectionStatus: openCodeAdapter.isConnected ? 'connected' : processStatus.lastError ? 'error' : 'disconnected',
      process: processStatus,
      project: activeProject ? { id: activeProject.id, name: activeProject.name, directory: activeProject.directory } : null,
      session: session ? { id: session.id, openCodeSessionId: session.openCodeSessionId, status: session.status, taskId: session.taskId, startedAt: session.startedAt, lastOutput: session.lastOutput } : null,
      lastActivityAt: session?.endedAt ?? session?.startedAt ?? null,
      error: status.error,
    });
    return;
  }
  if (url.pathname === '/api/opencode/connect' && method === 'POST') {
    try { await openCodeAdapter.connect(); }
    catch (error) { throw new HttpError(502, 'OPENCODE_CONNECT_FAILED', error instanceof Error ? error.message : 'OpenCode connection failed'); }
    const detected = await openCodeAdapter.discover();
    const info = openCodeAdapter.getIntegrationStatus();
    await store.run('INSERT INTO agent_installations (agent_id,executable_path,version,detected_at,supported) VALUES (?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET executable_path=excluded.executable_path,version=excluded.version,detected_at=excluded.detected_at,supported=excluded.supported', ['opencode', detected.executablePath, info.version, new Date().toISOString(), info.supportedVersion ? 1 : 0]);
    send(response, 200, openCodeAdapter.getIntegrationStatus()); return;
  }
  if (url.pathname === '/api/opencode/disconnect' && method === 'POST') { await openCodeAdapter.disconnect(); send(response, 200, { connected: false }); return; }
  if (url.pathname === '/api/opencode/session' && method === 'POST') {
    const project = getActiveProject();
    if (!project) throw new HttpError(400, 'NO_ACTIVE_PROJECT', 'Select a project before starting OpenCode');
    const canonical = await requireProjectDirectory(project.directory);
    const body = await readBody(request);
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 160) : `DualForge · ${project.name}`;
    try {
      if (!openCodeAdapter.isConnected) await openCodeAdapter.connect();
      const session = await openCodeAdapter.createSession({ id: project.id, directory: canonical }, title);
      send(response, 201, session); return;
    } catch (error) { throw new HttpError(502, 'OPENCODE_SESSION_FAILED', error instanceof Error ? error.message : 'OpenCode session could not be created'); }
  }
  if (url.pathname === '/api/opencode/task' && method === 'POST') {
    const project = getActiveProject();
    if (!project) throw new HttpError(400, 'NO_ACTIVE_PROJECT', 'Select a project before submitting an OpenCode task');
    const canonical = await requireProjectDirectory(project.directory);
    const body = await readBody(request);
    const instruction = String(body.instruction ?? '').trim();
    if (!instruction || instruction.length > 20000) throw new HttpError(400, 'INVALID_TASK', 'Task instruction must contain 1–20000 characters');
    let sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!openCodeAdapter.isConnected) {
      try { await openCodeAdapter.connect(); }
      catch (error) { throw new HttpError(502, 'OPENCODE_CONNECT_FAILED', error instanceof Error ? error.message : 'OpenCode connection failed'); }
    }
    if (!sessionId) {
      const session = await openCodeAdapter.createSession({ id: project.id, directory: canonical }, instruction.slice(0, 100));
      if (!session) throw new HttpError(502, 'OPENCODE_SESSION_FAILED', 'OpenCode did not return a session');
      sessionId = session.id;
    }
    const ownedSession = openCodeAdapter.getSession(sessionId);
    if (!ownedSession || ownedSession.projectId !== project.id || ownedSession.directory !== canonical) {
      throw new HttpError(403, 'SESSION_PROJECT_MISMATCH', 'OpenCode session does not belong to the active project');
    }
    const task = await taskService.create(project.id, instruction.slice(0, 200), instruction);
    try {
      await openCodeAdapter.submitTask(sessionId, project.id, task.id, canonical, instruction);
      send(response, 202, { task, sessionId }); return;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'OpenCode task could not be submitted';
      await taskService.updateFromAgent(task.id, 'failed', reason);
      throw new HttpError(502, 'OPENCODE_TASK_FAILED', reason);
    }
  }
  if (url.pathname === '/api/opencode/cancel' && method === 'POST') {
    const body = await readBody(request);
    const sessionId = String(body.sessionId ?? '');
    if (!sessionId) throw new HttpError(400, 'INVALID_SESSION', 'Session ID is required');
    const project = getActiveProject();
    const session = openCodeAdapter.getSession(sessionId);
    if (!project || !session || session.projectId !== project.id) throw new HttpError(403, 'SESSION_PROJECT_MISMATCH', 'OpenCode session does not belong to the active project');
    try { await openCodeAdapter.cancelSession(sessionId); }
    catch (error) { throw new HttpError(502, 'OPENCODE_CANCEL_FAILED', error instanceof Error ? error.message : 'OpenCode cancellation failed'); }
    send(response, 200, { cancelled: true }); return;
  }
  if (url.pathname === '/api/opencode/history' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) throw new HttpError(400, 'INVALID_SESSION', 'Session ID is required');
    const project = getActiveProject();
    const session = openCodeAdapter.getSession(sessionId);
    if (!project || !session || session.projectId !== project.id) throw new HttpError(403, 'SESSION_PROJECT_MISMATCH', 'OpenCode session does not belong to the active project');
    try { send(response, 200, await openCodeAdapter.getHistory(sessionId)); return; }
    catch (error) { throw new HttpError(502, 'OPENCODE_HISTORY_FAILED', error instanceof Error ? error.message : 'OpenCode history is unavailable'); }
  }
  if (url.pathname === '/api/freebuff/status' && method === 'GET') {
    const status = await freebuffAdapter.getStatus();
    const capabilities = await freebuffAdapter.inspectCapabilities();
    const descriptor: AgentDescriptor = {
      id: 'freebuff', name: 'Freebuff', integrationType: 'cli', detectionState: status.detectionState,
      connectionStatus: status.connectionStatus, supportLevel: status.supportLevel, executablePath: status.executablePath,
      capabilities: [], available: status.detectionState === 'detected', updatedAt: new Date().toISOString(),
      version: status.version, integrationDetails: status.integrationDetails,
    };
    await persistAgentDescriptor(descriptor);
    await store.run('INSERT INTO agent_installations (agent_id,executable_path,version,detected_at,supported) VALUES (?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET executable_path=excluded.executable_path,version=excluded.version,detected_at=excluded.detected_at,supported=excluded.supported', ['freebuff', status.executablePath, status.version, new Date().toISOString(), 0]);
    send(response, 200, { ...status, activeProject: getActiveProject() ?? null, supportedActions: capabilities.supportedActions, unsupportedOperations: capabilities.unsupportedOperations, explanation: capabilities.explanation });
    return;
  }
  if (url.pathname === '/api/freebuff/capabilities' && method === 'GET') { send(response, 200, await freebuffAdapter.inspectCapabilities()); return; }
  if (url.pathname === '/api/antigravity/status' && method === 'GET') { send(response, 200, await antigravityStatus()); return; }
  if (url.pathname === '/api/antigravity/connect' && method === 'POST') {
    if (!antigravitySettings.enabled) throw new HttpError(409, 'ANTIGRAVITY_DISABLED', 'Enable the Antigravity integration in settings first');
    try { await antigravityAdapter.connect(); }
    catch (error) { throw new HttpError(502, 'ANTIGRAVITY_CONNECT_FAILED', error instanceof Error ? error.message : 'Antigravity connection failed'); }
    antigravitySettings.connected = true;
    await saveAntigravitySettings();
    const version = antigravityAdapter.getVersion();
    await bus.emit('AGENT_CONNECTED', { agentId: 'antigravity', ...(version ? { version } : {}) });
    send(response, 200, await antigravityStatus()); return;
  }
  if (url.pathname === '/api/antigravity/disconnect' && method === 'POST') {
    await antigravityAdapter.disconnect();
    antigravitySettings.connected = false;
    await saveAntigravitySettings();
    await bus.emit('AGENT_DISCONNECTED', { agentId: 'antigravity' });
    await persistAgentDescriptor((await agentManager.discoverAll()).find((agent) => agent.id === 'antigravity')!);
    send(response, 200, await antigravityStatus()); return;
  }
  if (url.pathname === '/api/antigravity/settings' && method === 'PUT') {
    const body = await readBody(request);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new HttpError(400, 'INVALID_ANTIGRAVITY_SETTINGS', 'enabled must be a boolean');
    if (body.model !== undefined && (typeof body.model !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,99}$/i.test(body.model))) throw new HttpError(400, 'INVALID_ANTIGRAVITY_SETTINGS', 'model must be a supported model slug');
    if (body.timeoutMs !== undefined && (!Number.isFinite(Number(body.timeoutMs)) || Number(body.timeoutMs) < 1000 || Number(body.timeoutMs) > 6 * 60 * 60 * 1000)) throw new HttpError(400, 'INVALID_ANTIGRAVITY_SETTINGS', 'timeoutMs must be between 1000 and 21600000');
    if (body.executablePath !== undefined && body.executablePath !== null && (typeof body.executablePath !== 'string' || body.executablePath.length > 1000)) throw new HttpError(400, 'INVALID_ANTIGRAVITY_SETTINGS', 'executablePath must be a path of at most 1000 characters');
    if (typeof body.model === 'string') {
      const known = antigravityAdapter.getModels();
      if (known.length && !known.includes(body.model)) throw new HttpError(400, 'INVALID_ANTIGRAVITY_SETTINGS', `Model is not offered by the installed CLI. Available: ${known.slice(0, 12).join(', ')}`);
    }
    if (body.executablePath !== undefined) {
      if (body.executablePath !== null) {
        try { await access(String(body.executablePath), constants.F_OK); }
        catch { throw new HttpError(400, 'INVALID_ANTIGRAVITY_SETTINGS', 'The executable path does not exist'); }
      }
      antigravitySettings.executablePath = body.executablePath as string | null;
    }
    if (body.enabled !== undefined) antigravitySettings.enabled = body.enabled as boolean;
    if (body.model !== undefined) antigravitySettings.model = String(body.model);
    if (body.timeoutMs !== undefined) antigravitySettings.timeoutMs = Math.trunc(Number(body.timeoutMs));
    if (!antigravitySettings.enabled) { await antigravityAdapter.disconnect(); antigravitySettings.connected = false; }
    antigravityAdapter.updateConfig({ executablePath: antigravitySettings.executablePath, model: antigravitySettings.model, timeoutMs: antigravitySettings.timeoutMs });
    await saveAntigravitySettings();
    await persistAgentDescriptor((await agentManager.discoverAll()).find((agent) => agent.id === 'antigravity')!);
    send(response, 200, await antigravityStatus()); return;
  }
  if (url.pathname === '/api/antigravity/task' && method === 'POST') {
    if (!antigravitySettings.enabled) throw new HttpError(409, 'ANTIGRAVITY_DISABLED', 'Enable the Antigravity integration in settings first');
    const project = getActiveProject();
    if (!project) throw new HttpError(400, 'NO_ACTIVE_PROJECT', 'Select a project before submitting an Antigravity task');
    const canonical = await requireProjectDirectory(project.directory);
    const body = await readBody(request);
    const instruction = String(body.instruction ?? '').trim();
    if (!instruction || instruction.length > 20000) throw new HttpError(400, 'INVALID_TASK', 'Task instruction must contain 1–20000 characters');
    if (!antigravityAdapter.isConnected) {
      try { await antigravityAdapter.connect(); }
      catch (error) { throw new HttpError(502, 'ANTIGRAVITY_CONNECT_FAILED', error instanceof Error ? error.message : 'Antigravity connection failed'); }
      antigravitySettings.connected = true;
      await saveAntigravitySettings();
    }
    const session = await antigravityAdapter.createSession(project.id, canonical);
    const task = await taskService.create(project.id, instruction.slice(0, 200), instruction);
    const prompt = `Project ID: ${project.id}\nTask ID: ${task.id}\nSession ID: ${session.id}\nAuthorized workspace: ${canonical}\nWork only inside the authorized workspace. Do not push to Git.\nTask timeout: ${Math.round(antigravitySettings.timeoutMs / 1000)} seconds\nTask instructions:\n${instruction}`;
    try {
      await antigravityAdapter.submitTask(session.id, task.id, project.id, prompt, { timeoutMs: antigravitySettings.timeoutMs, model: antigravitySettings.model });
      send(response, 202, { task, sessionId: session.id }); return;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Antigravity task could not be submitted';
      await taskService.updateFromAgent(task.id, 'failed', reason);
      throw new HttpError(502, 'ANTIGRAVITY_TASK_FAILED', reason);
    }
  }
  if (url.pathname === '/api/antigravity/cancel' && method === 'POST') {
    const body = await readBody(request);
    const sessionId = String(body.sessionId ?? '');
    if (!sessionId) throw new HttpError(400, 'INVALID_SESSION', 'Session ID is required');
    const project = getActiveProject();
    const session = antigravityAdapter.getSession(sessionId);
    if (!project || !session || session.projectId !== project.id) throw new HttpError(403, 'SESSION_PROJECT_MISMATCH', 'Antigravity session does not belong to the active project');
    try { await antigravityAdapter.cancelSession(sessionId); }
    catch (error) { throw new HttpError(502, 'ANTIGRAVITY_CANCEL_FAILED', error instanceof Error ? error.message : 'Antigravity cancellation failed'); }
    send(response, 200, { cancelled: true }); return;
  }
  if (url.pathname === '/api/agents' && method === 'GET') {
    const discovered = await agentManager.discoverAll();
    const foundExecutables = await discovery.discoverCommands(discovery.listManualRegistrations().map((registration) => registration.command));
    for (const agent of discovered) await persistAgentDescriptor(agent);
    const rows = [...discovered];
    for (const item of foundExecutables) {
      const registration = discovery.listManualRegistrations().find((entry) => entry.command === item.command)!;
      if (registry.get(registration.id)) continue;
      const existing = store.all<Record<string, unknown>>('SELECT connection_status FROM agents WHERE id=?', [registration.id])[0];
      const descriptor: AgentDescriptor = { id: registration.id, name: registration.name, integrationType: 'cli', detectionState: item.detected ? 'detected' : 'not-found', connectionStatus: (existing?.connection_status as AgentDescriptor['connectionStatus'] | undefined) ?? 'disconnected', supportLevel: 'unsupported', executablePath: item.executablePath, capabilities: [], available: item.detected, updatedAt: new Date().toISOString() };
      await persistAgentDescriptor(descriptor);
      await store.run('UPDATE agents SET command=? WHERE id=?', [registration.command, descriptor.id]);
      rows.push(descriptor);
    }
    send(response, 200, rows); return;
  }
  if (url.pathname === '/api/agents/manual' && method === 'POST') {
    const body = await readBody(request);
    const executablePaths = Array.isArray(body.executablePaths) ? body.executablePaths.map(String) : undefined;
    const agentId = String(body.id ?? '');
    if (store.all('SELECT id FROM agents WHERE id=?', [agentId]).length) throw new HttpError(409, 'AGENT_EXISTS', 'An agent with this ID is already registered');
    try { discovery.registerManually({ id: agentId, name: String(body.name ?? ''), command: String(body.command ?? ''), ...(executablePaths ? { executablePaths } : {}) }); }
    catch (error) { throw new HttpError(400, 'INVALID_AGENT', error instanceof Error ? error.message : 'Invalid registration'); }
    const registration = discovery.listManualRegistrations().at(-1)!;
    const [result] = await discovery.discoverCommands([registration.command]);
    const descriptor: AgentDescriptor = { id: registration.id, name: registration.name, integrationType: 'cli', detectionState: result?.detected ? 'detected' : 'not-found', connectionStatus: 'disconnected', supportLevel: 'unsupported', executablePath: result?.executablePath ?? null, capabilities: [], available: result?.detected ?? false, updatedAt: new Date().toISOString() };
    await store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,command,capabilities,available,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [descriptor.id, descriptor.name, descriptor.integrationType, descriptor.detectionState, descriptor.connectionStatus, descriptor.supportLevel, descriptor.executablePath, registration.command, '[]', descriptor.available ? 1 : 0, descriptor.updatedAt]);
    await bus.emit('AGENT_DISCOVERED', { agentId: descriptor.id, name: descriptor.name });
    send(response, 201, descriptor); return;
  }
  const agentAction = url.pathname.match(/^\/api\/agents\/([^/]+)\/(connect|disconnect|start)$/);
  if (agentAction && method === 'POST') {
    const agentId = decodeURIComponent(agentAction[1]!); const adapter = registry.get(agentId);
    if (!adapter) throw new HttpError(409, 'NO_CONTROL_ADAPTER', 'This detected integration has no control adapter');
    if (agentId === 'freebuff') throw new HttpError(409, 'AGENT_CAPABILITY_UNSUPPORTED', freebuffAdapter.integrationDetails);
    const action = agentAction[2];
    if (action === 'connect') {
      await adapter.connect();
      if (agentId === 'antigravity') { antigravitySettings.connected = true; await saveAntigravitySettings(); }
      await bus.emit('AGENT_CONNECTED', { agentId }); send(response, 200, { connected: true }); return;
    }
    if (action === 'disconnect') {
      await adapter.disconnect();
      if (agentId === 'antigravity') { antigravitySettings.connected = false; await saveAntigravitySettings(); }
      await bus.emit('AGENT_DISCONNECTED', { agentId }); send(response, 200, { connected: false }); return;
    }
    const project = getActiveProject(); if (!project) throw new HttpError(400, 'NO_ACTIVE_PROJECT', 'Select an active project first');
    if (!adapter.isConnected) throw new HttpError(409, 'AGENT_DISCONNECTED', 'Connect the agent first');
    if (adapter === openCodeAdapter) {
      send(response, 201, await openCodeAdapter.createSession(project, project.name)); return;
    }
    if (adapter === codexAdapter) {
      const codexSession = await codexAdapter.createSession(project.id, project.directory);
      send(response, 201, codexSession); return;
    }
    await persistAgentDescriptor((await agentManager.discoverAll()).find((agent) => agent.id === agentId)!);
    const adapterSession = await adapter.startSession(project.directory);
    const session = { ...adapterSession, projectId: project.id };
    await store.run('INSERT INTO agent_sessions (id,agent_id,project_id,status,started_at,ended_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,ended_at=excluded.ended_at', [session.id, agentId, project.id, session.status, session.startedAt, session.endedAt]);
    await bus.emit('AGENT_STARTED', { agentId, sessionId: session.id }); send(response, 201, session); return;
  }
  if (url.pathname === '/api/events' && method === 'GET') {
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? 100 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new HttpError(400, 'INVALID_LIMIT', 'Event limit must be an integer from 1 to 500');
    const events = store.all<Record<string, unknown>>('SELECT * FROM events ORDER BY timestamp DESC LIMIT ?', [limit]).map((row) => ({ id: row.id, type: row.type, payload: safeJsonValue(row.payload), timestamp: row.timestamp }));
    send(response, 200, events); return;
  }
  if (url.pathname === '/api/supervisor/health' && method === 'GET') { send(response, 200, await supervisor.health()); return; }
  if (url.pathname === '/api/supervisor/status' && method === 'GET') {
    send(response, 200, { emergencyStopped: supervisorEngine.isEmergencyStopped, limits: supervisorEngine.limits }); return;
  }
  if (url.pathname === '/api/supervisor/emergency-stop' && method === 'POST') { send(response, 200, await supervisorEngine.emergencyStop()); supervisorEngine.close(); return; }
  if (url.pathname === '/api/supervisor/emergency-stop/clear' && method === 'POST') { send(response, 200, supervisorEngine.clearEmergencyStop()); return; }
  if (url.pathname === '/api/supervisor/runs' && method === 'GET') {
    const project = getActiveProject();
    if (!project) throw new HttpError(400, 'NO_ACTIVE_PROJECT', 'Select a project first');
    send(response, 200, supervisorEngine.listRuns(project.id)); return;
  }
  if (url.pathname === '/api/supervisor/runs' && method === 'POST') {
    const project = getActiveProject();
    if (!project) throw new HttpError(400, 'NO_ACTIVE_PROJECT', 'Select a project first');
    await requireProjectDirectory(project.directory);
    const body = await readBody(request);
    try { send(response, 201, await supervisorEngine.createRun({
      objective: String(body.objective ?? ''), mode: String(body.mode ?? 'semi-autonomous'), autonomousApproved: body.autonomousApproved === true,
      collaborationPolicy: body.collaborationPolicy === undefined ? undefined : String(body.collaborationPolicy),
      selectedAgentId: typeof body.selectedAgentId === 'string' ? body.selectedAgentId : undefined,
      maxConcurrency: body.maxConcurrency === undefined ? undefined : Number(body.maxConcurrency),
    }, project)); }
    catch (error) {
      if (error instanceof Error && /emergency|1–10000|requires explicit approval|concurrency must|SINGLE_AGENT|collaboration policy|No authenticated|selected agent/i.test(error.message)) throw new HttpError(409, 'RUN_REJECTED', error.message);
      throw new HttpError(502, 'SUPERVISOR_PLANNING_FAILED', error instanceof Error ? error.message : 'Planning failed');
    }
    return;
  }
  const supervisorRun = url.pathname.match(/^\/api\/supervisor\/runs\/([^/]+)$/);
  if (supervisorRun && method === 'GET') {
    const runId = decodeURIComponent(supervisorRun[1]!);
    const detail = supervisorEngine.getRunDetail(runId);
    if (detail.project_id !== getActiveProject()?.id) throw new HttpError(404, 'RUN_NOT_FOUND', 'Run does not belong to the active project');
    send(response, 200, detail); return;
  }
  const supervisorRunAction = url.pathname.match(/^\/api\/supervisor\/runs\/([^/]+)\/(approve|pause|resume|cancel)$/);
  if (supervisorRunAction && method === 'POST') {
    const runId = decodeURIComponent(supervisorRunAction[1]!);
    const action = supervisorRunAction[2];
    const run = supervisorEngine.getRun(runId);
    if (!run || run.project_id !== getActiveProject()?.id) throw new HttpError(404, 'RUN_NOT_FOUND', 'Run does not belong to the active project');
    try {
      const detail = action === 'approve' ? await supervisorEngine.approveRun(runId)
        : action === 'pause' ? await supervisorEngine.pauseRun(runId)
          : action === 'resume' ? await supervisorEngine.resumeRun(runId)
            : await supervisorEngine.cancelRun(runId);
      send(response, 200, detail);
    } catch (error) {
      if (error instanceof Error && /awaiting approval|emergency|cannot|not found|paused/i.test(error.message)) throw new HttpError(409, 'RUN_ACTION_REJECTED', error.message);
      throw error;
    }
    return;
  }
  if (url.pathname === '/api/supervisor/settings' && method === 'GET') { send(response, 200, supervisor.getSettings()); return; }
  if (url.pathname === '/api/supervisor/settings' && method === 'PUT') {
    const body = await readBody(request); const settings: SupervisorSettings = { provider: 'ollama', endpoint: String(body.endpoint ?? ''), model: String(body.model ?? '') };
    try { supervisor.updateSettings(settings); }
    catch (error) { throw new HttpError(400, 'INVALID_SUPERVISOR_SETTINGS', error instanceof Error ? error.message : 'Supervisor settings are invalid'); }
    const saved = supervisor.getSettings();
    await store.run('UPDATE supervisor_settings SET endpoint=?,model=? WHERE id=1', [saved.endpoint, saved.model]);
    send(response, 200, saved); return;
  }
  if (url.pathname === '/api/supervisor/chat' && method === 'POST') {
    const body = await readBody(request); const message = String(body.message ?? '').trim();
    if (!message || message.length > 20000) throw new HttpError(400, 'INVALID_MESSAGE', 'Message must contain 1–20000 characters');
    await bus.emit('SUPERVISOR_MESSAGE', { role: 'user', content: message });
    try {
      const result = await supervisor.chat({ message });
      await bus.emit('SUPERVISOR_MESSAGE', { role: 'assistant', content: result.content });
      send(response, 200, result);
    } catch (error) {
      throw new HttpError(502, 'SUPERVISOR_UNAVAILABLE', error instanceof Error ? error.message : 'Supervisor request failed');
    }
    return;
  }
  if (url.pathname === '/api/supervisor/recommendation' && method === 'POST') {
    const body = await readBody(request);
    const requestedProject = typeof body.projectId === 'string' ? body.projectId : null;
    const projectRow = requestedProject
      ? store.all<Record<string, unknown>>('SELECT * FROM projects WHERE id=?', [requestedProject])[0]
      : getActiveProject();
    if (!projectRow) throw new HttpError(400, 'NO_ACTIVE_PROJECT', 'Select a project before asking for a Supervisor observation');
    const project = 'directory' in projectRow && 'isActive' in projectRow ? projectRow as Project : toProject(projectRow as Record<string, unknown>);
    const taskRows = taskCoordinator.listTasks(project.id);
    const agents = store.all<{ id: string; name: string; connection_status: string; support_level: string }>('SELECT id,name,connection_status,support_level FROM agents ORDER BY name');
    const changeRows = store.all<{ path: string; change_type: string; source: string }>('SELECT path,change_type,source FROM change_records WHERE project_id=? ORDER BY detected_at DESC LIMIT 40', [project.id]);
    const conflictRows = store.all<{ summary: string; path: string | null }>('SELECT summary,path FROM conflict_records WHERE project_id=? AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 10', [project.id]);
    const eventRows = store.all<{ type: string; payload: string; timestamp: string }>('SELECT type,payload,timestamp FROM events ORDER BY timestamp DESC LIMIT 60');
    const projectEvents = eventRows.flatMap((event) => {
      try {
        const payload = JSON.parse(event.payload) as Record<string, unknown>;
        if (payload.projectId !== project.id) return [];
        return [{ type: event.type, summary: String(payload.output ?? payload.message ?? payload.path ?? payload.summary ?? payload.status ?? '').slice(0, 400), timestamp: event.timestamp }];
      } catch { return []; }
    });
    const context = supervisorContextEngine.build({
      project: { id: project.id, name: project.name },
      agents: agents.map((agent) => ({ id: agent.id, name: agent.name, status: `${agent.connection_status} · ${agent.support_level}` })),
      tasks: taskRows.map((task) => ({ id: task.id, title: task.title, status: task.status, agentId: task.assignedAgentId, ...(task.error ? { error: task.error } : {}) })),
      changes: changeRows.map((change) => ({ path: change.path, type: change.change_type, source: change.source })),
      conflicts: conflictRows,
      events: projectEvents,
    });
    try {
      const observation = await supervisor.observe(context);
      await bus.emit('SUPERVISOR_MESSAGE', { role: 'assistant', content: JSON.stringify(observation) });
      send(response, 200, observation);
    } catch (error) {
      throw new HttpError(502, 'SUPERVISOR_UNAVAILABLE', error instanceof Error ? error.message : 'Supervisor observation failed');
    }
    return;
  }
  if (url.pathname === '/api/git/status' && method === 'GET') {
    const project = getActiveProject(); if (!project) { send(response, 400, { error: 'Select an active project first', code: 'NO_ACTIVE_PROJECT' }); return; }
    send(response, 200, await gitMonitor.status(project.directory)); return;
  }
  if (url.pathname === '/api/git/diff' && method === 'GET') {
    const project = getActiveProject(); if (!project) { send(response, 400, { error: 'Select an active project first', code: 'NO_ACTIVE_PROJECT' }); return; }
    send(response, 200, { diff: await gitMonitor.diff(project.directory) }); return;
  }
  if (url.pathname === '/api/monitoring/filesystem' && method === 'POST') {
    const project = getActiveProject(); if (!project) { send(response, 400, { error: 'Select an active project first', code: 'NO_ACTIVE_PROJECT' }); return; }
    await requireProjectDirectory(project.directory);
    await startProjectMonitoring(project);
    send(response, 200, { watching: true, gitWatching: true }); return;
  }
  if (url.pathname === '/api/monitoring/filesystem' && method === 'DELETE') {
    const project = getActiveProject(); if (!project) { send(response, 400, { error: 'Select an active project first', code: 'NO_ACTIVE_PROJECT' }); return; }
    await monitorStarts.get(project.id);
    await monitors.get(project.id)?.stop(); monitors.delete(project.id);
    gitWatches.get(project.id)?.(); gitWatches.delete(project.id);
    send(response, 200, { watching: false, gitWatching: false }); return;
  }
  const resolveConflict = url.pathname.match(/^\/api\/coordination\/conflicts\/([^/]+)\/acknowledge$/);
  if (resolveConflict && method === 'POST') {
    const conflictId = decodeURIComponent(resolveConflict[1]!);
    const conflict = store.all<{ project_id: string; resolved_at: string | null }>('SELECT project_id,resolved_at FROM conflict_records WHERE id=?', [conflictId])[0];
    if (!conflict) throw new HttpError(404, 'NOT_FOUND', 'Conflict record not found');
    if (!conflict.resolved_at) {
      await store.run('UPDATE conflict_records SET resolved_at=? WHERE id=?', [new Date().toISOString(), conflictId]);
      await bus.emit('CONFLICT_RESOLVED', { conflictId, projectId: conflict.project_id });
      await taskCoordinator.schedule();
    }
    send(response, 200, { acknowledged: true, conflictId }); return;
  }
  if (url.pathname === '/api/coordination/overview' && method === 'GET') {
    const projectId = url.searchParams.get('projectId') ?? undefined;
    const agentRows = store.all<Record<string, unknown>>('SELECT * FROM agents ORDER BY name');
    const agents = agentRows.map((row) => ({
      id: String(row.id), name: String(row.name), integrationType: String(row.integration_type),
      detectionState: String(row.detection_state), connectionStatus: String(row.connection_status), supportLevel: String(row.support_level),
      executablePath: row.executable_path ? String(row.executable_path) : null,
      capabilities: safeJsonArray(row.capabilities), available: Number(row.available) === 1, updatedAt: String(row.updated_at),
      ...(row.id === 'freebuff' ? { integrationDetails: freebuffAdapter.integrationDetails } : {}),
    }));
    const changes = store.all<Record<string, unknown>>(`SELECT * FROM change_records ${projectId ? 'WHERE project_id=?' : ''} ORDER BY detected_at DESC LIMIT 100`, projectId ? [projectId] : []);
    const conflicts = store.all<Record<string, unknown>>(`SELECT * FROM conflict_records ${projectId ? 'WHERE project_id=?' : ''} ORDER BY created_at DESC LIMIT 100`, projectId ? [projectId] : []);
    const messages = store.all<Record<string, unknown>>(`SELECT * FROM collaboration_messages ${projectId ? 'WHERE project_id=?' : ''} ORDER BY timestamp DESC LIMIT 100`, projectId ? [projectId] : []).map((row) => ({ ...row, artifact_references: safeJsonArray(row.artifact_references) }));
    send(response, 200, { project: getActiveProject() ?? null, agents, tasks: taskCoordinator.listTasks(projectId), changes, conflicts, messages, maxConcurrency: taskCoordinator.concurrencyLimit });
    return;
  }
  const reviewRequest = url.pathname.match(/^\/api\/coordination\/tasks\/([^/]+)\/review$/);
  if (reviewRequest && method === 'POST') {
    const taskId = decodeURIComponent(reviewRequest[1]!);
    const original = taskCoordinator.getTask(taskId);
    if (!original || original.status !== 'completed') throw new HttpError(409, 'TASK_NOT_REVIEWABLE', 'Only completed tasks can be reviewed');
    const worktree = store.all<{ directory: string }>('SELECT directory FROM worktree_metadata WHERE task_id=?', [taskId])[0];
    if (!worktree) throw new HttpError(409, 'REVIEW_ARTIFACT_UNAVAILABLE', 'A Git worktree diff is required for cross-agent review');
    const body = await readBody(request);
    const candidates = (await agentManager.discoverAll()).filter((agent) => agent.id !== original.assignedAgentId && agent.supportLevel === 'supported' && agent.available && agent.capabilities.includes('task-submission'));
    const reviewerId = typeof body.agentId === 'string' ? body.agentId : candidates[0]?.id;
    if (!reviewerId || !candidates.some((agent) => agent.id === reviewerId)) throw new HttpError(409, 'REVIEWER_UNAVAILABLE', 'No other authenticated coding agent is available for review');
    const artifact = await worktreeManager.reviewArtifact(worktree.directory);
    if (!artifact.files.length) throw new HttpError(409, 'REVIEW_ARTIFACT_EMPTY', 'The task worktree has no file changes to review');
    const review = await taskCoordinator.createAssignedTask({
      projectId: original.projectId, agentId: reviewerId, title: `Review: ${original.title}`,
      description: `Review the completed work from ${original.assignedAgentId}. Report concrete defects and suggested corrections. Do not modify files.\n\nChanged files:\n${artifact.files.join('\n')}\n\nDiff artifact:\n${artifact.diff || '(No tracked diff available)'}`,
      dependencies: [taskId], executionMode: 'parallel', idempotencyKey: `review:${taskId}:${reviewerId}`,
    });
    await store.run('INSERT INTO collaboration_messages (id,source_agent_id,destination_agent_id,project_id,task_id,timestamp,type,summary,artifact_references,correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [randomUUID(), original.assignedAgentId, reviewerId, original.projectId, taskId, new Date().toISOString(), 'REVIEW_REQUESTED', `Review requested from ${reviewerId} for task ${taskId}.`, JSON.stringify([`worktree:${worktree.directory}`, ...artifact.files]), taskId]);
    await bus.emit('COLLABORATION_MESSAGE', { id: randomUUID(), projectId: original.projectId, taskId, sourceAgentId: original.assignedAgentId, destinationAgentId: reviewerId, timestamp: new Date().toISOString(), type: 'REVIEW_REQUESTED', summary: `Review requested from ${reviewerId}.`, artifactReferences: artifact.files, correlationId: taskId });
    send(response, 202, { task: review, artifactFiles: artifact.files }); return;
  }
  const correctionRequest = url.pathname.match(/^\/api\/coordination\/tasks\/([^/]+)\/correction$/);
  if (correctionRequest && method === 'POST') {
    const taskId = decodeURIComponent(correctionRequest[1]!);
    const original = taskCoordinator.getTask(taskId);
    if (!original || original.status !== 'completed') throw new HttpError(409, 'TASK_NOT_CORRECTABLE', 'Only completed tasks can receive a correction task');
    if (!original.assignedAgentId) throw new HttpError(409, 'TASK_AGENT_MISSING', 'The original task has no assigned coding agent');
    const body = await readBody(request);
    const instructions = String(body.instructions ?? '').trim();
    if (!instructions || instructions.length > 20000) throw new HttpError(400, 'INVALID_CORRECTION', 'Correction instructions must contain 1–20000 characters');
    const correction = await taskCoordinator.createAssignedTask({ projectId: original.projectId, agentId: original.assignedAgentId, title: `Correction: ${original.title}`, description: instructions, dependencies: [taskId], executionMode: 'parallel', idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : `correction:${taskId}:${randomUUID()}` });
    await store.run('INSERT INTO collaboration_messages (id,source_agent_id,destination_agent_id,project_id,task_id,timestamp,type,summary,artifact_references,correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [randomUUID(), typeof body.sourceAgentId === 'string' ? body.sourceAgentId : null, original.assignedAgentId, original.projectId, taskId, new Date().toISOString(), 'CORRECTION_REQUESTED', instructions.slice(0, 2000), JSON.stringify([`task:${correction.id}`]), taskId]);
    send(response, 202, { task: correction }); return;
  }
  const workspaceInspection = url.pathname.match(/^\/api\/coordination\/tasks\/([^/]+)\/workspace$/);
  if (workspaceInspection && method === 'GET') {
    const taskId = decodeURIComponent(workspaceInspection[1]!);
    const metadata = store.all<Record<string, unknown>>('SELECT * FROM worktree_metadata WHERE task_id=?', [taskId])[0];
    if (!metadata) throw new HttpError(404, 'WORKTREE_NOT_FOUND', 'Task has no isolated Git worktree');
    const artifact = await worktreeManager.reviewArtifact(String(metadata.directory));
    send(response, 200, { worktree: metadata, files: artifact.files, diff: artifact.diff }); return;
  }
  const workspaceIntegration = url.pathname.match(/^\/api\/coordination\/tasks\/([^/]+)\/workspace\/integrate$/);
  if (workspaceIntegration && method === 'POST') {
    const taskId = decodeURIComponent(workspaceIntegration[1]!);
    const task = taskCoordinator.getTask(taskId);
    if (!task || task.status !== 'completed') throw new HttpError(409, 'TASK_NOT_INTEGRABLE', 'Only completed tasks can be integrated');
    const review = store.all<{ id: string }>("SELECT id FROM collaboration_messages WHERE task_id=? AND type='REVIEW_COMPLETED' ORDER BY timestamp DESC LIMIT 1", [taskId])[0];
    if (!review) throw new HttpError(409, 'REVIEW_REQUIRED', 'A completed cross-agent review is required before integration');
    const metadata = store.all<{ directory: string }>('SELECT directory FROM worktree_metadata WHERE task_id=?', [taskId])[0];
    const project = store.all<{ directory: string }>('SELECT directory FROM projects WHERE id=?', [task.projectId])[0];
    if (!metadata || !project) throw new HttpError(404, 'WORKTREE_NOT_FOUND', 'Task worktree or project is unavailable');
    try {
      const result = await worktreeManager.integrate(metadata.directory, project.directory);
      await store.run("UPDATE worktree_metadata SET status='integrated',last_inspected_at=? WHERE task_id=?", [new Date().toISOString(), taskId]);
      const timestamp = new Date().toISOString();
      const summary = `Reviewed changes were staged in the canonical ${result.targetBranch} worktree.`;
      const messageId = randomUUID();
      await store.run('INSERT INTO collaboration_messages (id,source_agent_id,destination_agent_id,project_id,task_id,timestamp,type,summary,artifact_references,correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [messageId, null, null, task.projectId, taskId, timestamp, 'TASK_PROGRESS', summary, JSON.stringify(result.files), taskId]);
      await bus.emit('COLLABORATION_MESSAGE', { id: messageId, projectId: task.projectId, taskId, sourceAgentId: null, destinationAgentId: null, timestamp, type: 'TASK_PROGRESS', summary, artifactReferences: result.files, correlationId: taskId });
      send(response, 200, result); return;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Worktree integration failed';
      await taskCoordinator.recordConflict(task.projectId, null, message, 'concurrent-change');
      throw new HttpError(409, 'WORKTREE_INTEGRATION_CONFLICT', message);
    }
  }
  if (url.pathname === '/api/coordination/tasks' && method === 'POST') {
    const body = await readBody(request);
    for (const agent of await agentManager.discoverAll()) await persistAgentDescriptor(agent);
    const dependencies = Array.isArray(body.dependencies) ? body.dependencies.map((value) => String(value)) : [];
    const executionMode = body.executionMode === 'parallel' || body.executionMode === 'dependency-aware' ? body.executionMode : body.executionMode === 'sequential' || body.executionMode === undefined ? 'sequential' : String(body.executionMode);
    try {
      const task = await taskCoordinator.createAssignedTask({
        projectId: String(body.projectId ?? ''), title: String(body.title ?? ''), description: String(body.description ?? ''),
        agentId: String(body.agentId ?? ''), dependencies, priority: body.priority === undefined ? 0 : Number(body.priority),
        executionMode: executionMode as 'sequential' | 'parallel' | 'dependency-aware', ...(typeof body.idempotencyKey === 'string' ? { idempotencyKey: body.idempotencyKey } : {}),
      });
      send(response, task.status === 'running' || task.status === 'in_progress' ? 202 : 201, task);
    } catch (error) {
      if (error instanceof Error && /not found|not been discovered|must|cannot exceed|is required|up to 50/i.test(error.message)) throw new HttpError(400, 'INVALID_COORDINATION_TASK', error.message);
      throw error;
    }
    return;
  }
  const cancelCoordinationTask = url.pathname.match(/^\/api\/coordination\/tasks\/([^/]+)\/cancel$/);
  if (cancelCoordinationTask && method === 'POST') {
    const taskId = decodeURIComponent(cancelCoordinationTask[1]!);
    try { send(response, 200, await taskCoordinator.cancelTask(taskId)); }
    catch (error) {
      if (error instanceof Error && error.message === 'Task not found') throw new HttpError(404, 'NOT_FOUND', 'Task not found');
      if (error instanceof Error && error.message.includes('cancellable')) throw new HttpError(409, 'CANCELLATION_UNAVAILABLE', error.message);
      throw error;
    }
    return;
  }
  const coordinationOutput = url.pathname.match(/^\/api\/coordination\/tasks\/([^/]+)\/output$/);
  if (coordinationOutput && method === 'GET') {
    const taskId = decodeURIComponent(coordinationOutput[1]!);
    const task = taskCoordinator.getTask(taskId);
    if (!task) throw new HttpError(404, 'NOT_FOUND', 'Task not found');
    const eventRows = store.all<{ id: string; type: string; payload: string; timestamp: string }>("SELECT id,type,payload,timestamp FROM events WHERE type IN ('AGENT_OUTPUT','AGENT_ERROR','TASK_UPDATED') ORDER BY timestamp DESC LIMIT 500");
    const output = eventRows.map((row) => ({ id: row.id, type: row.type, payload: safeJsonValue(row.payload), timestamp: row.timestamp })).filter((event) => event.payload.taskId === taskId).reverse();
    send(response, 200, output); return;
  }
  if (url.pathname === '/api/tasks' && method === 'GET') { send(response, 200, store.all('SELECT * FROM tasks ORDER BY created_at DESC')); return; }
  if (url.pathname === '/api/tasks' && method === 'POST') {
    const body = await readBody(request);
    if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'INVALID_TASK', 'Task title is required');
    if (typeof body.projectId !== 'string' || !store.all('SELECT id FROM projects WHERE id=?', [body.projectId]).length) throw new HttpError(404, 'NOT_FOUND', 'Project not found');
    const task = await taskService.create(body.projectId, body.title, typeof body.description === 'string' ? body.description : '');
    send(response, 201, task); return;
  }
  const taskStatus = url.pathname.match(/^\/api\/tasks\/([^/]+)\/status$/);
  if (taskStatus && method === 'PUT') {
    const body = await readBody(request);
    const status = String(body.status ?? '') as TaskStatus;
    const taskId = decodeURIComponent(taskStatus[1]!);
    try { await taskService.updateStatus(taskId, status); }
    catch (error) {
      if (error instanceof Error && error.message === 'Task not found') throw new HttpError(404, 'NOT_FOUND', 'Task not found');
      if (error instanceof Error && error.message === 'Invalid task status') throw new HttpError(400, 'INVALID_TASK_STATUS', 'Invalid task status');
      if (error instanceof Error && error.message.startsWith('Invalid task transition')) throw new HttpError(409, 'INVALID_TASK_TRANSITION', error.message);
      throw error;
    }
    const updated = store.all<Record<string, unknown>>('SELECT * FROM tasks WHERE id=?', [taskId])[0];
    send(response, 200, updated); return;
  }
  send(response, 404, { error: 'Route not found', code: 'NOT_FOUND' });
}

const allowedOrigins = new Set(['http://127.0.0.1:5173', 'http://localhost:5173', 'http://tauri.localhost', 'tauri://localhost', 'https://tauri.localhost']);
const server = createServer((request, response) => {
  const origin = request.headers.origin;
  if (origin && !allowedOrigins.has(origin)) { send(response, 403, { error: 'Origin is not allowed', code: 'FORBIDDEN' }); return; }
  if (origin) response.setHeader('access-control-allow-origin', origin);
  if (request.method === 'OPTIONS') { send(response, 204, {}); return; }
  void api(request, response).catch((error: unknown) => {
    if (error instanceof HttpError) { send(response, error.statusCode, { error: error.message, code: error.code }); return; }
    if (error instanceof SyntaxError) { send(response, 400, { error: 'Request body is not valid JSON', code: 'INVALID_JSON' }); return; }
    if (error instanceof Error && error.message === 'Request body is too large') { send(response, 413, { error: 'Request body is too large', code: 'BODY_TOO_LARGE' }); return; }
    console.error('Unhandled API failure', error);
    send(response, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
  });
});
const websocket = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
server.on('upgrade', (request, socket, head) => {
  let url: URL;
  try { url = new URL(request.url ?? '/', baseUrl); } catch { socket.destroy(); return; }
  const origin = request.headers.origin;
  const websocketAuthorization = request.headers.authorization ?? (url.searchParams.get('token') ? `Bearer ${url.searchParams.get('token')}` : undefined);
  if (url.pathname !== '/events' || (origin && !allowedOrigins.has(origin)) || !isAuthorized(websocketAuthorization)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  websocket.handleUpgrade(request, socket, head, (client) => websocket.emit('connection', client, request));
});
websocket.on('connection', (socket) => {
  clients.add(socket);
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
});

server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.on('error', (error) => {
  console.error('Backend server failed', error.message);
  void shutdown().finally(() => process.exit(1));
});
server.listen(port, host, () => console.log(`DualForge backend listening on http://${host}:${port}`));

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const failures: unknown[] = [];
  for (const monitor of monitors.values()) {
    try { await monitor.stop(); } catch (error) { failures.push(error); }
  }
  monitors.clear();
  for (const stop of gitWatches.values()) stop();
  gitWatches.clear();
  try { await openCodeAdapter.stop(); } catch (error) { failures.push(error); }
  try { supervisorEngine.close(); } catch (error) { failures.push(error); }
  try { await taskCoordinator.waitForIdle(); } catch (error) { failures.push(error); }
  for (const client of clients) client.close(1001, 'Server shutting down');
  try { await new Promise<void>((resolve) => websocket.close(() => server.close(() => resolve()))); }
  catch (error) { failures.push(error); }
  try { await store.close(); } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, 'Backend shutdown was incomplete');
}
process.once('SIGINT', () => { void shutdown().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); }); });
process.once('SIGTERM', () => { void shutdown().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); }); });
