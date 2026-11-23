import type { OpenCodeHealth, OpenCodeMessage, OpenCodeModelRef, OpenCodeSession, OpenCodeTextPart } from './OpenCodeTypes.js';

export class OpenCodeClient {
  constructor(private readonly endpoint: string) {}

  async health(signal?: AbortSignal): Promise<OpenCodeHealth> {
    return this.get<OpenCodeHealth>('/global/health', signal);
  }

  async createSession(directory: string, title: string): Promise<OpenCodeSession> {
    const url = new URL('/session', this.endpoint);
    url.searchParams.set('directory', directory);
    return this.request<OpenCodeSession>(url, { method: 'POST', body: JSON.stringify({ title }) });
  }

  async prompt(sessionId: string, directory: string, text: string, model?: OpenCodeModelRef | null): Promise<OpenCodeMessage> {
    const url = new URL(`/session/${encodeURIComponent(sessionId)}/message`, this.endpoint);
    url.searchParams.set('directory', directory);
    return this.request<OpenCodeMessage>(url, { method: 'POST', body: JSON.stringify(this.promptBody(text, model)) });
  }

  async promptAsync(sessionId: string, directory: string, text: string, model?: OpenCodeModelRef | null): Promise<void> {
    const url = new URL(`/session/${encodeURIComponent(sessionId)}/prompt_async`, this.endpoint);
    url.searchParams.set('directory', directory);
    await this.request<unknown>(url, { method: 'POST', body: JSON.stringify(this.promptBody(text, model)) });
  }

  async abort(sessionId: string, directory: string): Promise<void> {
    const url = new URL(`/session/${encodeURIComponent(sessionId)}/abort`, this.endpoint);
    url.searchParams.set('directory', directory);
    await this.request<unknown>(url, { method: 'POST' });
  }

  async messages(sessionId: string, directory: string): Promise<OpenCodeMessage[]> {
    const url = new URL(`/session/${encodeURIComponent(sessionId)}/message`, this.endpoint);
    url.searchParams.set('directory', directory);
    return this.get<OpenCodeMessage[]>(url.toString());
  }

  async respondPermission(sessionId: string, permissionId: string, directory: string, response: 'once' | 'always' | 'reject'): Promise<void> {
    const url = new URL(`/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`, this.endpoint);
    url.searchParams.set('directory', directory);
    await this.request<unknown>(url, { method: 'POST', body: JSON.stringify({ response }) });
  }

  async respondPermissionV2(sessionId: string, requestId: string, reply: 'once' | 'always' | 'reject'): Promise<void> {
    const url = new URL(`/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, this.endpoint);
    await this.request<unknown>(url, { method: 'POST', body: JSON.stringify({ reply }) });
  }

  async *events(signal: AbortSignal, directory?: string): AsyncGenerator<unknown> {
    const url = new URL('/event', this.endpoint);
    if (directory) url.searchParams.set('directory', directory);
    const response = await fetch(url, { headers: { accept: 'text/event-stream' }, signal });
    if (!response.ok || !response.body) throw new Error(`OpenCode event stream failed with HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary).replace(/\r/g, '');
          const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n';
          buffer = buffer.slice(boundary + separator.length);
          const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
          if (data) {
            try { yield JSON.parse(data) as unknown; }
            catch { /* Ignore non-JSON keepalive frames. */ }
          }
          boundary = buffer.search(/\r?\n\r?\n/);
        }
      }
    } finally { await reader.cancel().catch(() => undefined); }
  }

  private promptBody(text: string, model?: OpenCodeModelRef | null): { parts: OpenCodeTextPart[]; model?: OpenCodeModelRef } {
    const parts: OpenCodeTextPart[] = [{ type: 'text', text }];
    return model ? { parts, model } : { parts };
  }

  private async get<T>(route: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>(new URL(route, this.endpoint), { method: 'GET', ...(signal ? { signal } : {}) });
  }

  private async request<T>(url: URL, options: RequestInit): Promise<T> {
    const response = await fetch(url, { ...options, headers: { accept: 'application/json', ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers }, signal: options.signal ?? AbortSignal.timeout(120000) });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 1000);
      throw new Error(`OpenCode API ${url.pathname} returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }
}
