export type AgentDetectionState = 'unknown' | 'not-found' | 'detected';
export type AgentConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
export type AgentSupportLevel = 'unsupported' | 'limited' | 'supported';
export type AgentCapability = 'task-submission' | 'streaming-output' | 'cancellation' | 'session-discovery' | 'process-management';
export type ExecutionMode = 'sequential' | 'parallel' | 'dependency-aware';

export interface Project {
  id: string;
  name: string;
  directory: string;
  createdAt: string;
  lastOpenedAt: string | null;
  isActive: boolean;
}

export interface AgentDescriptor {
  id: string;
  name: string;
  integrationType: 'mock' | 'cli' | 'api';
  detectionState: AgentDetectionState;
  connectionStatus: AgentConnectionStatus;
  supportLevel: AgentSupportLevel;
  executablePath: string | null;
  capabilities: AgentCapability[];
  available: boolean;
  updatedAt: string;
  version?: string | null;
  integrationDetails?: string;
}

export interface AgentSession {
  id: string;
  agentId: string;
  projectId: string | null;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  startedAt: string;
  endedAt: string | null;
}

export type TaskStatus = 'pending' | 'assigned' | 'queued' | 'running' | 'waiting' | 'blocked' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
export const taskTransitions: Record<TaskStatus, TaskStatus[]> = {
  pending: ['assigned', 'queued', 'running', 'waiting', 'blocked', 'in_progress', 'cancelled'],
  assigned: ['queued', 'running', 'waiting', 'blocked', 'in_progress', 'cancelled', 'failed'],
  queued: ['running', 'waiting', 'blocked', 'in_progress', 'cancelled', 'failed'],
  running: ['waiting', 'blocked', 'in_progress', 'completed', 'failed', 'cancelled'],
  waiting: ['queued', 'running', 'blocked', 'cancelled', 'failed'],
  blocked: ['queued', 'cancelled'],
  in_progress: ['waiting', 'blocked', 'completed', 'failed', 'cancelled'],
  completed: [], failed: [], cancelled: [],
};

export interface DevelopmentTask {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  assignedAgentId: string | null;
  sessionId?: string | null;
  dependencies?: string[];
  priority?: number;
  executionMode?: ExecutionMode;
  startedAt?: string | null;
  completedAt?: string | null;
  error?: string | null;
  resultSummary?: string | null;
  workspaceRef?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CollaborationMessageType =
  | 'TASK_ASSIGNED' | 'TASK_STARTED' | 'TASK_PROGRESS' | 'TASK_COMPLETED' | 'TASK_FAILED'
  | 'REVIEW_REQUESTED' | 'REVIEW_COMPLETED' | 'CHANGE_DETECTED' | 'CONFLICT_DETECTED'
  | 'CORRECTION_REQUESTED' | 'AGENT_UNAVAILABLE';

export interface CollaborationMessage {
  id: string;
  sourceAgentId: string | null;
  destinationAgentId: string | null;
  projectId: string;
  taskId: string | null;
  timestamp: string;
  type: CollaborationMessageType;
  summary: string;
  artifactReferences: string[];
  correlationId: string;
}

export interface CoordinationConflict {
  id: string;
  projectId: string;
  taskId: string | null;
  path: string | null;
  kind: 'shared-workspace' | 'concurrent-change';
  summary: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface SupervisorSettings {
  provider: 'ollama';
  endpoint: string;
  model: string;
}

export type EventType =
  | 'AGENT_DISCOVERED' | 'AGENT_CONNECTED' | 'AGENT_DISCONNECTED' | 'AGENT_STARTED'
  | 'AGENT_STOPPED' | 'AGENT_OUTPUT' | 'AGENT_ERROR' | 'TASK_CREATED' | 'TASK_ASSIGNED'
  | 'TASK_UPDATED' | 'TASK_COMPLETED' | 'TASK_FAILED' | 'TASK_CANCELLED' | 'TASK_BLOCKED'
  | 'FILE_CREATED' | 'FILE_MODIFIED' | 'FILE_DELETED' | 'GIT_CHANGE_DETECTED'
  | 'CHANGE_DETECTED' | 'CONFLICT_DETECTED' | 'CONFLICT_RESOLVED' | 'COLLABORATION_MESSAGE' | 'SUPERVISOR_MESSAGE';

export interface AppEvent<T = unknown> {
  id: string;
  type: EventType;
  payload: T;
  timestamp: string;
}

export interface EventPayloads {
  AGENT_DISCOVERED: { agentId: string; name: string };
  AGENT_CONNECTED: { agentId: string; version?: string; endpoint?: string };
  AGENT_DISCONNECTED: { agentId: string };
  AGENT_STARTED: { agentId: string; sessionId: string; projectId?: string; openCodeSessionId?: string };
  AGENT_STOPPED: { agentId: string; sessionId?: string; projectId?: string; reason?: string };
  AGENT_OUTPUT: { agentId: string; sessionId: string; projectId?: string; taskId?: string | null; openCodeSessionId?: string; sourceEventId?: string | null; output: string };
  AGENT_ERROR: { agentId: string; projectId?: string; sessionId?: string; taskId?: string | null; message: string };
  TASK_CREATED: { taskId: string; projectId: string };
  TASK_ASSIGNED: { taskId: string; agentId: string };
  TASK_UPDATED: { taskId: string; status: TaskStatus };
  TASK_COMPLETED: { taskId: string; projectId: string; sessionId?: string; agentId?: string };
  TASK_FAILED: { taskId: string; projectId: string; error: string };
  TASK_CANCELLED: { taskId: string; projectId: string };
  TASK_BLOCKED: { taskId: string; projectId: string; reason: string };
  FILE_CREATED: { projectId: string; path: string; taskId?: string | null };
  FILE_MODIFIED: { projectId: string; path: string; taskId?: string | null };
  FILE_DELETED: { projectId: string; path: string; taskId?: string | null };
  GIT_CHANGE_DETECTED: { projectId: string; summary: string };
  CHANGE_DETECTED: { projectId: string; taskId?: string | null; path: string; source: 'filesystem' | 'git' };
  CONFLICT_DETECTED: { projectId: string; taskId?: string | null; summary: string; path?: string };
  CONFLICT_RESOLVED: { conflictId: string; projectId: string };
  COLLABORATION_MESSAGE: CollaborationMessage;
  SUPERVISOR_MESSAGE: { role: 'user' | 'assistant'; content: string };
}

export interface ApiError {
  error: string;
  code: string;
}

export interface SupervisorHealth {
  available: boolean;
  modelAvailable: boolean;
  model: string;
  endpoint: string;
  message: string;
}

export interface OpenCodeStatus {
  installed: boolean;
  model: string;
  executablePath: string | null;
  version: string | null;
  supportedVersion: boolean;
  detectionState: AgentDetectionState;
  connectionStatus: AgentConnectionStatus;
  process: { running: boolean; pid: number | null; endpoint: string | null; lastError: string | null; startedAt: string | null };
  project: { id: string; name: string; directory: string } | null;
  session: { id: string; openCodeSessionId: string; status: string; taskId: string | null; startedAt: string; lastOutput: string } | null;
  lastActivityAt: string | null;
  error: string | null;
}
