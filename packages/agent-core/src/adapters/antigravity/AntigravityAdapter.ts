import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import type { AgentCapability, AgentSession } from '@dualforge/shared';
import type { AgentAdapter, AgentDiscoveryResult } from '../../index.js';

export type AntigravityErrorKind = 'auth' | 'rate-limit' | 'timeout' | 'workspace' | 'process' | 'invalid' | 'execution';

export interface AntigravityAdapterOptions {
  executablePath?: string | null;
  model?: string;
  timeoutMs?: number;
  emit?: (type: 'AGENT_OUTPUT' | 'AGENT_ERROR' | 'TASK_UPDATED', payload: Record<string, unknown>) => Promise<void> | void;
  persistSession?: (session: AgentSession, directory: string, taskId: string | null) => Promise<void> | void;
  persistProcess?: (taskId: string, pid: number | null, status: 'running' | 'stopped' | 'failed', lastError: string | null, executablePath: string | null) => Promise<void> | void;
  probeVersion?: (executablePath: string) => string | null;
  probeModels?: (executablePath: string) => string[];
}

export interface AntigravityTaskOptions {
  model?: string;
  timeoutMs?: number;
}

interface SessionRecord extends AgentSession {
  directory: string;
  taskId: string | null;
  conversationId: string | null;
}

export function buildAntigravityArgs(input: { prompt: string; model?: string; timeoutMs?: number; conversationId?: string | null }): string[] {
  const seconds = Math.max(1, Math.ceil((input.timeoutMs ?? 30 * 60 * 1000) / 1000));
  const args = [
    '-p', input.prompt,
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--mode', 'accept-edits',
    '--print-timeout', `${seconds}s`,
  ];
  if (input.model) args.push('--model', input.model);
  if (input.conversationId) args.push('--conversation', input.conversationId);
  return args;
}

export type AntigravityEvent =
  | { kind: 'output'; text: string; conversationId: string | null }
  | { kind: 'tool'; name: string; conversationId: string | null }
  | { kind: 'result'; status: string; response: string; error: string; conversationId: string | null }
  | { kind: 'error'; message: string; conversationId: string | null }
  | { kind: 'ignore'; conversationId: string | null };

export function parseAntigravityEvent(line: string): AntigravityEvent {
  const conversationId: string | null = null;
  if (!line.trim()) return { kind: 'ignore', conversationId };
  let event: Record<string, unknown>;
  try { event = JSON.parse(line) as Record<string, unknown>; }
  catch { return { kind: 'error', message: line.slice(0, 500), conversationId }; }
  const id = typeof event.conversation_id === 'string' && event.conversation_id ? event.conversation_id : null;
  if (event.event === 'init') return { kind: 'ignore', conversationId: id };
  if (event.event === 'result') {
    const result = isRecord(event.result) ? event.result : {};
    return {
      kind: 'result',
      status: typeof result.status === 'string' ? result.status : 'UNKNOWN',
      response: typeof result.response === 'string' ? result.response : '',
      error: typeof result.error === 'string' ? result.error : '',
      conversationId: id,
    };
  }
  if (event.event === 'step_update') {
    const step = isRecord(event.step_update) ? event.step_update : {};
    if (step.state === 'ERROR') return { kind: 'error', message: String(step.error ?? step.message ?? 'Antigravity reported a failed step.').slice(0, 2000), conversationId: id };
    if (typeof step.text_delta === 'string' && step.text_delta) return { kind: 'output', text: step.text_delta, conversationId: id };
    if (step.step_type === 'tool' && typeof step.tool_name === 'string') return { kind: 'tool', name: step.tool_name, conversationId: id };
  }
  return { kind: 'ignore', conversationId: id };
}

export function classifyAntigravityError(text: string): AntigravityErrorKind {
  const value = text.toLowerCase();
  if (/authentication required|auth|login|unauthoriz|sign in/i.test(value)) return 'auth';
  if (/rate.?limit|quota|429/i.test(value)) return 'rate-limit';
  if (/timeout|deadline|exceeded/i.test(value)) return 'timeout';
  if (/workspace|outside|cwd|eacces|eperm|no such directory/i.test(value)) return 'workspace';
  if (/enoent|spawn|process|crash|signal/i.test(value)) return 'process';
  if (/invalid|json|parse|schema/i.test(value)) return 'invalid';
  return 'execution';
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity';
  readonly name = 'Antigravity CLI';
  readonly integrationType = 'cli' as const;
  readonly supportLevel = 'supported' as const;
  readonly capabilities: AgentCapability[] = ['task-submission', 'streaming-output', 'cancellation', 'session-discovery', 'process-management'];
  readonly integrationDetails = 'Official headless print mode with stream-json NDJSON events; task-scoped resumable conversations.';
  private executablePath: string | null;
  private connected = false;
  private version: string | null = null;
  private authenticated = false;
  private models: string[] = [];
  private lastError: string | null = null;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly cancelledSessions = new Set<string>();
  private readonly timedOutSessions = new Set<string>();
  private cachedDiscovery: { executablePath: string; at: number; version: string | null; models: string[]; authenticated: boolean } | null = null;
  private timeoutMs: number;
  private model: string;

  constructor(private readonly options: AntigravityAdapterOptions = {}) {
    this.executablePath = options.executablePath ?? process.env.ANTIGRAVITY_EXECUTABLE_PATH ?? null;
    this.timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    this.model = options.model ?? process.env.ANTIGRAVITY_MODEL ?? 'gemini-3.8-flash-low';
  }

  get isConnected(): boolean { return this.connected; }
  get activeTaskCount(): number { return this.processes.size; }
  getVersion(): string | null { return this.version; }
  getExecutablePath(): string | null { return this.executablePath; }
  getModels(): string[] { return [...this.models]; }
  getErrors(): string[] { return this.lastError ? [this.lastError] : []; }
  getSessions(): AgentSession[] { return [...this.sessions.values()].map(publicSession); }
  getSession(sessionId: string): AgentSession | undefined { const session = this.sessions.get(sessionId); return session ? publicSession(session) : undefined; }
  getStatus() {
    return {
      installed: Boolean(this.executablePath), executablePath: this.executablePath, version: this.version,
      authenticated: this.authenticated, connected: this.connected, models: this.getModels(),
      model: this.model, timeoutMs: this.timeoutMs, activeTaskCount: this.processes.size,
      sessionMode: 'resumable-conversations' as const,
    };
  }
  inspectCapabilities() { return { supported: [...this.capabilities], unsupported: ['automatic-permission-bypass'], executionMode: 'headless print stream-json' }; }
  updateConfig(config: { executablePath?: string | null; model?: string; timeoutMs?: number }): void {
    if (config.executablePath !== undefined) { this.executablePath = config.executablePath; this.cachedDiscovery = null; }
    if (config.model !== undefined) this.model = config.model;
    if (config.timeoutMs !== undefined) this.timeoutMs = config.timeoutMs;
  }
  async detectInstallation() { return this.discover(); }
  async start() { return this.connect(); }
  async stop() { return this.disconnect(); }

  async discover(force = false): Promise<AgentDiscoveryResult> {
    const executablePath = await this.findExecutable();
    this.executablePath = executablePath;
    if (!executablePath) {
      this.version = null; this.authenticated = false; this.models = []; this.cachedDiscovery = null;
      return { detected: false, executablePath: null, version: null, authenticated: false, message: 'Antigravity CLI (`agy`) was not found on PATH.' };
    }
    const cached = this.cachedDiscovery;
    if (!force && cached && cached.executablePath === executablePath && Date.now() - cached.at < 5 * 60 * 1000) {
      this.version = cached.version; this.models = cached.models; this.authenticated = cached.authenticated;
    } else {
      this.version = this.probeVersion(executablePath);
      this.models = this.probeModels(executablePath);
      this.authenticated = this.models.length > 0;
      this.cachedDiscovery = { executablePath, at: Date.now(), version: this.version, models: this.models, authenticated: this.authenticated };
    }
    return {
      detected: true, executablePath, version: this.version, authenticated: this.authenticated,
      message: this.authenticated ? 'Antigravity CLI is installed and authenticated.' : 'Antigravity CLI is installed; run `agy` interactively once to sign in before headless use.',
    };
  }

  async connect(): Promise<void> {
    const result = await this.discover(true);
    if (!result.detected) throw new Error(result.message);
    if (!result.authenticated) { this.lastError = 'Antigravity authentication is required. Run `agy` interactively once and sign in; headless mode uses cached credentials.'; throw new Error(this.lastError); }
    this.connected = true;
    this.lastError = null;
  }

  async disconnect(): Promise<void> {
    for (const sessionId of [...this.sessions.keys()]) await this.cancelSession(sessionId).catch(() => undefined);
    this.connected = false;
  }

  async startSession(projectDirectory: string): Promise<AgentSession> { return this.createSession(null, projectDirectory); }

  async createSession(projectId: string | null, projectDirectory: string): Promise<AgentSession> {
    if (!this.connected) throw new Error('Antigravity is not connected');
    const directory = path.resolve(projectDirectory);
    await access(directory, constants.R_OK | constants.W_OK);
    const session: SessionRecord = { id: randomUUID(), agentId: this.id, projectId, status: 'running', startedAt: new Date().toISOString(), endedAt: null, directory, taskId: null, conversationId: null };
    this.sessions.set(session.id, session);
    await this.options.persistSession?.(publicSession(session), directory, null);
    return publicSession(session);
  }

  async cancelSession(sessionId: string): Promise<void> {
    const child = this.processes.get(sessionId);
    if (!child?.pid) throw new Error('Antigravity session has no running task');
    this.cancelledSessions.add(sessionId);
    await terminateOwnedProcess(child);
  }

  async submitTask(sessionId: string, taskId: string, projectId: string, prompt: string, options: AntigravityTaskOptions = {}): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!this.connected || !session) throw new Error('Antigravity session was not found or is disconnected');
    if (this.processes.has(sessionId)) throw new Error('Antigravity session already has a running task');
    if (!prompt.trim() || prompt.length > 20000) throw new Error('Task prompt must contain 1–20000 characters');
    session.projectId = projectId;
    session.taskId = taskId;
    await this.options.persistSession?.(publicSession(session), session.directory, taskId);
    const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs) || this.timeoutMs, 6 * 60 * 60 * 1000));
    const model = options.model ?? this.model;
    const child = spawn(this.executablePath!, buildAntigravityArgs({ prompt, model, timeoutMs, conversationId: session.conversationId }), {
      cwd: session.directory, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.processes.set(sessionId, child);
    void this.options.persistProcess?.(taskId, child.pid ?? null, 'running', null, this.executablePath);
    let stdoutBuffer = '';
    let stderr = '';
    let resultStatus = '';
    let resultResponse = '';
    let resultError = '';
    let sawTextDelta = false;
    let settled = false;
    const timer = setTimeout(() => { this.timedOutSessions.add(sessionId); void terminateOwnedProcess(child); }, timeoutMs + 5000);
    timer.unref?.();
    const handle = (line: string) => {
      const event = parseAntigravityEvent(line);
      if (event.conversationId) session.conversationId = event.conversationId;
      if (event.kind === 'output') { sawTextDelta = true; void this.options.emit?.('AGENT_OUTPUT', { agentId: this.id, projectId, taskId, sessionId, output: event.text }); }
      else if (event.kind === 'tool') void this.options.emit?.('AGENT_OUTPUT', { agentId: this.id, projectId, taskId, sessionId, output: `tool: ${event.name}` });
      else if (event.kind === 'error') void this.options.emit?.('AGENT_ERROR', { agentId: this.id, projectId, taskId, sessionId, message: event.message });
      else if (event.kind === 'result') {
        resultStatus = event.status; resultResponse = event.response; resultError = event.error;
        if (event.error) void this.options.emit?.('AGENT_ERROR', { agentId: this.id, projectId, taskId, sessionId, message: event.error });
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > 2_000_000) stdoutBuffer = stdoutBuffer.slice(-1_000_000);
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) handle(line);
    });
    child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-12000); });
    child.once('error', (error) => { stderr = (stderr + error.message).slice(-12000); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      this.processes.delete(sessionId);
      if (stdoutBuffer.trim()) handle(stdoutBuffer);
      if (settled) return;
      settled = true;
      const cancelled = this.cancelledSessions.delete(sessionId);
      const timedOut = this.timedOutSessions.delete(sessionId);
      const timeoutText = timedOut ? 'Antigravity task exceeded the configured timeout; the owned process was terminated.' : '';
      const failureText = [resultError, stderr, timeoutText].filter(Boolean).join(' | ').slice(0, 4000);
      const status = cancelled || resultStatus === 'CANCELED' || resultStatus === 'INTERRUPTED' || (signal && !timedOut)
        ? 'cancelled' : code === 0 && (resultStatus === 'SUCCESS' || !resultStatus) ? 'completed' : 'failed';
      session.status = status;
      session.endedAt = new Date().toISOString();
      if (!sawTextDelta && status === 'completed' && resultResponse) void this.options.emit?.('AGENT_OUTPUT', { agentId: this.id, projectId, taskId, sessionId, output: resultResponse.slice(0, 20000) });
      this.lastError = status === 'failed'
        ? `${classifyAntigravityError(failureText || resultStatus || 'execution')}: ${failureText || `Antigravity exited with code ${code}`}`.slice(0, 4000)
        : null;
      void this.options.persistProcess?.(taskId, child.pid ?? null, status === 'failed' ? 'failed' : 'stopped', this.lastError, this.executablePath);
      void this.options.persistSession?.(publicSession(session), session.directory, taskId);
      void this.options.emit?.(status === 'failed' ? 'AGENT_ERROR' : 'TASK_UPDATED', {
        agentId: this.id, projectId, taskId, sessionId, status,
        ...(this.lastError ? { message: this.lastError } : {}),
      });
    });
  }

  private probeVersion(executablePath: string): string | null {
    if (this.options.probeVersion) return this.options.probeVersion(executablePath);
    const result = spawnSync(executablePath, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 8000, shell: false });
    const line = `${result.stdout ?? ''}`.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? '';
    return /^\d+\.\d+\.\d+/.test(line) ? line : null;
  }

  private probeModels(executablePath: string): string[] {
    if (this.options.probeModels) return this.options.probeModels(executablePath);
    const result = spawnSync(executablePath, ['models'], { encoding: 'utf8', windowsHide: true, timeout: 20000, shell: false });
    if (result.status !== 0) return [];
    return `${result.stdout ?? ''}`.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[0] ?? '').filter((slug) => /^[a-z0-9][a-z0-9._-]{1,79}$/i.test(slug));
  }

  private async findExecutable(): Promise<string | null> {
    if (this.executablePath) {
      try { await access(this.executablePath, constants.F_OK); return this.executablePath; }
      catch { this.executablePath = null; }
    }
    const candidates: string[] = [];
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    const found = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['agy'], { encoding: 'utf8', windowsHide: true, timeout: 5000, shell: false });
    if (found.status === 0) candidates.push(...`${found.stdout ?? ''}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
    for (const candidate of candidates) {
      try { await access(candidate, constants.F_OK); return candidate; } catch { continue; }
    }
    return null;
  }
}

function publicSession(session: SessionRecord): AgentSession {
  return { id: session.id, agentId: session.agentId, projectId: session.projectId, status: session.status, startedAt: session.startedAt, endedAt: session.endedAt };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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
