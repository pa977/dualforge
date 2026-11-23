import { randomUUID } from 'node:crypto';
import type { AppEvent, EventPayloads, EventType } from '@dualforge/shared';

type Listener<K extends EventType> = (event: AppEvent<EventPayloads[K]>) => void | Promise<void>;

export class EventBus {
  private readonly listeners = new Map<EventType, Set<(event: AppEvent<never>) => void>>();
  private readonly recentDeduplicationKeys = new Map<string, { timestamp: number; event: AppEvent }>();
  constructor(private readonly persist: (event: AppEvent) => void | Promise<void>, private readonly broadcast: (event: AppEvent) => void) {}

  async emit<K extends EventType>(type: K, payload: EventPayloads[K]): Promise<AppEvent<EventPayloads[K]>> {
    const event: AppEvent<EventPayloads[K]> = { id: randomUUID(), type, payload, timestamp: new Date().toISOString() };
    const deduplicationKey = this.deduplicationKey(type, payload);
    const now = Date.now();
    if (deduplicationKey) {
      const previous = this.recentDeduplicationKeys.get(deduplicationKey);
      if (previous && now - previous.timestamp < 1500) return previous.event as AppEvent<EventPayloads[K]>;
      this.recentDeduplicationKeys.set(deduplicationKey, { timestamp: now, event });
      if (this.recentDeduplicationKeys.size > 2000) {
        for (const [key, value] of this.recentDeduplicationKeys) if (now - value.timestamp > 10000) this.recentDeduplicationKeys.delete(key);
        while (this.recentDeduplicationKeys.size > 2000) this.recentDeduplicationKeys.delete(this.recentDeduplicationKeys.keys().next().value!);
      }
    }
    try { await this.persist(event); }
    catch (error) { if (deduplicationKey) this.recentDeduplicationKeys.delete(deduplicationKey); throw error; }
    try { this.broadcast(event); } catch (error) { console.error('Event broadcast failed', error); }
    for (const listener of this.listeners.get(type) ?? []) {
      try {
        const result = listener(event as AppEvent<never>);
        void Promise.resolve(result).catch((error: unknown) => console.error('Event listener failed', error));
      } catch (error) { console.error('Event listener failed', error); }
    }
    return event;
  }

  private deduplicationKey(type: EventType, payload: EventPayloads[EventType]): string | null {
    if (type === 'FILE_CREATED' || type === 'FILE_MODIFIED' || type === 'FILE_DELETED') {
      const filePayload = payload as EventPayloads['FILE_CREATED'];
      return `${type}:${filePayload.projectId}:${filePayload.path}`;
    }
    if (type === 'GIT_CHANGE_DETECTED') {
      const gitPayload = payload as EventPayloads['GIT_CHANGE_DETECTED'];
      return `${type}:${gitPayload.projectId}:${gitPayload.summary}`;
    }
    if (type === 'CONFLICT_DETECTED') {
      const conflictPayload = payload as EventPayloads['CONFLICT_DETECTED'];
      return `${type}:${conflictPayload.projectId}:${conflictPayload.path ?? ''}:${conflictPayload.summary}`;
    }
    return null;
  }

  subscribe<K extends EventType>(type: K, listener: Listener<K>): () => void {
    const listeners = this.listeners.get(type) ?? new Set<(event: AppEvent<never>) => void>();
    listeners.add(listener as (event: AppEvent<never>) => void);
    this.listeners.set(type, listeners);
    return () => listeners.delete(listener as (event: AppEvent<never>) => void);
  }
}
