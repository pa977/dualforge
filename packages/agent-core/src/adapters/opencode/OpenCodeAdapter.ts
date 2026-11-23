import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import type { AgentCapability, AgentDescriptor, AgentSession, EventType } from '@dualforge/shared';
import type { AgentAdapter, AgentDiscoveryResult } from '../../index.js';
import { OpenCodeClient } from './OpenCodeClient.js';
import { mapOpenCodeEvent } from './OpenCodeEventMapper.js';
import { OpenCodeProcessManager } from './OpenCodeProcessManager.js';
import { OpenCodeSessionManager } from './OpenCodeSessionManager.js';
import type { OpenCodeIntegrationStatus, OpenCodeModelRef, OpenCodeOwnedProcessStatus, OpenCodeSessionStatus } from './OpenCodeTypes.js';

export interface OpenCodeAdapterOptions {
  executablePath?: string | null;
  hostname?: string;
  port?: number;
  model?: OpenCodeModelRef | null;
  autoApprovePermissions?: boolean;
  clientFactory?: (endpoint: string) => OpenCodeClient;
  processManagerFactory?: (port?: number) => OpenCodeProcessManager;
  persistAgent?: (agent: AgentDescriptor) => Promise<void>;
  persistSession?: (session: ReturnType<OpenCodeSessionManager['toAgentSession']>, remoteSessionId: string, directory: string, taskId: string | null, status: string, lastOutput: string) => Promise<void>;
  persistProcess?: (status: OpenCodeOwnedProcessStatus) => Promise<void>;
  initialSessions?: OpenCodeSessionStatus[];
  persistTaskStatus?: (taskId: string, status: 'in_progress' | 'failed' | 'cancelled', reason?: string) => Promise<void>;
  completeTask?: (taskId: string, projectId: string, sessionId: string, agentId: string) => Promise<void>;
  emit: (event: EventType, payload: Record<string, unknown>) => Promise<void>;
}

interface EventStream {
  abort: AbortController;
  loop: Promise<void>;
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly id = 'opencode';
  readonly name = 'OpenCode';
  readonly integrationType = 'cli' as const;
  readonly supportLevel = 'supported' as const;
  readonly integrationDetails = 'DualForge owns a loopback OpenCode server and controls its sessions, tasks, streaming, and cancellation.';
  readonly capabilities: AgentCapability[] = ['task-submission', 'streaming-output', 'cancellation', 'session-discovery', 'process-management'];
  private processManager: OpenCodeProcessManager;
  private client: OpenCodeClient | null = null;
  private sessions: OpenCodeSessionManager | null = null;
  private readonly eventStreams = new Map<string, EventStream>();
  private readonly deliveredEventIds = new Set<string>();
  private readonly userMessages = new Set<string>();
  private readonly textProgress = new Map<string, string>();
  private connected = false;
  private connecting: Promise<void> | null = null;
  private detection: ReturnType<typeof OpenCodeProcessManager.discover> | null = null;
  private detectedAt = 0;
  private lastError: string | null = null;
  private version: string | null = null;
  private executablePath: string | null = null;
  private readonly options: OpenCodeAdapterOptions;
  private readonly baseAgentStatus: AgentDescriptor = {
    id: 'opencode', name: 'OpenCode', integrationType: 'cli', detectionState: 'unknown', connectionStatus: 'disconnected',
    supportLevel: 'supported', executablePath: null, capabilities: ['task-submission', 'streaming-output', 'cancellation', 'session-discovery', 'process-management'],
    available: false, updatedAt: new Date().toISOString(),
  };

  constructor(options: OpenCodeAdapterOptions) {
    this.options = options;
    this.processManager = this.makeProcessManager(options.port);
  }

  get isConnected(): boolean { return this.connected; }
  get activeSession(): ReturnType<OpenCodeSessionManager['get']> { return this.sessions?.list().find((session) => session.status === 'running' || session.status === 'idle'); }
  getSession(sessionId: string): OpenCodeSessionStatus | undefined { return this.sessions?.get(sessionId); }
  get processStatus() { return this.processManager.getStatus(); }
  get stdout(): string { return this.processManager.getOutput().stdout; }
  get stderr(): string { return this.processManager.getOutput().stderr; }

  async discover(): Promise<AgentDiscoveryResult> {
    if (!this.detection || Date.now() - this.detectedAt > 60000) {
      this.detectedAt = Date.now();
      this.detection = OpenCodeProcessManager.discover(this.options.executablePath);
    }
    const installed = await this.detection;
    this.executablePath = installed.executablePath;
    this.version = installed.version;
    await this.persistAgent({ ...this.getDescriptor(), detectionState: installed.executablePath ? 'detected' : 'not-found', executablePath: installed.executablePath, available: Boolean(installed.executablePath), updatedAt: new Date().toISOString() });
    return { detected: Boolean(installed.executablePath), executablePath: installed.executablePath, message: installed.version ? `OpenCode ${installed.version}` : installed.executablePath ? 'OpenCode detected; version unavailable' : 'OpenCode executable was not found' };
  }

  async connect(): Promise<void> {
    if (this.connected && this.processManager.getStatus().running) return;
    this.connecting ??= this.startConnection().finally(() => { this.connecting = null; });
    await this.connecting;
  }

  private async startConnection(): Promise<void> {
    const discovery = await this.discover();
    if (!discovery.detected) throw new Error('OpenCode is not installed');
    try {
      this.processManager = this.makeProcessManager(this.options.port);
      const process = await this.processManager.start();
      this.client = this.options.clientFactory?.(process.endpoint!) ?? new OpenCodeClient(process.endpoint!);
      const previous = this.sessions?.list() ?? this.options.initialSessions ?? [];
      this.sessions = new OpenCodeSessionManager(this.client);
      for (const session of previous) this.sessions.restore(session);
      this.connected = true;
      this.lastError = null;
      await this.options.persistProcess?.(process);
      await this.persistAgent(this.getDescriptor());
      await this.options.emit('AGENT_CONNECTED', { agentId: this.id, version: process.version, endpoint: process.endpoint });
      for (const session of this.sessions.list()) {
        if (session.status === 'running' || session.status === 'idle') this.ensureEventStream(session.directory);
      }
    } catch (error) {
      this.connected = false;
      this.lastError = error instanceof Error ? error.message : 'OpenCode connection failed';
      await this.persistAgent(this.getDescriptor());
      await this.options.emit('AGENT_ERROR', { agentId: this.id, message: this.lastError });
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    await this.stop();
  }

  async stop(): Promise<void> {
    await this.connecting?.catch(() => undefined);
    for (const stream of this.eventStreams.values()) stream.abort.abort();
    await Promise.allSettled([...this.eventStreams.values()].map((stream) => stream.loop));
    this.eventStreams.clear();
    const wasRunning = this.processManager.getStatus().running;
    await this.processManager.stop();
    this.connected = false;
    this.userMessages.clear();
    this.textProgress.clear();
    await this.persistAgent(this.getDescriptor());
    await this.options.persistProcess?.(this.processManager.getStatus());
    if (wasRunning) await this.options.emit('AGENT_STOPPED', { agentId: this.id, reason: 'stopped-by-dualforge' });
    await this.options.emit('AGENT_DISCONNECTED', { agentId: this.id });
    await this.persistAgent(this.getDescriptor());
  }

  async createSession(project: { id: string; directory: string }, title: string, taskId: string | null = null): Promise<ReturnType<OpenCodeSessionManager['get']>> {
    if (!this.connected || !this.sessions) throw new Error('OpenCode is not connected');
    const canonical = await this.validateDirectory(project.directory);
    const session = await this.sessions.create({ id: project.id, directory: canonical }, title, taskId);
    this.ensureEventStream(canonical);
    await this.options.persistSession?.(this.sessions.toAgentSession(session), session.openCodeSessionId, session.directory, taskId, session.status, session.lastOutput);
    await this.options.emit('AGENT_STARTED', { agentId: this.id, sessionId: session.id, projectId: project.id });
    return session;
  }

  async submitTask(sessionId: string, projectId: string, taskId: string, directory: string, instruction: string): Promise<void> {
    if (!this.client || !this.sessions) throw new Error('OpenCode is not connected');
    if (!instruction.trim() || instruction.length > 20000) throw new Error('Task instruction must contain 1-20000 characters');
    const canonical = await this.validateDirectory(directory);
    const session = this.sessions.get(sessionId);
    if (!session || session.projectId !== projectId || session.directory !== canonical) throw new Error('OpenCode session is not bound to the selected project');
    if (session.status === 'running') throw new Error('This session already has a running task');
    this.ensureEventStream(canonical);
    this.sessions.update(sessionId, { status: 'running', taskId, endedAt: null });
    if (this.options.persistTaskStatus) await this.options.persistTaskStatus(taskId, 'in_progress');
    else await this.options.emit('TASK_UPDATED', { taskId, status: 'in_progress', agentId: this.id, projectId, sessionId });
    const runningSession = this.sessions.get(sessionId)!;
    await this.options.persistSession?.(this.sessions.toAgentSession(runningSession), runningSession.openCodeSessionId, canonical, taskId, runningSession.status, runningSession.lastOutput);
    try {
      await this.client.promptAsync(session.openCodeSessionId, canonical, instruction, this.options.model ?? null);
    } catch (error) {
      const failed = this.sessions.update(sessionId, { status: 'failed', endedAt: new Date().toISOString() });
      await this.options.persistSession?.(this.sessions.toAgentSession(failed), failed.openCodeSessionId, canonical, taskId, failed.status, failed.lastOutput);
      await this.options.persistTaskStatus?.(taskId, 'failed', error instanceof Error ? error.message : 'OpenCode task submission failed');
      this.lastError = error instanceof Error ? error.message : 'OpenCode task submission failed';
      await this.options.emit('AGENT_ERROR', { agentId: this.id, projectId, sessionId, taskId, message: this.lastError });
      throw error;
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    if (!this.client || !this.sessions) throw new Error('OpenCode is not connected');
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('OpenCode session was not found');
    await this.client.abort(session.openCodeSessionId, session.directory);
    const cancelled = this.sessions.update(sessionId, { status: 'cancelled', endedAt: new Date().toISOString() });
    await this.options.persistSession?.(this.sessions.toAgentSession(cancelled), cancelled.openCodeSessionId, cancelled.directory, cancelled.taskId, cancelled.status, cancelled.lastOutput);
    if (session.taskId) {
      if (this.options.persistTaskStatus) await this.options.persistTaskStatus(session.taskId, 'cancelled');
      else await this.options.emit('TASK_UPDATED', { taskId: session.taskId, status: 'cancelled', agentId: this.id, projectId: session.projectId, sessionId });
    }
    await this.options.emit('AGENT_STOPPED', { agentId: this.id, sessionId, projectId: session.projectId });
  }

  async startSession(projectDirectory: string): Promise<AgentSession> {
    if (!this.connected) throw new Error('OpenCode is not connected');
    const project = { id: `path:${path.resolve(projectDirectory)}`, directory: await this.validateDirectory(projectDirectory) };
    const session = await this.createSession(project, path.basename(project.directory));
    if (!session) throw new Error('OpenCode did not return a session');
    return this.sessions!.toAgentSession(session);
  }

  async getHistory(sessionId: string): Promise<unknown[]> {
    if (!this.client || !this.sessions) throw new Error('OpenCode is not connected');
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('OpenCode session was not found');
    return this.client.messages(session.openCodeSessionId, session.directory);
  }

  getIntegrationStatus(): OpenCodeIntegrationStatus {
    const discovered = this.executablePath ? { detected: true as const } : { detected: false as const };
    return {
      installed: discovered.detected,
      executablePath: this.executablePath,
      version: this.version ?? this.processManager.getStatus().version,
      supportedVersion: this.isSupportedVersion(this.version ?? this.processManager.getStatus().version),
      process: this.processManager.getStatus(),
      session: this.activeSession ?? null,
      error: this.lastError ?? this.processManager.getStatus().lastError,
    };
  }

  private makeProcessManager(port?: number): OpenCodeProcessManager {
    if (this.options.processManagerFactory) return this.options.processManagerFactory(port);
    const executablePath = this.executablePath ?? this.options.executablePath;
    return new OpenCodeProcessManager({ ...(executablePath !== undefined ? { executablePath } : {}), ...(port ? { port } : {}), hostname: this.options.hostname ?? '127.0.0.1', onUnexpectedExit: (message) => { this.connected = false; this.lastError = message; void Promise.allSettled([this.options.persistProcess?.(this.processManager.getStatus()) ?? Promise.resolve(), this.options.emit('AGENT_ERROR', { agentId: this.id, message }), this.persistAgent(this.getDescriptor())]); } });
  }

  private ensureEventStream(directory: string): void {
    if (!this.client || this.eventStreams.has(directory)) return;
    const abort = new AbortController();
    const loop = this.runEventStream(directory, abort.signal);
    this.eventStreams.set(directory, { abort, loop });
  }

  private async runEventStream(directory: string, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < 5 && !signal.aborted && this.connected; attempt += 1) {
      try {
        await this.consumeEvents(directory, signal);
        if (!signal.aborted) throw new Error('OpenCode event stream closed unexpectedly');
      } catch (error) {
        if (signal.aborted) return;
        this.lastError = error instanceof Error ? error.message : 'OpenCode event stream disconnected';
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (attempt + 1), 5000)));
      }
    }
    if (signal.aborted) return;
    this.eventStreams.delete(directory);
    await this.options.emit('AGENT_ERROR', { agentId: this.id, message: this.lastError ?? 'OpenCode event stream could not reconnect' }).catch(() => undefined);
  }

  private async consumeEvents(directory: string, signal: AbortSignal): Promise<void> {
    if (!this.client) return;
    for await (const input of this.client.events(signal, directory)) {
      const outer = input as { payload?: { type?: string; properties?: Record<string, unknown> }; type?: string; properties?: Record<string, unknown> };
      const payload = outer.payload && typeof outer.payload === 'object' ? outer.payload : outer;
      const eventType = String(payload.type ?? '');
      const properties = (payload.properties ?? {}) as Record<string, unknown>;
      const remoteSessionId = (properties.sessionID as string | undefined) ?? ((properties.session as { id?: string } | undefined)?.id) ?? ((properties.info as { id?: string } | undefined)?.id);

      if (eventType === 'message.updated') {
        const info = properties.info as { id?: string; role?: string } | undefined;
        if (info?.id && info.role === 'user') this.userMessages.add(info.id);
        continue;
      }
      if (eventType === 'permission.asked') { await this.handlePermissionRequest(properties); continue; }
      if (eventType === 'permission.v2.asked') { await this.handlePermissionRequestV2(properties); continue; }
      if (eventType === 'permission.replied' || eventType === 'permission.v2.replied' || eventType === 'session.updated' || eventType === 'session.created') continue;

      const session = remoteSessionId ? this.sessions?.findByRemoteId(remoteSessionId) : (this.sessions?.list() ?? []).find((entry) => entry.status === 'running' || entry.status === 'idle');
      if (!session) continue;
      const mapped = mapOpenCodeEvent(input, { agentId: this.id, projectId: session.projectId, openCodeSessionId: session.openCodeSessionId, dualForgeSessionId: session.id, taskId: session.taskId, directory: session.directory });
      if (!mapped || (mapped.sourceEventId && this.deliveredEventIds.has(mapped.sourceEventId))) continue;
      if (mapped.sourceEventId) {
        this.deliveredEventIds.add(mapped.sourceEventId);
        if (this.deliveredEventIds.size > 5000) this.deliveredEventIds.delete(this.deliveredEventIds.values().next().value as string);
      }

      let updatedSession = session;
      let serviceHandled = false;
      if (mapped.type === 'AGENT_OUTPUT') {
        const output = this.streamOutput(eventType, properties, (mapped.payload as { output?: string }).output ?? '');
        if (!output) continue;
        updatedSession = this.sessions!.update(session.id, { lastOutput: (session.lastOutput + output).slice(-20000) });
      }
      if (mapped.type === 'TASK_UPDATED' && session.taskId) {
        const status = (mapped.payload as { status: string }).status;
        if (status === 'in_progress') updatedSession = this.sessions!.update(session.id, { status: 'running' });
        if (this.options.persistTaskStatus) { await this.options.persistTaskStatus(session.taskId, status as 'in_progress' | 'failed' | 'cancelled'); serviceHandled = true; }
      }
      if (mapped.type === 'TASK_COMPLETED' && session.taskId) {
        if (session.status !== 'running') continue;
        updatedSession = this.sessions!.update(session.id, { status: 'completed', endedAt: new Date().toISOString() });
        if (this.options.completeTask) { await this.options.completeTask(session.taskId, session.projectId, session.id, this.id); serviceHandled = true; }
      }
      if (mapped.type === 'AGENT_ERROR') {
        if (session.status === 'running') {
          updatedSession = this.sessions!.update(session.id, { status: 'failed', endedAt: new Date().toISOString() });
          if (session.taskId) await this.options.persistTaskStatus?.(session.taskId, 'failed', (mapped.payload as { message?: string }).message);
        }
        this.lastError = (mapped.payload as { message?: string }).message ?? this.lastError;
      }
      await this.options.persistSession?.(this.sessions!.toAgentSession(updatedSession), updatedSession.openCodeSessionId, updatedSession.directory, updatedSession.taskId, updatedSession.status, updatedSession.lastOutput);
      if (!serviceHandled) await this.options.emit(mapped.type, { ...mapped.payload, projectId: session.projectId, sessionId: session.id, openCodeSessionId: session.openCodeSessionId, taskId: session.taskId, sourceEventId: mapped.sourceEventId });
    }
  }

  private streamOutput(eventType: string, properties: Record<string, unknown>, mappedOutput: string): string {
    if (eventType === 'message.part.updated') {
      const part = properties.part as { id?: string; messageID?: string; text?: string } | undefined;
      if (part?.messageID && this.userMessages.has(part.messageID)) return '';
      const text = part?.text ?? '';
      const previous = part?.id ? this.textProgress.get(part.id) ?? '' : '';
      const output = text.startsWith(previous) ? text.slice(previous.length) : text;
      if (part?.id) this.textProgress.set(part.id, text);
      return output;
    }
    if (eventType === 'message.part.delta') {
      const messageID = properties.messageID as string | undefined;
      if (messageID && this.userMessages.has(messageID)) return '';
      const partID = properties.partID as string | undefined;
      if (partID && mappedOutput) this.textProgress.set(partID, (this.textProgress.get(partID) ?? '') + mappedOutput);
    }
    return mappedOutput;
  }

  private async handlePermissionRequest(properties: Record<string, unknown>): Promise<void> {
    if (this.options.autoApprovePermissions === false) return;
    const remoteSessionId = String(properties.sessionID ?? '');
    const permissionId = String(properties.id ?? '');
    const session = remoteSessionId ? this.sessions?.findByRemoteId(remoteSessionId) : undefined;
    if (!session || !permissionId || session.status !== 'running' || !this.client) return;
    try {
      await this.client.respondPermission(session.openCodeSessionId, permissionId, session.directory, 'once');
    } catch (error) {
      await this.failFromPermission(session, error);
    }
  }

  private async handlePermissionRequestV2(properties: Record<string, unknown>): Promise<void> {
    if (this.options.autoApprovePermissions === false) return;
    const remoteSessionId = String(properties.sessionID ?? '');
    const requestId = String(properties.id ?? '');
    const session = remoteSessionId ? this.sessions?.findByRemoteId(remoteSessionId) : undefined;
    if (!session || !requestId || session.status !== 'running' || !this.client) return;
    try {
      await this.client.respondPermissionV2(session.openCodeSessionId, requestId, 'once');
    } catch (error) {
      await this.failFromPermission(session, error);
    }
  }

  private async failFromPermission(session: OpenCodeSessionStatus, error: unknown): Promise<void> {
    this.lastError = error instanceof Error ? error.message : 'OpenCode permission request could not be answered';
    const failed = this.sessions!.update(session.id, { status: 'failed', endedAt: new Date().toISOString() });
    if (session.taskId) await this.options.persistTaskStatus?.(session.taskId, 'failed', error instanceof Error ? error.message : 'OpenCode reported a task failure');
    await this.options.persistSession?.(this.sessions!.toAgentSession(failed), failed.openCodeSessionId, failed.directory, failed.taskId, failed.status, failed.lastOutput);
    await this.options.emit('AGENT_ERROR', { agentId: this.id, projectId: session.projectId, sessionId: session.id, taskId: session.taskId, message: this.lastError });
  }

  private async validateDirectory(directory: string): Promise<string> {
    const canonical = await import('node:fs/promises').then(async ({ realpath, access }) => {
      const result = await realpath(directory);
      await access(result, constants.R_OK | constants.W_OK);
      return result;
    });
    return canonical;
  }

  private getDescriptor(): AgentDescriptor {
    return { ...this.baseAgentStatus, detectionState: this.executablePath ? 'detected' : 'not-found', connectionStatus: this.connected ? 'connected' : 'disconnected', executablePath: this.executablePath, available: Boolean(this.executablePath), updatedAt: new Date().toISOString() };
  }

  private async persistAgent(agent: AgentDescriptor): Promise<void> { await this.options.persistAgent?.(agent); }

  private isSupportedVersion(version: string | null): boolean {
    if (!version) return false;
    const major = Number(version.split('.')[0]);
    return Number.isInteger(major) && major >= 1 && major < 2;
  }
}

