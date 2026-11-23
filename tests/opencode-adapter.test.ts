import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeAdapter } from '@dualforge/agent-core/adapters/opencode';
import type { OpenCodeClient } from '../packages/agent-core/src/adapters/opencode/OpenCodeClient';
import { OpenCodeProcessManager } from '../packages/agent-core/src/adapters/opencode/OpenCodeProcessManager';

function fakeEventQueue() {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  const push = (event: unknown) => { queue.push(event); const resume = wake; wake = undefined; resume?.(); };
  async function* events(signal: AbortSignal): AsyncGenerator<unknown> {
    while (!signal.aborted) {
      if (!queue.length) {
        await new Promise<void>((resolve) => { wake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }); });
        continue;
      }
      yield queue.shift();
    }
  }
  return { push, events };
}

describe('OpenCode adapter lifecycle', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('binds sessions to the selected project, streams assistant output, auto-approves permissions, and completes the task', async () => {
    const projectDirectory = await mkdtemp(path.join(os.tmpdir(), 'df-adapter-project-'));
    const otherDirectory = await mkdtemp(path.join(os.tmpdir(), 'df-adapter-other-'));
    vi.spyOn(OpenCodeProcessManager, 'discover').mockResolvedValue({ executablePath: process.platform === 'win32' ? 'C:\\fake\\opencode.cmd' : '/fake/opencode', version: '1.2.3' });
    const processStatus = { running: true, pid: 111, endpoint: 'http://127.0.0.1:9999', version: '1.2.3', lastError: null, startedAt: new Date().toISOString() };
    const processManager = {
      start: vi.fn(async () => processStatus), stop: vi.fn(async () => undefined),
      getStatus: vi.fn(() => ({ ...processStatus })), getOutput: vi.fn(() => ({ stdout: '', stderr: '' })),
    } as unknown as OpenCodeProcessManager;
    const eventQueue = fakeEventQueue();
    const client = {
      createSession: vi.fn(async (directory: string) => ({ id: 'ses_remote', directory })),
      promptAsync: vi.fn(async () => undefined), prompt: vi.fn(), abort: vi.fn(async () => undefined), messages: vi.fn(async () => []),
      respondPermission: vi.fn(async () => undefined), respondPermissionV2: vi.fn(async () => undefined), events: eventQueue.events,
    } as unknown as OpenCodeClient;
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const persistedTasks: Array<{ taskId: string; status: string }> = [];
    const persistedSessions: string[] = [];
    const completed: Array<unknown[]> = [];
    const adapter = new OpenCodeAdapter({
      model: { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' },
      clientFactory: () => client,
      processManagerFactory: () => processManager,
      emit: async (type, payload) => { emitted.push({ type, payload }); },
      persistAgent: async () => undefined,
      persistProcess: async () => undefined,
      persistSession: async (_session, _remote, _directory, _task, status) => { persistedSessions.push(status); },
      persistTaskStatus: async (taskId, status) => { persistedTasks.push({ taskId, status }); },
      completeTask: async (...args) => { completed.push(args); },
    });

    try {
      await Promise.all([adapter.connect(), adapter.connect()]);
      expect(processManager.start).toHaveBeenCalledTimes(1);
      const session = await adapter.createSession({ id: 'project-1', directory: projectDirectory }, 'Test');
      expect(session).toBeDefined();
      const canonical = await realpath(projectDirectory);
      const otherCanonical = await realpath(otherDirectory);

      await expect(adapter.submitTask(session!.id, 'other-project', 'task-1', projectDirectory, 'work')).rejects.toThrow(/not bound/);
      await expect(adapter.submitTask(session!.id, 'project-1', 'task-1', otherCanonical, 'work')).rejects.toThrow(/not bound/);
      await adapter.submitTask(session!.id, 'project-1', 'task-1', projectDirectory, 'do work');
      await expect(adapter.submitTask(session!.id, 'project-1', 'duplicate', projectDirectory, 'duplicate')).rejects.toThrow('already has a running task');
      expect(client.promptAsync).toHaveBeenCalledWith('ses_remote', canonical, 'do work', { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' });

      eventQueue.push({ payload: { type: 'message.updated', properties: { info: { id: 'msg_user', role: 'user' } } } });
      eventQueue.push({ payload: { type: 'message.part.delta', properties: { sessionID: 'ses_remote', messageID: 'msg_user', partID: 'prt_user', field: 'text', delta: 'user prompt text' } } });
      eventQueue.push({ payload: { type: 'message.updated', properties: { info: { id: 'msg_assistant', role: 'assistant' } } } });
      eventQueue.push({ payload: { type: 'message.part.delta', properties: { sessionID: 'ses_remote', messageID: 'msg_assistant', partID: 'prt_assistant', field: 'text', delta: 'agent text' } } });
      eventQueue.push({ payload: { type: 'permission.asked', properties: { sessionID: 'ses_remote', id: 'per_1', permission: 'bash', patterns: ['*'], metadata: {}, always: [] } } });
      eventQueue.push({ payload: { type: 'session.idle', properties: { sessionID: 'ses_remote' } } });

      await vi.waitFor(() => expect(completed).toHaveLength(1), { timeout: 5000 });
      const outputs = emitted.filter((event) => event.type === 'AGENT_OUTPUT').map((event) => event.payload.output);
      expect(outputs).toEqual(['agent text']);
      expect(client.respondPermission).toHaveBeenCalledWith('ses_remote', 'per_1', canonical, 'once');
      expect(persistedTasks).toContainEqual({ taskId: 'task-1', status: 'in_progress' });
      expect(persistedSessions).toContain('completed');
      expect(completed[0]).toEqual(['task-1', 'project-1', session!.id, 'opencode']);
      expect(emitted.filter((event) => event.type === 'TASK_COMPLETED')).toHaveLength(0);

      const second = await adapter.createSession({ id: 'project-1', directory: projectDirectory }, 'Cancel test');
      await adapter.submitTask(second!.id, 'project-1', 'task-2', projectDirectory, 'long work');
      await adapter.cancelSession(second!.id);
      expect(client.abort).toHaveBeenCalledWith('ses_remote', canonical);
      expect(persistedTasks).toContainEqual({ taskId: 'task-2', status: 'cancelled' });
      expect(persistedSessions).toContain('cancelled');
    } finally {
      await adapter.stop().catch(() => undefined);
      await rm(projectDirectory, { recursive: true, force: true });
      await rm(otherDirectory, { recursive: true, force: true });
    }
  });
});
