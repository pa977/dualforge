import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapOpenCodeEvent } from '@dualforge/agent-core/adapters/opencode';
import { OpenCodeClient } from '../packages/agent-core/src/adapters/opencode/OpenCodeClient';
import { OpenCodeProcessManager } from '../packages/agent-core/src/adapters/opencode/OpenCodeProcessManager';

const context = {
  agentId: 'opencode', projectId: 'project-1', openCodeSessionId: 'ses_remote', dualForgeSessionId: 'session-local',
  taskId: 'task-1', directory: 'C:\\work\\demo',
};

describe('OpenCode event mapping', () => {
  it('maps text updates and retains source event identity', () => {
    const mapped = mapOpenCodeEvent({ id: 'event-1', payload: { type: 'message.part.updated', properties: { sessionID: 'ses_remote', part: { type: 'text', text: 'working' } } } }, context);
    expect(mapped).toEqual({ type: 'AGENT_OUTPUT', payload: { agentId: 'opencode', sessionId: 'session-local', output: 'working' }, sourceEventId: 'event-1' });
  });

  it('maps streamed text deltas and ignores other sessions and tool success', () => {
    expect(mapOpenCodeEvent({ payload: { type: 'message.part.delta', properties: { sessionID: 'ses_remote', messageID: 'msg_1', partID: 'prt_1', field: 'text', delta: 'chunk' } } }, context)).toMatchObject({ type: 'AGENT_OUTPUT', payload: { output: 'chunk' } });
    expect(mapOpenCodeEvent({ payload: { type: 'message.part.delta', properties: { sessionID: 'ses_remote', partID: 'prt_1', field: 'reasoning', delta: 'ignored' } } }, context)).toBeNull();
    expect(mapOpenCodeEvent({ payload: { type: 'message.part.updated', properties: { sessionID: 'ses_other', part: { type: 'text', text: 'ignored' } } } }, context)).toBeNull();
    expect(mapOpenCodeEvent({ payload: { type: 'session.next.tool.success', properties: { sessionID: 'ses_remote' } } }, context)).toBeNull();
  });

  it('completes the linked task when the session becomes idle', () => {
    expect(mapOpenCodeEvent({ payload: { type: 'session.idle', properties: { sessionID: 'ses_remote' } } }, context)).toMatchObject({ type: 'TASK_COMPLETED', payload: { taskId: 'task-1', projectId: 'project-1' } });
    expect(mapOpenCodeEvent({ payload: { type: 'session.next.step.ended', properties: {} } }, context)).toMatchObject({ type: 'TASK_COMPLETED' });
    expect(mapOpenCodeEvent({ payload: { type: 'session.idle', properties: { sessionID: 'ses_remote' } } }, { ...context, taskId: null })).toBeNull();
    expect(mapOpenCodeEvent({ payload: { type: 'session.error', properties: { error: { message: 'provider failed' } } } }, context)?.payload).toEqual({ agentId: 'opencode', message: 'provider failed' });
  });

  it('does not treat permission prompts as task output', () => {
    expect(mapOpenCodeEvent({ payload: { type: 'permission.asked', properties: { sessionID: 'ses_remote', id: 'per_1' } } }, context)).toBeNull();
  });
});

describe('OpenCodeClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('creates sessions and submits prompts asynchronously with an optional model', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (new URL(url).pathname === '/session') return new Response(JSON.stringify({ id: 'ses_remote', directory: 'C:\\work\\demo' }), { status: 200 });
      expect(new URL(url).pathname).toBe('/session/ses_remote/prompt_async');
      expect(new URL(url).searchParams.get('directory')).toBe('C:\\work\\demo');
      expect(JSON.parse(String(init?.body))).toEqual({ parts: [{ type: 'text', text: 'do work' }], model: { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' } });
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new OpenCodeClient('http://127.0.0.1:41993');
    const session = await client.createSession('C:\\work\\demo', 'Test');
    await client.promptAsync(session.id, 'C:\\work\\demo', 'do work', { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' });
    expect(session.id).toBe('ses_remote');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('subscribes to directory-scoped server-sent events and aborts readers', async () => {
    let requestedUrl = '';
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"payload":{"type":"session.idle"}}\n\n'));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => { requestedUrl = String(input); return new Response(body, { status: 200 }); }));
    const client = new OpenCodeClient('http://127.0.0.1:41993');
    const events: unknown[] = [];
    for await (const event of client.events(new AbortController().signal, 'C:\\work\\demo')) events.push(event);
    expect(new URL(requestedUrl).pathname).toBe('/event');
    expect(new URL(requestedUrl).searchParams.get('directory')).toBe('C:\\work\\demo');
    expect(events).toEqual([{ payload: { type: 'session.idle' } }]);
  });

  it('parses consecutive CRLF-framed server-sent events', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"n":1}\r\n\r\ndata: {"n":2}\r\n\r\ndata: {"n":3}\r\n\r\n'));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
    const client = new OpenCodeClient('http://127.0.0.1:41993');
    const events: unknown[] = [];
    for await (const event of client.events(new AbortController().signal)) events.push(event);
    expect(events).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it('answers permission requests through the session permission endpoints', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify(true), { status: 200 });
    }));
    const client = new OpenCodeClient('http://127.0.0.1:41993');
    await client.respondPermission('ses_remote', 'per_1', 'C:\\work\\demo', 'once');
    await client.respondPermissionV2('ses_remote', 'per_2', 'always');
    expect(new URL(calls[0]!.url).pathname).toBe('/session/ses_remote/permissions/per_1');
    expect(new URL(calls[0]!.url).searchParams.get('directory')).toBe('C:\\work\\demo');
    expect(calls[0]!.body).toEqual({ response: 'once' });
    expect(new URL(calls[1]!.url).pathname).toBe('/api/session/ses_remote/permission/per_2/reply');
    expect(calls[1]!.body).toEqual({ reply: 'always' });
  });
});

describe('OpenCode executable discovery', () => {
  it('detects the actual installed executable and version', async () => {
    const result = await OpenCodeProcessManager.discover();
    if (!result.executablePath) expect(result.version).toBeNull();
    else if (result.version) expect(result.version).toMatch(/^\d+\.\d+\.\d+$/);
  }, 15000);
});
