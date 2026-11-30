import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentManager, AgentRegistry } from '@dualforge/agent-core';
import {
  AntigravityAdapter, buildAntigravityArgs, classifyAntigravityError, parseAntigravityEvent,
} from '@dualforge/agent-core/adapters/antigravity';
import { validateDecision, validatePlan } from '@dualforge/supervisor';

describe('Antigravity adapter', () => {
  it('discovers version and authentication without launching a coding task', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-antigravity-unit-'));
    const executable = path.join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
    await writeFile(executable, 'placeholder');
    try {
      const adapter = new AntigravityAdapter({
        executablePath: executable,
        probeVersion: () => '1.5.20',
        probeModels: () => ['gemini-3.8-flash-low', 'claude-sonnet-4-6'],
      });
      const detection = await adapter.discover();
      expect(detection).toMatchObject({ detected: true, executablePath: executable, version: '1.5.20', authenticated: true });
      expect(adapter.getModels()).toHaveLength(2);
      await adapter.connect();
      expect(adapter.isConnected).toBe(true);
      const registry = new AgentRegistry(); registry.register(adapter);
      const discovered = await new AgentManager(registry).discoverAll();
      expect(discovered[0]).toMatchObject({ id: 'antigravity', supportLevel: 'supported', available: true });
      expect(discovered[0]?.capabilities).toContain('task-submission');
      await adapter.disconnect();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('builds a headless command without a permission-bypass flag', () => {
    const args = buildAntigravityArgs({ prompt: 'create a file', model: 'gemini-3.8-flash-low', timeoutMs: 120000, conversationId: 'conv-1' });
    expect(args).toContain('-p');
    expect(args).toContain('stream-json');
    expect(args).toContain('--mode');
    expect(args).toContain('accept-edits');
    expect(args).toContain('120s');
    expect(args).toContain('conv-1');
    expect(args.join(' ')).not.toMatch(/dangerously-skip-permissions/);
  });

  it('parses real stream-json event shapes into bounded output and results', () => {
    const id = 'ed006f84-3875-470e-94ff-b76245c0ac51';
    const init = parseAntigravityEvent(`{"event":"init","conversation_id":"${id}","init":{"model":"gemini-3.8-flash-low","permission_mode":"request-review"}}`);
    expect(init.kind).toBe('ignore');
    expect(init.conversationId).toBe(id);
    expect(parseAntigravityEvent(`{"event":"step_update","step_update":{"step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"Created "}}`)).toMatchObject({ kind: 'output', text: 'Created ' });
    expect(parseAntigravityEvent('{"event":"step_update","step_update":{"step_type":"tool","tool_name":"write_file","state":"ACTIVE"}}')).toMatchObject({ kind: 'tool', name: 'write_file' });
    expect(parseAntigravityEvent(`{"event":"result","result":{"conversation_id":"${id}","status":"SUCCESS","response":"done"}}`)).toMatchObject({ kind: 'result', status: 'SUCCESS', response: 'done' });
    expect(parseAntigravityEvent('{"event":"result","result":{"status":"ERROR","error":"authentication required"}}')).toMatchObject({ kind: 'result', status: 'ERROR', error: 'authentication required' });
    expect(parseAntigravityEvent('not json')).toMatchObject({ kind: 'error' });
  });

  it('classifies errors without inventing usage or event types', () => {
    expect(classifyAntigravityError('authentication required')).toBe('auth');
    expect(classifyAntigravityError('rate limit exceeded 429')).toBe('rate-limit');
    expect(classifyAntigravityError('print-timeout deadline exceeded')).toBe('timeout');
    expect(classifyAntigravityError('print timeout after 5s with the turn still in progress; the response is partial')).toBe('timeout');
    expect(classifyAntigravityError('path outside workspace')).toBe('workspace');
    expect(classifyAntigravityError('spawn ENOENT')).toBe('process');
    expect(classifyAntigravityError('unknown provider issue')).toBe('execution');
  });

  it('tracks sessions and rejects cancellation without an owned process', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-antigravity-session-'));
    const executable = path.join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
    await writeFile(executable, 'placeholder');
    try {
      const adapter = new AntigravityAdapter({ executablePath: executable, probeVersion: () => '1.5.20', probeModels: () => ['gemini-3.8-flash-low'] });
      await adapter.connect();
      const session = await adapter.createSession('project-1', root);
      expect(adapter.getSession(session.id)).toMatchObject({ agentId: 'antigravity', projectId: 'project-1', status: 'running' });
      await expect(adapter.cancelSession(session.id)).rejects.toThrow(/no running task/);
      await adapter.disconnect();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe('Antigravity supervisor validation', () => {
  it('accepts plans and decisions for all three coding agents only when available', () => {
    const plan = [
      { title: 'Backend', description: 'Implement API', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Tests pass', reviewRequired: true },
      { title: 'Frontend', description: 'Implement UI', agentId: 'antigravity', dependencies: [], acceptanceCriteria: 'UI renders', reviewRequired: true },
      { title: 'Review', description: 'Review both', agentId: 'codex', dependencies: [0, 1], acceptanceCriteria: 'Findings reported', reviewRequired: false },
    ];
    expect(validatePlan({ tasks: plan }, ['opencode', 'codex', 'antigravity'])).toHaveLength(3);
    expect(() => validatePlan({ tasks: plan }, ['opencode', 'codex'])).toThrow(/unavailable/);
    expect(validateDecision({ action: 'ASSIGN_TASK', reason: 'delegate', taskId: 't1', agentId: 'antigravity' }, ['ASSIGN_TASK'])).toMatchObject({ agentId: 'antigravity' });
    expect(() => validateDecision({ action: 'ASSIGN_TASK', reason: 'delegate', taskId: 't1', agentId: 'mock-agent' }, ['ASSIGN_TASK'], ['opencode', 'codex', 'antigravity'])).toThrow(/requires an agentId/);
  });
});
