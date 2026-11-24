import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const enabled = process.env.DUALFORGE_API_TEST === '1';
const collaborationEnabled = process.env.DUALFORGE_COLLABORATION_TEST === '1';
const describeApi = enabled ? describe : describe.skip;
let child: ChildProcess | undefined;
let baseUrl = '';
let apiToken = '';
let projectDirectory = '';
let dataDirectory = '';
let createdProjectId = '';
let backendPort = 0;
const shutdownToken = randomUUID();
const backendRoot = process.cwd();

function launchBackend(): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'backend/src/index.ts'], {
    cwd: backendRoot,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(backendPort), DUALFORGE_DATA_DIR: dataDirectory, DUALFORGE_DESKTOP_SHUTDOWN_TOKEN: shutdownToken, OLLAMA_URL: 'http://127.0.0.1:11434', OLLAMA_MODEL: 'gemma3:1b' },
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function bootstrapToken(): Promise<string> {
  const bootstrap = await fetch(`${baseUrl}/api/bootstrap`, { headers: { origin: 'http://127.0.0.1:5173' } });
  if (!bootstrap.ok) throw new Error(`Backend bootstrap failed with ${bootstrap.status}`);
  return (await bootstrap.json() as { token: string }).token;
}

async function findPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new Error('Could not allocate test port')); return; }
      server.close(() => resolve(address.port));
    });
  });
}

async function request<T>(route: string, options: RequestInit = {}, token = apiToken): Promise<{ status: number; body: T }> {
  const response = await fetch(`${baseUrl}/api${route}`, {
    ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...options.headers },
  });
  const body = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  return { status: response.status, body: body as T };
}

async function waitForHealth(timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`Backend exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch { /* Backend is still starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Backend did not become ready');
}

async function stopChild(process: ChildProcess | undefined): Promise<void> {
  if (!process || process.exitCode !== null) return;
  process.kill('SIGTERM');
  await Promise.race([new Promise<void>((resolve) => process.once('exit', () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
  if (process.exitCode === null) process.kill('SIGKILL');
}

async function shutdownBackend(): Promise<void> {
  if (!child || child.exitCode !== null) return;
  try {
    await fetch(`${baseUrl}/api/desktop/shutdown`, { method: 'POST', headers: { 'x-dualforge-shutdown': shutdownToken }, signal: AbortSignal.timeout(2000) });
  } catch { /* Fall back to the owned backend process below. */ }
  const ownedBackend = child;
  await Promise.race([new Promise<void>((resolve) => ownedBackend.once('exit', () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 10000))]);
  if (ownedBackend.exitCode === null) await stopChild(ownedBackend);
}

describeApi('Backend HTTP and WebSocket integration', () => {
  beforeAll(async () => {
    const root = process.cwd();
    dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-api-data-'));
    projectDirectory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-api-project-'));
    await writeFile(path.join(projectDirectory, 'source.txt'), 'start\n');
    const initialized = spawnSync('git', ['init', projectDirectory], { windowsHide: true, timeout: 10000 });
    if (initialized.status !== 0) throw new Error(initialized.stderr.toString() || 'Could not initialize temporary Git project');
    spawnSync('git', ['-C', projectDirectory, 'add', 'source.txt'], { windowsHide: true, timeout: 10000 });
    const committed = spawnSync('git', ['-C', projectDirectory, '-c', 'user.name=DualForge Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'initial'], { windowsHide: true, timeout: 10000 });
    if (committed.status !== 0) throw new Error(committed.stderr.toString() || 'Could not commit temporary Git project');
    backendPort = await findPort();
    baseUrl = `http://127.0.0.1:${backendPort}`;
    child = launchBackend();
    await waitForHealth();
    apiToken = await bootstrapToken();
  }, 90000);

  afterAll(async () => {
    await shutdownBackend();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(projectDirectory, { recursive: true, force: true });
  });

  it('protects privileged routes and WebSocket upgrades', async () => {
    expect((await request('/tasks', { method: 'POST', body: JSON.stringify({ title: '' }) })).status).toBe(400);
    expect((await request('/tasks', { method: 'POST', body: JSON.stringify({ title: 'Bad project', projectId: 'missing' }) })).status).toBe(404);
    expect((await request('/agents/manual', { method: 'POST', body: JSON.stringify({ id: 'invalid id', name: 'Invalid', command: 'bad;command' }) })).status).toBe(400);
    expect((await request('/projects', {}, '')).status).toBe(401);
    expect((await request('/projects', {}, 'invalid')).status).toBe(401);
    const wrongOrigin = await fetch(`${baseUrl}/api/bootstrap`, { headers: { origin: 'https://untrusted.invalid' } });
    expect(wrongOrigin.status).toBe(403);
    const deniedSocket = new WebSocket(`ws://127.0.0.1:${new URL(baseUrl).port}/events`, { headers: { origin: 'http://127.0.0.1:5173' } });
    const socketStatus = await new Promise<number>((resolve) => {
      deniedSocket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      deniedSocket.once('open', () => resolve(101));
      deniedSocket.once('error', () => resolve(0));
    });
    expect(socketStatus).toBe(401);
  });

  it('reports actual OpenCode discovery and does not claim unsupported adapters are controllable', async () => {
    const [status, agents] = await Promise.all([
      request<{ installed: boolean; executablePath: string | null; version: string | null; model: string; supportLevel?: string }>('/opencode/status'),
      request<Array<{ id: string; supportLevel: string; capabilities: string[] }>>('/agents'),
    ]);
    expect(status.status).toBe(200);
    expect(status.body.model).toBe(process.env.OPENCODE_MODEL || 'opencode/beam-free');
    expect(typeof status.body.installed).toBe('boolean');
    if (!status.body.installed) expect(status.body.executablePath).toBeNull();
    expect(agents.body.find((agent) => agent.id === 'opencode')).toMatchObject({ supportLevel: 'supported', capabilities: expect.arrayContaining(['task-submission', 'cancellation']) });
    expect(agents.body.find((agent) => agent.id === 'freebuff')).toMatchObject({ supportLevel: 'limited', capabilities: [] });
  }, 20000);

  it('creates, selects, monitors and removes a project without deleting its files', async () => {
    const added = await request<{ id: string; directory: string }>('/projects', { method: 'POST', body: JSON.stringify({ directory: projectDirectory, name: 'API project' }) });
    expect(added.status).toBe(201);
    createdProjectId = added.body.id;
    const selected = await request<{ isActive: boolean }>(`/projects/${createdProjectId}/select`, { method: 'POST' });
    expect(selected.body.isActive).toBe(true);
    expect((await request('/events?limit=bad')).status).toBe(400);
    const socket = new WebSocket(`ws://127.0.0.1:${new URL(baseUrl).port}/events?token=${apiToken}`, { headers: { origin: 'http://127.0.0.1:5173' } });
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const fileEvent = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Filesystem WebSocket event timed out')), 12000);
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as { type: string };
        if (event.type.startsWith('FILE_')) { clearTimeout(timeout); resolve(data.toString()); }
      });
    });
    const gitEvent = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Git monitoring WebSocket event timed out')), 15000);
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as { type: string };
        if (event.type === 'GIT_CHANGE_DETECTED') { clearTimeout(timeout); resolve(data.toString()); }
      });
    });
    expect((await request('/monitoring/filesystem', { method: 'POST' })).status).toBe(200);
    await writeFile(path.join(projectDirectory, 'source.txt'), 'modified\n');
    const git = await request<{ changes: string[] }>('/git/status');
    expect(git.status, JSON.stringify(git.body)).toBe(200);
    expect(git.body.changes.some((line) => line.includes('source.txt'))).toBe(true);
    expect(JSON.parse(await fileEvent).type).toBe('FILE_MODIFIED');
    expect(JSON.parse(await gitEvent).type).toBe('GIT_CHANGE_DETECTED');
    socket.close();
    const diff = await request<{ diff: string }>('/git/diff');
    expect(diff.body.diff).toContain('modified');
    expect((await request('/monitoring/filesystem', { method: 'POST' })).status).toBe(200);
    const task = await request<{ id: string; status: string }>('/tasks', { method: 'POST', body: JSON.stringify({ projectId: createdProjectId, title: 'Integration task' }) });
    expect(task.body.status).toBe('pending');
    const changed = await request<{ status: string }>(`/tasks/${task.body.id}/status`, { method: 'PUT', body: JSON.stringify({ status: 'in_progress' }) });
    expect(changed.body.status).toBe('in_progress');
    expect((await request(`/projects/${createdProjectId}`, { method: 'DELETE' })).status).toBe(409);
    expect((await request(`/tasks/${task.body.id}/status`, { method: 'PUT', body: JSON.stringify({ status: 'completed' }) })).status).toBe(200);
    expect((await request(`/tasks/${task.body.id}/status`, { method: 'PUT', body: JSON.stringify({ status: 'pending' }) })).status).toBe(409);
    const removed = await request<{ removed: boolean; filesDeleted: boolean }>(`/projects/${createdProjectId}`, { method: 'DELETE' });
    expect(removed.body).toEqual({ removed: true, filesDeleted: false });
    expect(await readFile(path.join(projectDirectory, 'source.txt'), 'utf8')).toBe('modified\n');
  }, 90000);

  it('persists manual agent registrations and emits them over authenticated WebSocket', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${new URL(baseUrl).port}/events?token=${apiToken}`, { headers: { origin: 'http://127.0.0.1:5173' } });
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const eventPromise = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WebSocket event timed out')), 5000);
      socket.once('message', (data) => { clearTimeout(timeout); resolve(data.toString()); });
    });
    const registered = await request<{ id: string }>('/agents/manual', { method: 'POST', body: JSON.stringify({ id: 'test-cli', name: 'Test CLI', command: 'not-installed-dualforge-cli' }) });
    expect(registered.status).toBe(201);
    expect(JSON.parse(await eventPromise).type).toBe('AGENT_DISCOVERED');
    socket.close();
    const agents = await request<Array<{ id: string; supportLevel: string }>>('/agents');
    expect(agents.body.find((agent) => agent.id === 'test-cli')?.supportLevel).toBe('unsupported');
    const added = await request<{ id: string }>('/projects', { method: 'POST', body: JSON.stringify({ directory: path.join(projectDirectory, 'mock'), create: true, name: 'Mock project' }) });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    createdProjectId = added.body.id;
    await request(`/projects/${createdProjectId}/select`, { method: 'POST' });
    expect((await request('/agents/mock-agent/connect', { method: 'POST' })).status).toBe(200);
    const session = await request<{ id: string; status: string; projectId: string }>('/agents/mock-agent/start', { method: 'POST' });
    expect(session.body.status).toBe('running');
    expect(session.body.projectId).toBe(createdProjectId);
    const connectedAgents = await request<Array<{ id: string; connectionStatus: string; supportLevel: string }>>('/agents');
    const mock = connectedAgents.body.find((agent) => agent.id === 'mock-agent');
    expect(mock?.connectionStatus).toBe('connected');
    expect(mock?.supportLevel).toBe('limited');
    const settings = await request('/supervisor/settings', { method: 'PUT', body: JSON.stringify({ endpoint: 'https://example.com', model: 'gemma3:1b' }) });
    expect(settings.status).toBe(400);
    const freebuffStatus = await request<{ detectionState: string; supportLevel: string; version: string | null; unsupportedOperations: string[] }>('/freebuff/status');
    expect(freebuffStatus.status).toBe(200);
    expect(freebuffStatus.body.supportLevel).toBe('limited');
    expect(freebuffStatus.body.version).toBeNull();
    expect(freebuffStatus.body.unsupportedOperations).toContain('submitTask');
    const freebuffConnect = await request<{ code: string }>('/agents/freebuff/connect', { method: 'POST' });
    expect(freebuffConnect.status).toBe(409);
    expect(freebuffConnect.body.code).toBe('AGENT_CAPABILITY_UNSUPPORTED');
    const freebuffTask = await request<{ id: string; status: string; error: string }>('/coordination/tasks', { method: 'POST', body: JSON.stringify({ projectId: createdProjectId, agentId: 'freebuff', title: 'Limited adapter check', description: 'Must not launch the interactive CLI', idempotencyKey: 'freebuff-api-check' }) });
    expect(freebuffTask.status).toBe(201);
    expect(freebuffTask.body.status).toBe('blocked');
    expect(freebuffTask.body.error).toContain('interactive CLI only');
    const coordination = await request<{ tasks: Array<{ id: string }>; maxConcurrency: number }>('/coordination/overview');
    expect(coordination.body.tasks.some((task) => task.id === freebuffTask.body.id)).toBe(true);
    expect(coordination.body.maxConcurrency).toBe(2);
    const persistedTask = await request<{ id: string }>('/tasks', { method: 'POST', body: JSON.stringify({ projectId: createdProjectId, title: 'Survive restart' }) });
    expect(persistedTask.status).toBe(201);
    await shutdownBackend();
    child = launchBackend();
    await waitForHealth();
    apiToken = await bootstrapToken();
    const afterRestart = await request<Array<{ id: string; command?: string }>>('/agents');
    expect(afterRestart.body.some((agent) => agent.id === 'test-cli')).toBe(true);
    const projects = await request<Array<{ id: string; isActive: boolean }>>('/projects');
    expect(projects.body.find((project) => project.id === createdProjectId)?.isActive).toBe(true);
    const tasks = await request<Array<{ id: string }>>('/tasks');
    expect(tasks.body.some((task) => task.id === persistedTask.body.id)).toBe(true);
    const coordinatedAfterRestart = await request<Array<{ id: string; status: string }>>('/tasks');
    expect(coordinatedAfterRestart.body.some((task) => task.id === freebuffTask.body.id && task.status === 'blocked')).toBe(true);
  }, 90000);

  it('rejects cross-project access to OpenCode sessions', async () => {
    const firstDirectory = path.join(projectDirectory, 'session-owner');
    const secondDirectory = path.join(projectDirectory, 'session-other');
    await mkdir(firstDirectory, { recursive: true });
    await mkdir(secondDirectory, { recursive: true });
    const firstProject = await request<{ id: string }>('/projects', { method: 'POST', body: JSON.stringify({ directory: firstDirectory, name: 'Session owner' }) });
    const secondProject = await request<{ id: string }>('/projects', { method: 'POST', body: JSON.stringify({ directory: secondDirectory, name: 'Other project' }) });
    expect(firstProject.status).toBe(201);
    expect(secondProject.status).toBe(201);
    await request(`/projects/${firstProject.body.id}/select`, { method: 'POST' });
    const session = await request<{ id: string }>('/opencode/session', { method: 'POST', body: JSON.stringify({ title: 'Ownership regression' }) });
    expect(session.status, JSON.stringify(session.body)).toBe(201);
    await request(`/projects/${secondProject.body.id}/select`, { method: 'POST' });
    const task = await request<{ code: string }>('/opencode/task', { method: 'POST', body: JSON.stringify({ sessionId: session.body.id, instruction: 'Do not execute this cross-project request.' }) });
    const cancel = await request<{ code: string }>('/opencode/cancel', { method: 'POST', body: JSON.stringify({ sessionId: session.body.id }) });
    const history = await request<{ code: string }>(`/opencode/history?sessionId=${encodeURIComponent(session.body.id)}`);
    expect([task.status, cancel.status, history.status]).toEqual([403, 403, 403]);
    expect(task.body.code).toBe('SESSION_PROJECT_MISMATCH');
    expect((await request('/agents/opencode/disconnect', { method: 'POST' })).status).toBe(200);
  }, 90000);

  it.skipIf(!collaborationEnabled)('runs a real cross-agent review, correction, and reviewed worktree integration', async () => {
    const projectDirectoryForReview = path.join(projectDirectory, 'collaboration-git');
    await mkdir(projectDirectoryForReview, { recursive: true });
    const init = spawnSync('git', ['init', projectDirectoryForReview], { encoding: 'utf8', windowsHide: true });
    expect(init.status, init.stderr).toBe(0);
    const commit = spawnSync('git', ['-C', projectDirectoryForReview, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'], { encoding: 'utf8', windowsHide: true });
    expect(commit.status, commit.stderr).toBe(0);
    const project = await request<{ id: string }>('/projects', { method: 'POST', body: JSON.stringify({ directory: projectDirectoryForReview, name: 'Collaboration workflow' }) });
    expect(project.status).toBe(201);
    await request(`/projects/${project.body.id}/select`, { method: 'POST' });
    const agents = await request<Array<{ id: string; supportLevel: string; available: boolean }>>('/agents');
    expect(agents.body.find((agent) => agent.id === 'opencode')?.supportLevel).toBe('supported');
    expect(agents.body.find((agent) => agent.id === 'codex')?.supportLevel).toBe('supported');
    const assigned = await request<{ id: string }>('/coordination/tasks', { method: 'POST', body: JSON.stringify({ projectId: project.body.id, agentId: 'opencode', title: 'Create review fixture', description: 'Create review-fixture.txt containing exactly original work. Reply briefly.', executionMode: 'parallel' }) });
    expect([202, 201]).toContain(assigned.status);
    await waitForTaskStatus(assigned.body.id, 'completed');
    const review = await request<{ task: { id: string } }>(`/coordination/tasks/${assigned.body.id}/review`, { method: 'POST', body: JSON.stringify({ agentId: 'codex' }) });
    expect(review.status).toBe(202);
    await waitForTaskStatus(review.body.task.id, 'completed');
    const correction = await request<{ task: { id: string } }>(`/coordination/tasks/${assigned.body.id}/correction`, { method: 'POST', body: JSON.stringify({ instructions: 'Create correction-proof.txt containing exactly correction verified.', idempotencyKey: 'phase4-correction-proof' }) });
    expect(correction.status).toBe(202);
    await waitForTaskStatus(correction.body.task.id, 'completed');
    const integrated = await request<{ files: string[] }> (`/coordination/tasks/${assigned.body.id}/workspace/integrate`, { method: 'POST', body: JSON.stringify({}) });
    expect(integrated.status).toBe(200);
    expect(integrated.body.files).toContain('review-fixture.txt');
    expect(await readFile(path.join(projectDirectoryForReview, 'review-fixture.txt'), 'utf8')).toContain('original work');
  }, 300000);

  it('checks real Ollama health and runs structured Gemma inference when the configured model is reachable', async () => {
    const response = await request<{ available: boolean; modelAvailable: boolean; model: string }>('/supervisor/health');
    expect(response.status).toBe(200);
    expect(response.body.model).toBe('gemma3:1b');
    if (response.body.available && response.body.modelAvailable && createdProjectId) {
      const observation = await request<{ summary: string; recommendation: string; findings: string[]; confidence: number }>('/supervisor/recommendation', { method: 'POST', body: JSON.stringify({ projectId: createdProjectId }) });
      expect(observation.status).toBe(200);
      expect(observation.body).toMatchObject({ summary: expect.any(String), recommendation: expect.any(String), findings: expect.any(Array), confidence: expect.any(Number) });
    }
  }, 150000);
});

async function waitForTaskStatus(taskId: string, status: string): Promise<void> {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const response = await request<Array<{ id: string; status: string; error?: string }>>('/tasks');
    const task = response.body.find((entry) => entry.id === taskId);
    if (task?.status === status) return;
    if (task && ['failed', 'blocked', 'cancelled'].includes(task.status)) {
      const output = await request<unknown[]>(`/coordination/tasks/${taskId}/output`);
      throw new Error(`Task ${taskId} became ${task.status}: ${task.error ?? ''}; events=${JSON.stringify(output.body)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for task ${taskId} to become ${status}`);
}
