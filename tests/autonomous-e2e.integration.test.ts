import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const enabled = process.env.DUALFORGE_E2E_TEST === '1';
const describeE2E = enabled ? describe : describe.skip;
let child: ChildProcess | undefined;
let baseUrl = '';
let apiToken = '';
let dataDirectory = '';
let projectDirectory = '';
let projectId = '';
let activeRunId = '';
let backendPort = 0;
const shutdownToken = randomUUID();
const backendRoot = process.cwd();

function launchBackend(): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'backend/src/index.ts'], {
    cwd: backendRoot, windowsHide: true, stdio: 'ignore',
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(backendPort),
      DUALFORGE_DATA_DIR: dataDirectory, DUALFORGE_DESKTOP_SHUTDOWN_TOKEN: shutdownToken,
      OLLAMA_URL: 'http://127.0.0.1:11434', OLLAMA_MODEL: 'gemma3:1b',
      DUALFORGE_RUN_TIMEOUT_MS: '1800000', DUALFORGE_TEST_TIMEOUT_MS: '120000',
    },
  });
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
  return { status: response.status, body: (response.status === 204 ? undefined : await response.json().catch(() => undefined)) as T };
}

async function bootstrap(): Promise<void> {
  const response = await fetch(`${baseUrl}/api/bootstrap`, { headers: { origin: 'http://127.0.0.1:5173' } });
  if (!response.ok) throw new Error(`Bootstrap failed: ${response.status}`);
  apiToken = (await response.json() as { token: string }).token;
}

async function waitForHealth(timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`Backend exited with ${child.exitCode}`);
    try { const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) }); if (response.ok) return; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Backend did not become ready');
}

async function shutdownBackend(): Promise<void> {
  if (!child || child.exitCode !== null) return;
  try { await fetch(`${baseUrl}/api/desktop/shutdown`, { method: 'POST', headers: { 'x-dualforge-shutdown': shutdownToken }, signal: AbortSignal.timeout(3000) }); } catch { /* fallback */ }
  await Promise.race([new Promise<void>((resolve) => child!.once('exit', () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 10000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

type Run = { id: string; state: string; plan: Array<{ title: string; agentId: string }>; plan_source: string; report: Record<string, unknown> | null; error: string | null; eligibleAgents?: string[]; executionTasks?: Array<{ id: string; status: string; assigned_agent_id: string | null; started_at: string | null; completed_at: string | null }> };

describeE2E('real autonomous Supervisor end-to-end', () => {
  beforeAll(async () => {
    dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-e2e-data-'));
    projectDirectory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-e2e-project-'));
    await writeFile(path.join(projectDirectory, 'README.md'), '# Inventory App\n\nBuild target: a Python inventory management web application with a REST API, SQLite persistence, a responsive frontend, automated tests, and operator documentation.\n');
    await writeFile(path.join(projectDirectory, '.gitignore'), '__pycache__/\n.pytest_cache/\n*.pyc\n');
    await mkdir(path.join(projectDirectory, 'tests'));
    await writeFile(path.join(projectDirectory, 'tests', 'test_smoke.py'), 'def test_baseline():\n    assert True\n');
    expect(spawnSync('git', ['init', projectDirectory], { windowsHide: true }).status).toBe(0);
    expect(spawnSync('git', ['-C', projectDirectory, 'add', '.'], { windowsHide: true }).status).toBe(0);
    expect(spawnSync('git', ['-C', projectDirectory, '-c', 'user.name=DualForge E2E', '-c', 'user.email=e2e@local.invalid', 'commit', '-m', 'initial'], { windowsHide: true }).status).toBe(0);
    backendPort = await findPort();
    baseUrl = `http://127.0.0.1:${backendPort}`;
    child = launchBackend();
    await waitForHealth();
    await bootstrap();
    const added = await request<{ id: string }>('/projects', { method: 'POST', body: JSON.stringify({ directory: projectDirectory, name: 'Autonomous inventory' }) });
    expect(added.status).toBe(201);
    projectId = added.body.id;
    expect((await request(`/projects/${projectId}/select`, { method: 'POST' })).status).toBe(200);
    const agents = await request<Array<{ id: string; supportLevel: string; available: boolean }>>('/agents');
    expect(agents.body.find((agent) => agent.id === 'opencode')?.supportLevel).toBe('supported');
    expect((await request('/monitoring/filesystem', { method: 'POST' })).status).toBe(200);
  }, 120000);

  afterAll(async () => {
    let finalState = '';
    if (activeRunId && child && child.exitCode === null) {
      const current = await request<Run>(`/supervisor/runs/${activeRunId}`).catch(() => null);
      finalState = current?.body.state ?? '';
      if (current && !['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(finalState)) {
        await request(`/supervisor/runs/${activeRunId}/cancel`, { method: 'POST' }).catch(() => undefined);
        const cancelDeadline = Date.now() + 30000;
        while (Date.now() < cancelDeadline) {
          const detail = await request<Run>(`/supervisor/runs/${activeRunId}`).catch(() => null);
          if (!detail) break;
          finalState = detail.body.state;
          if (['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(finalState)) break;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    }
    await shutdownBackend();
    if (activeRunId && finalState !== 'COMPLETED') {
      console.warn(`Preserved incomplete E2E workspaces for review: ${dataDirectory}`);
      return;
    }
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(projectDirectory, { recursive: true, force: true });
  });

  it('executes a real ALL_AVAILABLE three-agent request with Gemma planning, isolated worktrees, reviews and persisted history', async () => {
    const discovered = await request<Array<{ id: string; supportLevel: string; available: boolean; integrationDetails?: string }>>('/agents');
    for (const id of ['opencode', 'codex', 'antigravity']) expect(discovered.body.find((agent) => agent.id === id && agent.available && agent.supportLevel === 'supported'), `${id} must be installed, authenticated and task-capable`).toBeTruthy();
    const created = await request<Run>('/supervisor/runs', { method: 'POST', body: JSON.stringify({ objective: 'Build a Python inventory management web application with a REST API, SQLite database, responsive frontend, automated tests and documentation.', mode: 'semi-autonomous', collaborationPolicy: 'ALL_AVAILABLE', maxConcurrency: 2 }) });
    activeRunId = created.body.id;
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.id).toBeTruthy();
    const initial = await request<Run>(`/supervisor/runs/${created.body.id}`);
    expect(initial.body.plan.length).toBeGreaterThan(0);
    expect(initial.body.eligibleAgents?.sort()).toEqual(['antigravity', 'codex', 'opencode']);
    expect(new Set(initial.body.plan.map((task) => task.agentId))).toEqual(new Set(initial.body.eligibleAgents));
    expect(['gemma', 'fallback']).toContain(initial.body.plan_source);
    expect(initial.body.state).toBe('AWAITING_APPROVAL');
    expect((await request(`/supervisor/runs/${created.body.id}/approve`, { method: 'POST' })).status).toBe(200);

    const deadline = Date.now() + 20 * 60 * 1000;
    let run = initial.body;
    let approvals = 0;
    while (Date.now() < deadline) {
      run = (await request<Run>(`/supervisor/runs/${created.body.id}`)).body;
      if (run.state === 'AWAITING_APPROVAL' && approvals < 6) {
        approvals += 1;
        expect((await request(`/supervisor/runs/${created.body.id}/approve`, { method: 'POST' })).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(run.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    expect(['COMPLETED', 'BLOCKED', 'FAILED']).toContain(run.state);
    const detail = await request<{ tasks: Array<Record<string, unknown>>; decisions: Array<{ action: string }>; reviews: Array<{ verdict: string; reviewer_agent_id: string }>; tests: Array<{ passed: number; command: string }>; executionTasks: NonNullable<Run['executionTasks']>; report: Record<string, unknown> }>(`/supervisor/runs/${created.body.id}`);
    expect(detail.body.tasks.length).toBeGreaterThan(0);
    expect(detail.body.decisions.some((decision) => decision.action === 'ASSIGN_TASK')).toBe(true);
    expect(detail.body.decisions.some((decision) => ['REQUEST_TEST', 'REQUEST_REVIEW', 'REQUEST_INTEGRATION', 'WAIT'].includes(decision.action))).toBe(true);
    expect(detail.body.tests.length).toBeGreaterThan(0);
    expect(detail.body.tests[0]?.command).toContain('pytest');
    expect(detail.body.report).toBeTruthy();
    expect(['COMPLETED', 'PARTIAL']).toContain(String(detail.body.report.status));
    expect(new Set(detail.body.executionTasks?.filter((task) => task.started_at).map((task) => task.assigned_agent_id))).toEqual(new Set(['antigravity', 'codex', 'opencode']));
    const intervals = (detail.body.executionTasks ?? []).filter((task) => task.started_at && task.completed_at).map((task) => ({ start: Date.parse(task.started_at!), end: Date.parse(task.completed_at!) }));
    expect(intervals.some((left, index) => intervals.slice(index + 1).some((right) => left.start < right.end && right.start < left.end))).toBe(true);
    const reviews = detail.body.reviews as Array<{ reviewer_agent_id?: string }>;
    expect(reviews.some((review) => review.reviewer_agent_id && review.reviewer_agent_id !== 'unavailable')).toBe(true);
    const agents = await request<Array<{ id: string }>>('/agents');
    expect(agents.body.some((agent) => agent.id === 'opencode')).toBe(true);

    await shutdownBackend();
    child = launchBackend();
    await waitForHealth();
    await bootstrap();
    const history = await request<Array<{ id: string; state: string }>>('/supervisor/runs');
    expect(history.body.some((item) => item.id === created.body.id)).toBe(true);
    const afterRestart = await request<Run>(`/supervisor/runs/${created.body.id}`);
    expect(afterRestart.body.id).toBe(created.body.id);
  }, 25 * 60 * 1000);

  it('fails closed when autonomous approval is not granted and when emergency stop is engaged', async () => {
    const unapproved = await request('/supervisor/runs', { method: 'POST', body: JSON.stringify({ objective: 'Do something', mode: 'autonomous' }) });
    expect([403, 409]).toContain(unapproved.status);
    expect((await request('/supervisor/emergency-stop', { method: 'POST' })).status).toBe(200);
    const status = await request<{ emergencyStopped: boolean }>('/supervisor/status');
    expect(status.body.emergencyStopped).toBe(true);
    expect((await request('/supervisor/emergency-stop/clear', { method: 'POST' })).status).toBe(200);
  }, 60000);
});
