import type { AgentCapability, AgentSession } from '@dualforge/shared';
import type { AgentAdapter, AgentDiscoveryResult } from '../../index.js';
import { FreebuffDiscovery, type FreebuffDiscoveryOptions } from './FreebuffDiscovery.js';
import type { FreebuffCapabilities, FreebuffStatus } from './FreebuffTypes.js';

export class AgentCapabilityError extends Error {
  readonly code = 'AGENT_CAPABILITY_UNSUPPORTED';
  constructor(readonly agentId: string, readonly operation: string, message: string) {
    super(message);
    this.name = 'AgentCapabilityError';
  }
}

const LIMITATION = 'Freebuff CLI is interactive only. Its official interface does not expose headless task submission, session control, streaming, or cancellation; DualForge will not drive its TUI.';

export class FreebuffAdapter implements AgentAdapter {
  readonly id = 'freebuff';
  readonly name = 'Freebuff';
  readonly integrationType = 'cli' as const;
  readonly supportLevel = 'limited' as const;
  readonly capabilities: AgentCapability[] = [];
  readonly integrationDetails = LIMITATION;
  private readonly discovery: FreebuffDiscovery;
  private installation: Awaited<ReturnType<FreebuffDiscovery['detectInstallation']>> | null = null;

  constructor(options: FreebuffDiscoveryOptions = {}) { this.discovery = new FreebuffDiscovery(options); }

  get isConnected(): boolean { return false; }

  async discover(): Promise<AgentDiscoveryResult> {
    this.installation = await this.discovery.detectInstallation();
    return {
      detected: this.installation.detected,
      executablePath: this.installation.executablePath,
      message: this.installation.message,
    };
  }

  async detectInstallation(): Promise<Awaited<ReturnType<FreebuffDiscovery['detectInstallation']>>> {
    this.installation = await this.discovery.detectInstallation();
    return { ...this.installation };
  }

  async getVersion(): Promise<string | null> {
    this.installation ??= await this.discovery.detectInstallation();
    return this.installation.version;
  }

  async inspectCapabilities(): Promise<FreebuffCapabilities> {
    this.installation ??= await this.discovery.detectInstallation();
    return {
      detected: this.installation.detected,
      version: this.installation.version,
      supportLevel: 'limited',
      capabilities: [],
      supportedActions: ['detectInstallation', 'inspectCapabilities'],
      unsupportedOperations: ['connect', 'start', 'createSession', 'submitTask', 'streamEvents', 'cancelTask', 'getSessions'],
      interface: this.installation.detected ? 'interactive-cli' : 'not-installed',
      explanation: this.installation.detected ? LIMITATION : 'Freebuff was not detected. ' + LIMITATION,
    };
  }

  async getStatus(): Promise<FreebuffStatus> {
    const installation = await this.detectInstallation();
    return {
      detectionState: installation.detected ? 'detected' : 'not-found',
      executablePath: installation.executablePath,
      version: installation.version,
      connectionStatus: 'disconnected',
      supportLevel: 'limited',
      capabilities: [],
      integrationDetails: LIMITATION,
    };
  }

  async connect(): Promise<void> { this.unsupported('connect'); }
  async startSession(_projectDirectory: string): Promise<AgentSession> { return this.unsupported('start'); }
  async cancelSession(_sessionId: string): Promise<void> { this.unsupported('cancelTask'); }
  async createSession(_project: { id: string; directory: string }, _title: string): Promise<never> { return this.unsupported('createSession'); }
  async submitTask(_sessionId: string, _projectId: string, _taskId: string, _directory: string, _instruction: string): Promise<never> { return this.unsupported('submitTask'); }
  async *streamEvents(_signal?: AbortSignal): AsyncGenerator<never> { this.unsupported('streamEvents'); }
  async cancelTask(_taskId: string): Promise<never> { return this.unsupported('cancelTask'); }
  async getSessions(): Promise<never> { return this.unsupported('getSessions'); }
  async getErrors(): Promise<string[]> { return []; }
  async disconnect(): Promise<void> { /* No Freebuff process is owned or started by this adapter. */ }

  private unsupported<T>(operation: string): T {
    throw new AgentCapabilityError(this.id, operation, `Freebuff ${operation} is unavailable: ${LIMITATION}`);
  }
}
