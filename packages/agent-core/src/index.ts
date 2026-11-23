import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AgentCapability, AgentDescriptor, AgentSession } from '@dualforge/shared';
export * from './adapters/freebuff/index.js';

export interface AgentDiscoveryResult {
  detected: boolean;
  executablePath: string | null;
  message: string;
  version?: string | null;
  authenticated?: boolean;
}

export interface AgentAdapter {
  readonly id: string;
  readonly name: string;
  readonly integrationType: AgentDescriptor['integrationType'];
  readonly capabilities: AgentCapability[];
  readonly supportLevel?: AgentDescriptor['supportLevel'];
  readonly integrationDetails?: string;
  readonly isConnected: boolean;
  discover(): Promise<AgentDiscoveryResult>;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  startSession(projectDirectory: string): Promise<AgentSession>;
  cancelSession(sessionId: string): Promise<void>;
}

export class AgentRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    if (this.adapters.has(adapter.id)) throw new Error(`Adapter already registered: ${adapter.id}`);
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): AgentAdapter | undefined { return this.adapters.get(id); }
  list(): AgentAdapter[] { return [...this.adapters.values()]; }
}

export interface ManualAgentRegistration {
  id: string;
  name: string;
  command: string;
  executablePaths?: string[];
}

export class AgentDiscoveryService {
  private readonly registrations = new Map<string, ManualAgentRegistration>();

  constructor(private readonly configuredPaths: string[] = []) {}

  async discoverCommands(commands: string[]): Promise<Array<{ command: string; detected: boolean; executablePath: string | null; supportLevel: 'unsupported' }>> {
    const output: Array<{ command: string; detected: boolean; executablePath: string | null; supportLevel: 'unsupported' }> = [];
    for (const command of commands) {
      const registration = [...this.registrations.values()].find((entry) => entry.command === command);
      const paths = [...(registration?.executablePaths ?? []), ...this.configuredPaths];
      let executablePath: string | null = null;
      for (const directory of paths) {
        for (const candidate of process.platform === 'win32' ? [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`] : [command]) {
          const candidatePath = path.resolve(directory, candidate);
          try { await access(candidatePath, constants.F_OK); executablePath = candidatePath; break; }
          catch { continue; }
        }
        if (executablePath) break;
      }
      if (!executablePath && !paths.length) {
        const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [command], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000 });
        if (result.status === 0) executablePath = result.stdout.split(/\r?\n/)[0]?.trim() || null;
      }
      output.push({ command, detected: executablePath !== null, executablePath, supportLevel: 'unsupported' });
    }
    return output;
  }

  registerManually(registration: ManualAgentRegistration): void {
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(registration.id)) throw new Error('Agent ID contains unsupported characters');
    if (!registration.name.trim() || registration.name.length > 100) throw new Error('Agent name must contain 1–100 characters');
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(registration.command)) throw new Error('Agent command must be a simple executable name');
    if (this.registrations.has(registration.id)) throw new Error(`Agent already registered: ${registration.id}`);
    this.registrations.set(registration.id, { ...registration, name: registration.name.trim() });
  }

  listManualRegistrations(): ManualAgentRegistration[] { return [...this.registrations.values()]; }
}

export class AgentManager {
  constructor(private readonly registry: AgentRegistry) {}

  async discoverAll(): Promise<AgentDescriptor[]> {
    return Promise.all(this.registry.list().map(async (adapter): Promise<AgentDescriptor> => {
      const result = await adapter.discover();
      return {
        id: adapter.id,
        name: adapter.name,
        integrationType: adapter.integrationType,
        detectionState: result.detected ? 'detected' : 'not-found',
        connectionStatus: adapter.isConnected ? 'connected' : 'disconnected',
        supportLevel: result.authenticated === false ? 'limited' : adapter.supportLevel ?? (adapter.integrationType === 'mock' ? 'limited' : 'unsupported'),
        executablePath: result.executablePath,
        capabilities: adapter.capabilities,
        available: result.detected,
        updatedAt: new Date().toISOString(),
        ...(result.version !== undefined ? { version: result.version } : {}),
        ...(result.authenticated !== undefined ? { integrationDetails: result.authenticated ? 'Authentication ready' : 'Authentication required' } : {}),
        ...(adapter.integrationDetails ? { integrationDetails: adapter.integrationDetails } : {}),
      };
    }));
  }
}

export class MockAgentAdapter implements AgentAdapter {
  readonly id = 'mock-agent';
  readonly name = 'Mock Agent';
  readonly integrationType = 'mock' as const;
  readonly capabilities: AgentCapability[] = ['task-submission', 'streaming-output', 'cancellation', 'session-discovery'];
  private connected = false;
  get isConnected(): boolean { return this.connected; }
  private readonly sessions = new Map<string, AgentSession>();

  async discover(): Promise<AgentDiscoveryResult> {
    return { detected: true, executablePath: null, message: 'Built-in mock adapter; no external executable.' };
  }

  async connect(): Promise<void> { this.connected = true; }
  async disconnect(): Promise<void> { this.connected = false; }

  async startSession(projectDirectory: string): Promise<AgentSession> {
    if (!this.connected) throw new Error('Mock adapter is not connected');
    const session: AgentSession = {
      id: crypto.randomUUID(), agentId: this.id, projectId: null, status: 'running',
      startedAt: new Date().toISOString(), endedAt: null,
    };
    this.sessions.set(session.id, session);
    void projectDirectory;
    return session;
  }

  async cancelSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found');
    this.sessions.set(sessionId, { ...session, status: 'cancelled', endedAt: new Date().toISOString() });
  }
}
