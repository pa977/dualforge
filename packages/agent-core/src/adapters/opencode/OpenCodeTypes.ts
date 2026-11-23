export interface OpenCodeHealth {
  healthy: boolean;
  version: string;
}

export interface OpenCodeSession {
  id: string;
  directory: string;
  title?: string;
  time?: { created?: number; updated?: number };
}

export interface OpenCodeTextPart {
  id?: string;
  type: 'text';
  text: string;
}

export interface OpenCodeModelRef {
  providerID: string;
  modelID: string;
}

export interface OpenCodeMessage {
  info?: { id?: string; sessionID?: string; role?: string; time?: { created?: number; completed?: number }; error?: unknown };
  parts?: Array<{ type?: string; text?: string; state?: { status?: string; title?: string; output?: string; error?: { message?: string } } }>;
}

export interface OpenCodeEvent {
  directory?: string;
  payload?: { type?: string; properties?: Record<string, unknown> };
  type?: string;
  properties?: Record<string, unknown>;
}

export interface OpenCodeOwnedProcessStatus {
  running: boolean;
  pid: number | null;
  endpoint: string | null;
  version: string | null;
  lastError: string | null;
  startedAt: string | null;
}

export interface OpenCodeSessionStatus {
  id: string;
  openCodeSessionId: string;
  projectId: string;
  directory: string;
  taskId: string | null;
  status: 'idle' | 'running' | 'completed' | 'cancelled' | 'failed';
  startedAt: string;
  endedAt: string | null;
  lastOutput: string;
}

export interface OpenCodeIntegrationStatus {
  installed: boolean;
  executablePath: string | null;
  version: string | null;
  supportedVersion: boolean;
  process: OpenCodeOwnedProcessStatus;
  session: OpenCodeSessionStatus | null;
  error: string | null;
}
