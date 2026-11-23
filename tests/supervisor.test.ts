import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaSupervisor, SupervisorContextEngine } from '@dualforge/supervisor';

const context = {
  project: { id: 'p1', name: 'Example' }, agents: [], tasks: [], changes: [], conflicts: [], events: [],
};

describe('Supervisor context and structured observations', () => {
  afterEach(() => vi.unstubAllGlobals());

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
