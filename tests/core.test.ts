import { describe, expect, it } from 'vitest';
import { AgentDiscoveryService, AgentManager, AgentRegistry, MockAgentAdapter } from '@dualforge/agent-core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventBus } from '../backend/src/events/event-bus';
import { OllamaSupervisor } from '@dualforge/supervisor';

describe('AgentRegistry and MockAgentAdapter', () => {
  it('discovers the mock adapter without claiming a real executable', async () => {
    const registry = new AgentRegistry();
    registry.register(new MockAgentAdapter());
    const [descriptor] = await new AgentManager(registry).discoverAll();
    expect(descriptor?.detectionState).toBe('detected');
    expect(descriptor?.supportLevel).toBe('limited');
    expect(descriptor?.executablePath).toBeNull();
  });

  it('requires a connection before starting a session', async () => {
    const adapter = new MockAgentAdapter();
    await expect(adapter.startSession('C:\\project')).rejects.toThrow('not connected');
    await adapter.connect();
    const session = await adapter.startSession('C:\\project');
    expect(session.status).toBe('running');
    await adapter.cancelSession(session.id);
  });

  it('rejects duplicate adapter IDs', () => {
    const registry = new AgentRegistry();
    registry.register(new MockAgentAdapter());
    expect(() => registry.register(new MockAgentAdapter())).toThrow('already registered');
  });
});

describe('AgentDiscoveryService', () => {
  it('detects commands in configured paths without enabling support', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-agent-'));
    try {
      const executable = process.platform === 'win32' ? 'local-agent.cmd' : 'local-agent';
      await writeFile(path.join(directory, executable), '');
      const discovery = new AgentDiscoveryService([directory]);
      discovery.registerManually({ id: 'local-agent', name: 'Local Agent', command: 'local-agent' });
      const [result] = await discovery.discoverCommands(['local-agent']);
      expect(result?.detected).toBe(true);
      expect(result?.supportLevel).toBe('unsupported');
      expect(() => discovery.registerManually({ id: 'bad id', name: 'Unsafe', command: 'unsafe' })).toThrow('unsupported characters');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe('OllamaSupervisor settings', () => {
  it('accepts loopback endpoints and rejects remote or credentialed endpoints', () => {
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
    expect(() => supervisor.updateSettings({ provider: 'ollama', endpoint: 'http://localhost:11434', model: 'gemma3:1b' })).not.toThrow();
    expect(() => supervisor.updateSettings({ provider: 'ollama', endpoint: 'https://example.com', model: 'gemma3:1b' })).toThrow('loopback');
    expect(() => supervisor.updateSettings({ provider: 'ollama', endpoint: 'http://user:pass@localhost:11434', model: 'gemma3:1b' })).toThrow('loopback');
  });
});

describe('EventBus', () => {
  it('persists before broadcasting typed events and isolates listener errors', async () => {
    const persisted: string[] = [];
    const broadcast: string[] = [];
    const bus = new EventBus(async (event) => { persisted.push(event.type); }, (event) => broadcast.push(event.type));
    let received = '';
    bus.subscribe('AGENT_CONNECTED', (event) => { received = event.payload.agentId; });
    bus.subscribe('AGENT_CONNECTED', () => { throw new Error('isolated'); });
    const emitted = await bus.emit('AGENT_CONNECTED', { agentId: 'mock-agent' });
    expect(emitted.id).toBeTruthy();
    expect(emitted.timestamp).toBeTruthy();
    expect(received).toBe('mock-agent');
    expect(persisted).toEqual(['AGENT_CONNECTED']);
    expect(broadcast).toEqual(['AGENT_CONNECTED']);
  });

  it('does not let a rejected async listener become an unhandled rejection', async () => {
    const bus = new EventBus(async () => undefined, () => undefined);
    let delivered = false;
    bus.subscribe('AGENT_CONNECTED', async () => { throw new Error('async isolated'); });
    bus.subscribe('AGENT_CONNECTED', () => { delivered = true; });
    const emitted = await bus.emit('AGENT_CONNECTED', { agentId: 'mock-agent' });
    expect(emitted.type).toBe('AGENT_CONNECTED');
    expect(delivered).toBe(true);
  });

  it('deduplicates rapid repeated filesystem and Git observations', async () => {
    const persisted: string[] = [];
    const bus = new EventBus(async (event) => { persisted.push(event.id); }, () => undefined);
    const first = await bus.emit('FILE_MODIFIED', { projectId: 'p1', path: 'src/file.ts' });
    const duplicate = await bus.emit('FILE_MODIFIED', { projectId: 'p1', path: 'src/file.ts' });
    const otherProject = await bus.emit('FILE_MODIFIED', { projectId: 'p2', path: 'src/file.ts' });
    expect(duplicate.id).toBe(first.id);
    expect(otherProject.id).not.toBe(first.id);
    expect(persisted).toEqual([first.id, otherProject.id]);
  });
});
