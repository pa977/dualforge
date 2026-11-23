import type { AppEvent, EventPayloads } from '@dualforge/shared';
import type { OpenCodeEvent } from './OpenCodeTypes.js';

export interface OpenCodeEventContext {
  agentId: string;
  projectId: string;
  openCodeSessionId: string;
  dualForgeSessionId: string;
  taskId: string | null;
  directory: string;
}

export type OpenCodeMappedEventType = 'AGENT_OUTPUT' | 'AGENT_ERROR' | 'TASK_UPDATED' | 'TASK_COMPLETED';

export interface MappedOpenCodeEvent {
  type: OpenCodeMappedEventType;
  payload: EventPayloads[OpenCodeMappedEventType];
  sourceEventId: string | null;
}

export function mapOpenCodeEvent(input: unknown, context: OpenCodeEventContext): MappedOpenCodeEvent | null {
  if (!input || typeof input !== 'object') return null;
  const outer = input as OpenCodeEvent;
  const event = (outer.payload && typeof outer.payload === 'object' ? outer.payload : outer) as NonNullable<OpenCodeEvent['payload']>;
  const eventType = String(event.type ?? '');
  const properties = event.properties ?? {};
  const propertiesSession = (properties.sessionID as string | undefined) ?? (properties.session as { id?: string } | undefined)?.id ?? (properties.info as { id?: string } | undefined)?.id;
  if (propertiesSession && propertiesSession !== context.openCodeSessionId) return null;
  if (outer.directory && outer.directory !== context.directory) return null;
  const sourceEventId = typeof (input as { id?: unknown }).id === 'string' ? String((input as { id: string }).id) : null;
  if (eventType === 'session.status') return null;
  if (eventType === 'permission.asked' || eventType === 'permission.v2.asked' || eventType === 'permission.replied' || eventType === 'permission.v2.replied') return null;
  if (eventType === 'session.updated' || eventType === 'session.created') {
    return { type: 'AGENT_OUTPUT', payload: { agentId: context.agentId, sessionId: context.dualForgeSessionId, output: '' }, sourceEventId };
  }
  if (eventType === 'message.part.updated') {
    const part = properties.part as { type?: string; text?: string } | undefined;
    if (part?.type !== 'text' || !part.text) return null;
    return { type: 'AGENT_OUTPUT', payload: { agentId: context.agentId, sessionId: context.dualForgeSessionId, output: part.text }, sourceEventId };
  }
  if (eventType === 'message.part.delta') {
    const delta = properties.field === 'text' && typeof properties.delta === 'string' ? properties.delta : '';
    if (!delta) return null;
    return { type: 'AGENT_OUTPUT', payload: { agentId: context.agentId, sessionId: context.dualForgeSessionId, output: delta }, sourceEventId };
  }
  if (eventType === 'session.next.text.delta' || eventType === 'session.next.reasoning.delta') {
    const delta = typeof properties.delta === 'string' ? properties.delta : '';
    if (!delta) return null;
    return { type: 'AGENT_OUTPUT', payload: { agentId: context.agentId, sessionId: context.dualForgeSessionId, output: delta }, sourceEventId };
  }
  if (eventType === 'session.error' || eventType === 'session.next.step.failed') {
    return { type: 'AGENT_ERROR', payload: { agentId: context.agentId, message: safeMessage(properties) }, sourceEventId };
  }
  if ((eventType === 'session.idle' || eventType === 'session.next.step.ended') && context.taskId) {
    return { type: 'TASK_COMPLETED', payload: { taskId: context.taskId, projectId: context.projectId }, sourceEventId };
  }
  if ((eventType === 'session.next.step.started' || eventType === 'session.next.prompted') && context.taskId) {
    return { type: 'TASK_UPDATED', payload: { taskId: context.taskId, status: 'in_progress' }, sourceEventId };
  }
  return null;
}

function safeMessage(properties: Record<string, unknown>): string {
  const candidates = [properties.error, properties.message, (properties.info as Record<string, unknown> | undefined)?.error];
  for (const error of candidates) {
    if (typeof error === 'string' && error.trim()) return error.slice(0, 2000);
    if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message.slice(0, 2000);
  }
  const detail = JSON.stringify(properties);
  return detail && detail !== '{}' ? `OpenCode reported an error: ${detail}`.slice(0, 2000) : 'OpenCode reported an error';
}
