import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { access, constants, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { AgentCapability, AgentSession } from '@dualforge/shared';
import type { AgentAdapter, AgentDiscoveryResult } from '../../index.js';

export interface CodexAdapterOptions {
  executablePath?: string | null;
  timeoutMs?: number;
  emit?: (type: 'AGENT_OUTPUT' | 'AGENT_ERROR' | 'TASK_UPDATED', payload: Record<string, unknown>) => Promise<void> | void;
  persistSession?: (session: AgentSession, directory: string, taskId: string | null) => Promise<void> | void;
  persistProcess?: (taskId: string, pid: number | null, status: 'running' | 'stopped' | 'failed', lastError: string | null, executablePath: string | null) => Promise<void> | void;
}

export class CodexUnsupportedCapabilityError extends Error {
  constructor(readonly capability: string) { super(`Codex CLI capability is unsupported: ${capability}`); this.name = 'CodexUnsupportedCapabilityError'; }
}

type SessionRecord = AgentSession & { directory: string; taskId: string | null };

export function sanitizeTaskPrompt(prompt: string): string {
  return prompt.replace(/\0/g, '');
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly name = 'OpenAI Codex CLI';
  readonly integrationType = 'cli' as const;
  readonly supportLevel = 'supported' as const;
  readonly capabilities: AgentCapability[] = ['task-submission', 'streaming-output', 'cancellation', 'process-management'];
  readonly integrationDetails = 'Non-interactive exec --json; sessions are task-scoped and ephemeral.';
  private executablePath: string | null;
  private connected = false;
  private version: string | null = null;
  private authenticated = false;
  private lastError: string | null = null;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly cancelledSessions = new Set<string>();
  private readonly timedOutSessions = new Set<string>();
  private readonly timeoutMs: number;

  constructor(private readonly options: CodexAdapterOptions = {}) {
    this.executablePath = options.executablePath ?? process.env.CODEX_EXECUTABLE_PATH ?? null;
    this.timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
  }

  get isConnected(): boolean { return this.connected; }
  get activeTaskCount(): number { return this.processes.size; }
  getVersion(): string | null { return this.version; }
  getExecutablePath(): string | null { return this.executablePath; }
  getStatus() { return { installed: Boolean(this.executablePath), executablePath: this.executablePath, version: this.version, authenticated: this.authenticated, connected: this.connected, activeTaskCount: this.processes.size, sessionMode: 'ephemeral-task-sessions' as const }; }
  getSessions(): AgentSession[] { return [...this.sessions.values()].map(publicSession); }
  getErrors(): string[] { return this.lastError ? [this.lastError] : []; }
  inspectCapabilities() { return { supported: [...this.capabilities], unsupported: ['resumeSession', 'persistentSessionHistory'], executionMode: 'exec --json' }; }
  async detectInstallation() { return this.discover(); }
  async start() { return this.connect(); }
  async stop() { return this.disconnect(); }
  async resumeSession(_sessionId: string): Promise<never> { throw new CodexUnsupportedCapabilityError('resumeSession'); }

  async discover(): Promise<AgentDiscoveryResult> {
    const executablePath = await this.findExecutable();
    this.executablePath = executablePath;
    if (!executablePath) return { detected: false, executablePath: null, version: null, authenticated: false, message: 'Codex CLI was not found on PATH.' };
    const versionResult = spawnSync(executablePath, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000, shell: false });
    this.version = versionResult.status === 0 ? versionResult.stdout.trim().split(/\s+/).at(-1) ?? null : null;
    const authResult = spawnSync(executablePath, ['login', 'status'], { encoding: 'utf8', windowsHide: true, timeout: 8000, shell: false });
    const authenticated = authResult.status === 0 && /logged in|authenticated/i.test(`${authResult.stdout}\n${authResult.stderr}`);
    this.authenticated = authenticated;
    return { detected: true, executablePath, version: this.version, authenticated, message: authenticated ? 'Codex is installed and authenticated.' : 'Codex is installed; login is required.' };
  }

  async connect(): Promise<void> {
    const result = await this.discover();
    if (!result.detected) throw new Error(result.message);
    if (!result.authenticated) { this.lastError = 'Codex authentication is required. Run `codex login` in a terminal.'; throw new Error(this.lastError); }
    this.connected = true;
    this.lastError = null;
  }

  async disconnect(): Promise<void> {
    for (const sessionId of [...this.sessions.keys()]) await this.cancelSession(sessionId).catch(() => undefined);
    this.connected = false;
  }

  async startSession(projectDirectory: string): Promise<AgentSession> {
    return this.createSession(null, projectDirectory);
  }

  async createSession(projectId: string | null, projectDirectory: string): Promise<AgentSession> {
    if (!this.connected) throw new Error('Codex is not connected');
    const directory = path.resolve(projectDirectory);
    await access(directory, constants.R_OK | constants.W_OK);
    const session: SessionRecord = { id: randomUUID(), agentId: this.id, projectId, status: 'running', startedAt: new Date().toISOString(), endedAt: null, directory, taskId: null };
    this.sessions.set(session.id, session);
    await this.options.persistSession?.(publicSession(session), directory, null);
    return publicSession(session);
  }

  async cancelSession(sessionId: string): Promise<void> {
    const child = this.processes.get(sessionId);
    if (!child?.pid) throw new Error('Codex session has no running task');
    this.cancelledSessions.add(sessionId);
    await terminateOwnedProcess(child);
  }

  async submitTask(sessionId: string, taskId: string, projectId: string, prompt: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!this.connected || !session) throw new Error('Codex session was not found or is disconnected');
    if (this.processes.has(sessionId)) throw new Error('Codex session already has a running task');
    const safePrompt = sanitizeTaskPrompt(prompt);
    if (!safePrompt.trim() || safePrompt.length > 20000) throw new Error('Task prompt must contain 1–20000 characters');
    session.projectId = projectId;
    session.taskId = taskId;
    await this.options.persistSession?.(publicSession(session), session.directory, taskId);
    const child = spawn(this.executablePath!, ['exec', '--json', '--skip-git-repo-check', '--cd', session.directory, '--sandbox', 'workspace-write', '--ephemeral', safePrompt], {
      cwd: session.directory, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.processes.set(sessionId, child);
    void this.options.persistProcess?.(taskId, child.pid ?? null, 'running', null, this.executablePath);
    let stdoutBuffer = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => { this.timedOutSessions.add(sessionId); void terminateOwnedProcess(child); }, this.timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > 2_000_000) stdoutBuffer = stdoutBuffer.slice(-1_000_000);
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) this.handleLine(line, session, taskId);
    });
    child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-12000); });
    child.once('error', (error) => { stderr = error.message; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      this.processes.delete(sessionId);
      if (stdoutBuffer.trim()) this.handleLine(stdoutBuffer, session, taskId);
      if (settled) return;
      settled = true;
      const cancelled = this.cancelledSessions.delete(sessionId);
      const timedOut = this.timedOutSessions.delete(sessionId);
      session.status = code === 0 ? 'completed' : cancelled || signal && !timedOut ? 'cancelled' : 'failed';
      session.endedAt = new Date().toISOString();
      this.lastError = timedOut ? `Codex task exceeded the ${this.timeoutMs} ms timeout.` : session.status === 'failed' ? stderr.slice(-4000) || `Codex exited with code ${code}` : null;
      void this.options.persistProcess?.(taskId, child.pid ?? null, code === 0 || cancelled || signal && !timedOut ? 'stopped' : 'failed', this.lastError, this.executablePath);
      void this.options.persistSession?.(publicSession(session), session.directory, taskId);
      const status = session.status === 'completed' ? 'completed' : session.status;
      void this.options.emit?.(status === 'failed' ? 'AGENT_ERROR' : 'TASK_UPDATED', {
        agentId: this.id, projectId, taskId, sessionId, status,
        ...(this.lastError ? { message: this.lastError } : {}),
      });
    });
  }

  private handleLine(line: string, session: SessionRecord, taskId: string): void {
    if (!line.trim()) return;
    try {
      const event = JSON.parse(line) as { type?: string; item?: { type?: string; text?: string; content?: Array<{ text?: string }> }; message?: string };
      const text = event.item?.text ?? event.item?.content?.map((part) => part.text ?? '').join('') ?? event.message ?? '';
      if (text) void this.options.emit?.('AGENT_OUTPUT', { agentId: this.id, projectId: session.projectId, taskId, sessionId: session.id, output: text });
      if (event.type === 'turn.failed' || event.type === 'error') void this.options.emit?.('AGENT_ERROR', { agentId: this.id, projectId: session.projectId, taskId, sessionId: session.id, message: event.message ?? 'Codex reported an execution error.' });
    } catch { void this.options.emit?.('AGENT_OUTPUT', { agentId: this.id, projectId: session.projectId, taskId, sessionId: session.id, output: line.slice(0, 4000) }); }
  }

  private async findExecutable(): Promise<string | null> {
    if (this.executablePath) {
      try { await access(this.executablePath, constants.F_OK); return this.executablePath; } catch { this.executablePath = null; }
    }
    const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['codex'], { encoding: 'utf8', windowsHide: true, timeout: 5000, shell: false });
    const candidates = result.status === 0 ? result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
    const executable = candidates.find((candidate) => candidate.toLowerCase().endsWith('.exe')) ?? candidates[0];
    if (!executable) return null;
    if (process.platform === 'win32' && !executable.toLowerCase().endsWith('.exe')) {
      const npmRoot = spawnSync('cmd.exe', ['/c', 'npm.cmd', 'root', '-g'], { encoding: 'utf8', windowsHide: true, timeout: 8000, shell: false });
      if (npmRoot.status === 0) {
        const nativeRoot = path.join(npmRoot.stdout.trim(), '@openai', 'codex', 'node_modules', '@openai');
        try {
          const packages = await readdir(nativeRoot, { withFileTypes: true });
          for (const pkg of packages) {
            if (!pkg.isDirectory() || !/^codex-win32-/.test(pkg.name)) continue;
            const vendorRoot = path.join(nativeRoot, pkg.name, 'vendor');
            for (const target of await readdir(vendorRoot, { withFileTypes: true })) {
              if (!target.isDirectory()) continue;
              const native = path.join(vendorRoot, target.name, 'bin', 'codex.exe');
              try { await access(native, constants.F_OK); return native; } catch { /* Try the next target. */ }
            }
          }
        } catch { /* The npm package layout is unavailable; fall back to the shim. */ }
      }
    }
    return executable;
  }
}

function publicSession(session: SessionRecord): AgentSession {
  return { id: session.id, agentId: session.agentId, projectId: session.projectId, status: session.status, startedAt: session.startedAt, endedAt: session.endedAt };
}

async function terminateOwnedProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    await new Promise<void>((resolve) => { killer.once('error', () => resolve()); killer.once('close', () => resolve()); });
  } else {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('close', () => { clearTimeout(timeout); resolve(); });
    });
  }
}
