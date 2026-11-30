import { afterEach, describe, expect, it, vi } from 'vitest';
import { fallbackDecision, OllamaSupervisor, SupervisorContextEngine, validateDecision, validatePlan } from '@dualforge/supervisor';

const context = {
  project: { id: 'p1', name: 'Example' }, agents: [], tasks: [], changes: [], conflicts: [], events: [],
};

describe('Supervisor context and structured observations', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('rejects invalid agents and dependencies in generated plans', () => {
    const task = { title: 'Build API', description: 'Implement endpoint', agentId: 'codex', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true };
    expect(validatePlan({ tasks: [task] }, ['codex'])).toHaveLength(1);
    expect(() => validatePlan({ tasks: [{ ...task, agentId: 'unknown' }] }, ['codex'])).toThrow('unavailable');
    expect(validatePlan({ tasks: [{ ...task, agentId: 'future-agent.v2' }] }, ['future-agent.v2'])[0]?.agentId).toBe('future-agent.v2');
    expect(() => validatePlan({ tasks: [{ ...task, dependencies: [0] }] }, ['codex'])).toThrow('Dependencies');
  });

  it('compacts project context to bounded structured records', () => {
    const engine = new SupervisorContextEngine();
    const prepared = engine.build({
      ...context,
      agents: Array.from({ length: 12 }, (_, index) => ({ id: `a${index}`, name: 'A'.repeat(500), status: 'connected' })),
      tasks: Array.from({ length: 40 }, (_, index) => ({ id: `t${index}`, title: 'T'.repeat(500), status: 'running', agentId: null, error: 'E'.repeat(1000) })),
      changes: Array.from({ length: 60 }, () => ({ path: 'P'.repeat(500), type: 'modified', source: 'filesystem' })),
    });
    expect(prepared.agents).toHaveLength(8);
    expect(prepared.tasks).toHaveLength(20);
    expect(prepared.tasks[0]?.error?.length).toBe(500);
    expect(prepared.changes).toHaveLength(40);
    expect(prepared.changes[0]?.path.length).toBe(300);
  });

  it('requests a strict Gemma JSON schema and retries one malformed response', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let chatCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const url = String(_input);
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'gemma3:1b' }] }), { status: 200 });
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      chatCount += 1;
      const content = chatCount === 1 ? 'not json' : JSON.stringify({ summary: 'One task is running.', recommendation: 'Wait for it to finish.', findings: ['One active task'], confidence: 0.9 });
      return new Response(JSON.stringify({ message: { content } }), { status: 200 });
    }));
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
    const result = await supervisor.observe(context);
    expect(result).toEqual({ summary: 'One task is running.', recommendation: 'Wait for it to finish.', findings: ['One active task'], confidence: 0.9 });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.model).toBe('gemma3:1b');
    expect(requests[0]?.format).toMatchObject({ type: 'object', additionalProperties: false });
  });

  it('rejects malformed output after the bounded retry', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/api/tags')
      ? new Response(JSON.stringify({ models: [{ name: 'gemma3:1b' }] }), { status: 200 })
      : new Response(JSON.stringify({ message: { content: '{"summary":"missing fields"}' } }), { status: 200 })));
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
    await expect(supervisor.observe(context)).rejects.toThrow(/invalid structured observation/);
  });
});

describe('Structured Supervisor decisions and autonomous planning', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts valid decisions and rejects unknown, disallowed, and injected fields', () => {
    const decision = validateDecision({ action: 'REQUEST_REVIEW', taskId: 'task-1', reason: 'Independent implementation finished.' }, ['REQUEST_REVIEW', 'REQUEST_TEST']);
    expect(decision).toEqual({ action: 'REQUEST_REVIEW', taskId: 'task-1', reason: 'Independent implementation finished.' });
    expect(() => validateDecision({ action: 'DELETE_FILES', reason: 'x' })).toThrow('Unknown supervisor action');
    expect(() => validateDecision({ action: 'COMPLETE_RUN', reason: 'x' }, ['REQUEST_TEST'])).toThrow('not allowed');
    expect(() => validateDecision({ action: 'REQUEST_TEST', taskId: 't1' })).toThrow('reason');
    expect(() => validateDecision({ action: 'REQUEST_TEST', taskId: 't1', reason: 'x', command: 'rm -rf /' })).toThrow('unsupported fields');
    expect(() => validateDecision({ action: 'REQUEST_TEST', reason: 'x' })).toThrow('requires a taskId');
    expect(fallbackDecision('WAIT', 'bounded')).toEqual({ action: 'WAIT', reason: 'bounded' });
  });

  it('validates plan dependencies, agent availability, and task bounds', () => {
    const task = { title: 'Build API', description: 'Implement endpoint', agentId: 'opencode', dependencies: [] as number[], acceptanceCriteria: 'Endpoint responds', reviewRequired: true };
    expect(() => validatePlan({ tasks: [task] }, ['codex'])).toThrow('unavailable');
    expect(validatePlan({ tasks: [task, { ...task, title: 'Tests', dependencies: [0] }] }, ['opencode'])).toHaveLength(2);
    expect(() => validatePlan({ tasks: [task, { ...task, dependencies: [1] }] }, ['opencode'])).toThrow('Dependencies');
    expect(() => validatePlan({ tasks: Array.from({ length: 7 }, () => task) }, ['opencode'])).toThrow('1–6');
    expect(() => validatePlan({ tasks: [{ ...task, acceptanceCriteria: '' }] }, ['opencode'])).toThrow('Acceptance criteria');
  });

  it('enforces a configurable context budget', () => {
    const engine = new SupervisorContextEngine({ events: 2, tasks: 1, changes: 1, totalChars: 500 });
    const prepared = engine.build({
      ...context,
      tasks: Array.from({ length: 8 }, (_, index) => ({ id: `t${index}`, title: 'x'.repeat(300), status: 'running', agentId: null })),
      changes: Array.from({ length: 8 }, () => ({ path: 'p'.repeat(300), type: 'modified', source: 'git' })),
      events: Array.from({ length: 8 }, (_, index) => ({ type: 'AGENT_OUTPUT', summary: 'e'.repeat(300), timestamp: String(index) })),
    });
    expect(prepared.tasks.length).toBeLessThanOrEqual(1);
    expect(prepared.changes.length).toBeLessThanOrEqual(1);
    expect(prepared.events.length).toBeLessThanOrEqual(2);
    expect(JSON.stringify(prepared).length).toBeLessThanOrEqual(500);
  });

  it('uses a deterministic plan after repeated invalid Gemma output', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/api/tags')
      ? new Response(JSON.stringify({ models: [{ name: 'gemma3:1b' }] }), { status: 200 })
      : new Response(JSON.stringify({ message: { content: 'not a plan' } }), { status: 200 })));
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
    const plan = await supervisor.createPlan('Build a calculator', '{"files":[]}', ['codex', 'opencode']);
    expect(plan.source).toBe('fallback');
    expect(plan.tasks).toHaveLength(1);
    expect(plan.tasks[0]?.agentId).toBe('opencode');
    expect(plan.tasks[0]?.reviewRequired).toBe(true);
  });

  it('keeps the first available agent as the primary coder when OpenCode is absent', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/api/tags')
      ? new Response(JSON.stringify({ models: [{ name: 'gemma3:1b' }] }), { status: 200 })
      : new Response(JSON.stringify({ message: { content: 'not a plan' } }), { status: 200 })));
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
    const plan = await supervisor.createPlan('Build a calculator', '{"files":[]}', ['antigravity', 'codex']);
    expect(plan.source).toBe('fallback');
    expect(plan.tasks[0]?.agentId).toBe('antigravity');
  });

  it('falls back safely when a decision response is malformed or Ollama is unavailable', async () => {
    const fallback = fallbackDecision('REQUEST_TEST', 'Deterministic verification.', 'task-1');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/api/tags')
      ? new Response(JSON.stringify({ models: [{ name: 'gemma3:1b' }] }), { status: 200 })
      : new Response(JSON.stringify({ message: { content: '{"action":"RUN_SHELL","reason":"bad"}' } }), { status: 200 })));
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' }, { maxInvalidRetries: 2 });
    const result = await supervisor.decide({ objective: 'test' }, ['REQUEST_TEST', 'REQUEST_INTEGRATION'], fallback);
    expect(result).toEqual({ decision: fallback, source: 'fallback', invalidAttempts: 2 });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Ollama is unavailable'); }));
    const offline = await supervisor.decide({ objective: 'test' }, ['REQUEST_TEST'], fallback);
    expect(offline.source).toBe('fallback');
    expect(offline.decision).toEqual(fallback);
  });

  it('accepts a validated structured Gemma decision', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => String(input).endsWith('/api/tags')
      ? new Response(JSON.stringify({ models: [{ name: 'gemma3:1b' }] }), { status: 200 })
      : new Response(JSON.stringify({ message: { content: JSON.stringify({ action: 'REQUEST_CORRECTION', taskId: 'task-2', reason: 'Review found a defect.' }) } }), { status: 200 })));
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
    const result = await supervisor.decide({ verdict: 'CHANGES_REQUIRED' }, ['REQUEST_CORRECTION', 'REQUEST_TEST'], fallbackDecision('REQUEST_TEST', 'fallback', 'task-2'));
    expect(result.source).toBe('gemma');
    expect(result.decision.action).toBe('REQUEST_CORRECTION');
    expect(result.decision.taskId).toBe('task-2');
  });
});
