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

type Run = { id: string; state: string; plan: Array<{ title: string; agentId: string }>; plan_source: string; report: Record<string, unknown> | null; error: string | null };

describeE2E('real autonomous Supervisor end-to-end', () => {
  beforeAll(async () => {
    dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-e2e-data-'));
    projectDirectory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-e2e-project-'));
    await writeFile(path.join(projectDirectory, 'README.md'), '# Calculator\n\nA Python calculator project.\n');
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
    const added = await request<{ id: string }>('/projects', { method: 'POST', body: JSON.stringify({ directory: projectDirectory, name: 'Autonomous calculator' }) });
    expect(added.status).toBe(201);
    projectId = added.body.id;
    expect((await request(`/projects/${projectId}/select`, { method: 'POST' })).status).toBe(200);
    const agents = await request<Array<{ id: string; supportLevel: string; available: boolean }>>('/agents');
    expect(agents.body.find((agent) => agent.id === 'opencode')?.supportLevel).toBe('supported');
    expect((await request('/monitoring/filesystem', { method: 'POST' })).status).toBe(200);
  }, 120000);

  afterAll(async () => {
    await shutdownBackend();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(projectDirectory, { recursive: true, force: true });
  });

  it('executes a real high-level request with Gemma planning, OpenCode work, real tests and persisted history', async () => {
    const created = await request<Run>('/supervisor/runs', { method: 'POST', body: JSON.stringify({ objective: 'Create a Python calculator module with addition, subtraction, multiplication, division, automated tests, and a README.', mode: 'semi-autonomous' }) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.id).toBeTruthy();
    const initial = await request<Run>(`/supervisor/runs/${created.body.id}`);
    expect(initial.body.plan.length).toBeGreaterThan(0);
    expect(['gemma', 'fallback']).toContain(initial.body.plan_source);
    expect(initial.body.state).toBe('AWAITING_APPROVAL');
    expect((await request(`/supervisor/runs/${created.body.id}/approve`, { method: 'POST' })).status).toBe(200);

    const deadline = Date.now() + 10 * 60 * 1000;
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
    const detail = await request<{ tasks: Array<Record<string, unknown>>; decisions: Array<{ action: string }>; reviews: Array<{ verdict: string }>; tests: Array<{ passed: number; command: string }>; report: Record<string, unknown> }>(`/supervisor/runs/${created.body.id}`);
    expect(detail.body.tasks.length).toBeGreaterThan(0);
    expect(detail.body.decisions.some((decision) => decision.action === 'ASSIGN_TASK')).toBe(true);
    expect(detail.body.decisions.some((decision) => ['REQUEST_TEST', 'REQUEST_REVIEW', 'REQUEST_INTEGRATION', 'WAIT'].includes(decision.action))).toBe(true);
    expect(detail.body.tests.length).toBeGreaterThan(0);
    expect(detail.body.tests[0]?.command).toContain('pytest');
    expect(detail.body.report).toBeTruthy();
    expect(['COMPLETED', 'PARTIAL']).toContain(String(detail.body.report.status));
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
  }, 15 * 60 * 1000);

  it('fails closed when autonomous approval is not granted and when emergency stop is engaged', async () => {
    const unapproved = await request('/supervisor/runs', { method: 'POST', body: JSON.stringify({ objective: 'Do something', mode: 'autonomous' }) });
    expect([403, 409]).toContain(unapproved.status);
    expect((await request('/supervisor/emergency-stop', { method: 'POST' })).status).toBe(200);
    const status = await request<{ emergencyStopped: boolean }>('/supervisor/status');
    expect(status.body.emergencyStopped).toBe(true);
    expect((await request('/supervisor/emergency-stop/clear', { method: 'POST' })).status).toBe(200);
  }, 60000);
});
