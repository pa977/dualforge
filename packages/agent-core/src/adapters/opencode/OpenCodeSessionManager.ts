import { randomUUID } from 'node:crypto';
import type { AgentSession } from '@dualforge/shared';
import { OpenCodeClient } from './OpenCodeClient.js';
import type { OpenCodeSessionStatus } from './OpenCodeTypes.js';

export class OpenCodeSessionManager {
  private readonly sessions = new Map<string, OpenCodeSessionStatus>();

  constructor(private readonly client: OpenCodeClient) {}

  async create(project: { id: string; directory: string }, title: string, taskId: string | null = null): Promise<OpenCodeSessionStatus> {
    const remote = await this.client.createSession(project.directory, title);
    const session: OpenCodeSessionStatus = {
      id: randomUUID(), openCodeSessionId: remote.id, projectId: project.id, directory: project.directory,
      taskId, status: 'idle', startedAt: new Date().toISOString(), endedAt: null, lastOutput: '',
    };
    this.sessions.set(session.id, session);
    return { ...session };
  }

  restore(session: OpenCodeSessionStatus): void { this.sessions.set(session.id, { ...session }); }

  get(id: string): OpenCodeSessionStatus | undefined {
    const value = this.sessions.get(id);
    return value ? { ...value } : undefined;
  }

  findByRemoteId(id: string): OpenCodeSessionStatus | undefined {
    const value = [...this.sessions.values()].find((session) => session.openCodeSessionId === id);
    return value ? { ...value } : undefined;
  }

  list(): OpenCodeSessionStatus[] { return [...this.sessions.values()].map((session) => ({ ...session })); }

  update(id: string, changes: Partial<OpenCodeSessionStatus>): OpenCodeSessionStatus {
    const existing = this.sessions.get(id);
    if (!existing) throw new Error('OpenCode session was not found');
    const updated = { ...existing, ...changes };
    this.sessions.set(id, updated);
    return { ...updated };
  }

  toAgentSession(session: OpenCodeSessionStatus): AgentSession {
    return { id: session.id, agentId: 'opencode', projectId: session.projectId, status: session.status === 'running' || session.status === 'idle' ? 'running' : session.status, startedAt: session.startedAt, endedAt: session.endedAt };
  }
}
