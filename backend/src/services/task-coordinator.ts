import { randomUUID } from 'node:crypto';
import type { CollaborationMessage, DevelopmentTask, ExecutionMode, TaskStatus } from '@dualforge/shared';
import { SqliteStore } from '../database/store.js';
import { EventBus } from '../events/event-bus.js';
import { TaskService } from './task-service.js';

export interface AssignTaskInput {
  projectId: string;
  title: string;
  description: string;
  agentId: string;
  dependencies?: string[];
  priority?: number;
  executionMode?: ExecutionMode;
  idempotencyKey?: string;
  coordinationGroup?: string;
  groupConcurrency?: number;
}

export interface TaskDispatchResult { sessionId: string; workspaceRef: string; strategy?: string; }
export type TaskDispatcher = (task: DevelopmentTask & { workspaceRef: string }) => Promise<TaskDispatchResult>;
export type TaskCanceller = (task: DevelopmentTask) => Promise<void>;

interface TaskRow extends Record<string, unknown> {
  id: string; project_id: string; title: string; description: string; status: TaskStatus;
  assigned_agent_id: string | null; session_id: string | null; dependencies: string;
  priority: number; execution_mode: ExecutionMode; started_at: string | null; completed_at: string | null;
  error: string | null; result_summary: string | null; workspace_ref: string | null; created_at: string; updated_at: string;
  coordination_group?: string | null; group_concurrency?: number | null;
}

const terminal = new Set<TaskStatus>(['completed', 'failed', 'cancelled']);
const active = new Set<TaskStatus>(['running', 'in_progress']);

export class TaskCoordinator {
  private scheduling = false;
  private scheduleRequested = false;
  private readonly maxConcurrency: number;
  private readonly pendingTerminalUpdates = new Set<Promise<void>>();

  constructor(
    private readonly store: SqliteStore,
    private readonly events: EventBus,
    private readonly tasks: TaskService,
    private readonly dispatch: TaskDispatcher,
    private readonly cancel: TaskCanceller,
    maxConcurrency = 1,
    private readonly canIsolateProject: (directory: string) => Promise<boolean> = async () => false,
  ) {
    this.maxConcurrency = Number.isFinite(maxConcurrency) ? Math.max(1, Math.min(3, Math.trunc(maxConcurrency))) : 1;
    this.events.subscribe('TASK_UPDATED', (event) => {
      if (terminal.has(event.payload.status)) {
        const update = this.onTerminal(event.payload.taskId).catch((error) => console.error('Task coordination update failed', error));
        this.pendingTerminalUpdates.add(update);
        void update.finally(() => this.pendingTerminalUpdates.delete(update));
      }
    });
  }

  get concurrencyLimit(): number { return this.maxConcurrency; }

  async waitForIdle(): Promise<void> {
    while (this.scheduling || this.pendingTerminalUpdates.size > 0) {
      const pending = [...this.pendingTerminalUpdates];
      if (pending.length) await Promise.all(pending);
      else await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  async createAssignedTask(input: AssignTaskInput): Promise<DevelopmentTask> {
    const title = input.title.trim().slice(0, 200);
    const description = input.description.trim().slice(0, 20000);
    const agentId = input.agentId.trim();
    let mode = input.executionMode ?? 'sequential';
    const priority = input.priority ?? 0;
    const idempotencyKey = input.idempotencyKey?.trim() || null;
    if (!title) throw new Error('Task title is required');
    if (!description) throw new Error('Task description is required');
    if (!agentId || agentId.length > 80) throw new Error('Agent ID is required');
    if (mode !== 'sequential' && mode !== 'parallel' && mode !== 'dependency-aware') throw new Error('Execution mode must be sequential, parallel, or dependency-aware');
    if (!Number.isInteger(priority) || priority < -100 || priority > 100) throw new Error('Priority must be an integer from -100 to 100');
    if (idempotencyKey && idempotencyKey.length > 120) throw new Error('Idempotency key cannot exceed 120 characters');

    if (idempotencyKey) {
      const prior = this.store.all<TaskRow>('SELECT * FROM tasks WHERE idempotency_key=?', [idempotencyKey])[0];
      if (prior) return this.toTask(prior);
    }
    const dependencies = [...new Set(input.dependencies ?? [])];
    if (dependencies.length > 50 || dependencies.some((id) => !id || id.length > 80)) throw new Error('A task may have up to 50 valid dependencies');
    const project = this.store.all<{ id: string; directory: string }>('SELECT id,directory FROM projects WHERE id=?', [input.projectId])[0];
    if (!project) throw new Error('Project not found');
    for (const dependencyId of dependencies) {
      const dependency = this.store.all<{ project_id: string }>('SELECT project_id FROM tasks WHERE id=?', [dependencyId])[0];
      if (!dependency) throw new Error(`Dependency task was not found: ${dependencyId}`);
      if (dependency.project_id !== input.projectId) throw new Error('Dependencies must belong to the same project');
    }
    const agent = this.store.all<{ id: string }>('SELECT id FROM agents WHERE id=?', [agentId])[0];
    if (!agent) throw new Error('Agent has not been discovered or registered');

    let task: DevelopmentTask;
    try {
      task = await this.tasks.create(input.projectId, title, description, idempotencyKey);
      const now = new Date().toISOString();
      const group = input.coordinationGroup?.trim().slice(0, 80) || null;
      const groupConcurrency = Number.isInteger(input.groupConcurrency) ? Math.max(1, Math.min(this.maxConcurrency, Number(input.groupConcurrency))) : null;
      await this.store.run('UPDATE tasks SET assigned_agent_id=?,dependencies=?,priority=?,execution_mode=?,coordination_group=?,group_concurrency=? WHERE id=?', [agentId, JSON.stringify(dependencies), priority, mode, group, groupConcurrency, task.id]);
      await this.store.run('INSERT INTO task_assignments (id,task_id,project_id,agent_id,status,assigned_at,updated_at) VALUES (?,?,?,?,?,?,?)', [randomUUID(), task.id, input.projectId, agentId, 'assigned', now, now]);
      for (const dependencyId of dependencies) await this.store.run('INSERT INTO task_dependencies (task_id,depends_on_task_id,created_at) VALUES (?,?,?)', [task.id, dependencyId, now]);
      await this.events.emit('TASK_ASSIGNED', { taskId: task.id, agentId });
      await this.recordMessage(task.id, input.projectId, agentId, 'TASK_ASSIGNED', `Assigned “${title}” to ${agentId}.`, []);
    } catch (error) {
      if (idempotencyKey) {
        const raced = this.store.all<TaskRow>('SELECT * FROM tasks WHERE idempotency_key=?', [idempotencyKey])[0];
        if (raced) return this.toTask(raced);
      }
      throw error;
    }

    const support = this.store.all<{ support_level: string; available: number; capabilities: string }>('SELECT support_level,available,capabilities FROM agents WHERE id=?', [agentId])[0]!;
    const capabilities = parseJsonArray(support.capabilities);
    const capabilityRows = this.store.all<{ capability: string; supported: number }>('SELECT capability,supported FROM agent_capabilities WHERE agent_id=?', [agentId]);
    const canSubmit = capabilityRows.length ? capabilityRows.some((row) => row.capability === 'task-submission' && row.supported === 1) : capabilities.includes('task-submission');
    if (support.support_level !== 'supported' || support.available !== 1 || !canSubmit) {
      const reason = agentId === 'freebuff'
        ? 'Freebuff was detected as an interactive CLI only. It does not expose a supported headless task interface.'
        : `Agent ${agentId} does not currently advertise supported task submission.`;
      await this.setStatus(task.id, 'blocked', reason);
      return this.getTask(task.id)!;
    }

    if (dependencies.length) {
      const statuses = dependencies.map((id) => this.store.all<{ status: TaskStatus }>('SELECT status FROM tasks WHERE id=?', [id])[0]?.status);
      if (statuses.some((status) => !status || ['failed', 'cancelled', 'blocked'].includes(status))) {
        await this.setStatus(task.id, 'blocked', 'A dependency failed, was cancelled, or is blocked.');
        return this.getTask(task.id)!;
      }
      if (statuses.some((status) => status !== 'completed')) {
        await this.setStatus(task.id, 'waiting', 'Waiting for task dependencies to complete.');
        return this.getTask(task.id)!;
      }
    }
    await this.setStatus(task.id, 'queued', null);
    await this.schedule();
    return this.getTask(task.id)!;
  }

  getTask(id: string): DevelopmentTask | undefined {
    const row = this.store.all<TaskRow>('SELECT * FROM tasks WHERE id=?', [id])[0];
    return row ? this.toTask(row) : undefined;
  }

  listTasks(projectId?: string): DevelopmentTask[] {
    const rows = projectId
      ? this.store.all<TaskRow>('SELECT * FROM tasks WHERE project_id=? ORDER BY priority DESC,created_at DESC', [projectId])
      : this.store.all<TaskRow>('SELECT * FROM tasks ORDER BY priority DESC,created_at DESC');
    return rows.map((row) => this.toTask(row));
  }

  async recordChange(projectId: string, relativePath: string, source: 'filesystem' | 'git', changeType: string): Promise<void> {
    const path = relativePath.replaceAll('\\', '/').slice(0, 1000);
    const running = this.store.all<{ id: string; assigned_agent_id: string | null }>("SELECT id,assigned_agent_id FROM tasks WHERE project_id=? AND status IN ('running','in_progress') ORDER BY started_at DESC LIMIT 1", [projectId])[0];
    const now = new Date().toISOString();
    await this.store.run('INSERT INTO change_records (id,project_id,task_id,agent_id,path,change_type,source,detected_at,summary) VALUES (?,?,?,?,?,?,?,?,?)', [randomUUID(), projectId, running?.id ?? null, running?.assigned_agent_id ?? null, path, changeType, source, now, `${source} observed ${changeType} for ${path}`]);
    await this.events.emit('CHANGE_DETECTED', { projectId, taskId: running?.id ?? null, path, source });
    if (running) await this.recordMessage(running.id, projectId, running.assigned_agent_id, 'CHANGE_DETECTED', `${changeType} ${path}`, [path]);
  }

  async recordConflict(projectId: string, path: string | null, summary: string, kind: 'shared-workspace' | 'concurrent-change' = 'concurrent-change'): Promise<void> {
    const normalizedPath = path?.replaceAll('\\', '/').slice(0, 1000) ?? null;
    const duplicate = this.store.all<{ id: string }>('SELECT id FROM conflict_records WHERE project_id=? AND path IS ? AND kind=? AND resolved_at IS NULL', [projectId, normalizedPath, kind])[0];
    if (duplicate) return;
    const running = this.store.all<{ id: string; assigned_agent_id: string | null }>("SELECT id,assigned_agent_id FROM tasks WHERE project_id=? AND status IN ('running','in_progress') ORDER BY started_at DESC LIMIT 1", [projectId])[0];
    await this.store.run('INSERT INTO conflict_records (id,project_id,task_id,path,kind,summary,created_at) VALUES (?,?,?,?,?,?,?)', [randomUUID(), projectId, running?.id ?? null, normalizedPath, kind, summary.slice(0, 2000), new Date().toISOString()]);
    await this.events.emit('CONFLICT_DETECTED', { projectId, ...(running ? { taskId: running.id } : {}), summary: summary.slice(0, 2000), ...(normalizedPath ? { path: normalizedPath } : {}) });
    if (running) await this.recordMessage(running.id, projectId, running.assigned_agent_id, 'CONFLICT_DETECTED', summary, normalizedPath ? [normalizedPath] : []);
  }

  async cancelTask(id: string): Promise<DevelopmentTask> {
    const task = this.getTask(id);
    if (!task) throw new Error('Task not found');
    if (terminal.has(task.status)) return task;
    if (active.has(task.status)) await this.cancel(task);
    else await this.setStatus(id, 'cancelled', null);
    await this.schedule();
    return this.getTask(id)!;
  }

  async schedule(): Promise<void> {
    this.scheduleRequested = true;
    if (this.scheduling) return;
    this.scheduling = true;
    try {
      while (this.scheduleRequested) {
        this.scheduleRequested = false;
        await this.schedulePass();
      }
    } finally { this.scheduling = false; }
  }

  async recoverInterruptedTasks(): Promise<number> {
    const interrupted = this.store.all<TaskRow>("SELECT * FROM tasks WHERE status IN ('running','in_progress')");
    for (const row of interrupted) {
      const processId = row.assigned_agent_id === 'codex' ? `codex-task:${row.id}` : row.assigned_agent_id === 'antigravity' ? `antigravity-task:${row.id}` : null;
      const ownedProcess = processId ? this.store.all<{ pid: number | null }>('SELECT pid FROM agent_processes WHERE id=?', [processId])[0] : undefined;
      const processSurvives = Boolean(ownedProcess?.pid && isProcessAlive(ownedProcess.pid));
      const reason = `Backend restarted while this task was running${processSurvives ? ' and its recorded agent process may still be alive' : ''}. Review process identity, session, and file changes before creating a replacement task.`;
      await this.store.run('UPDATE tasks SET status=\'blocked\',error=?,updated_at=? WHERE id=?', [reason, new Date().toISOString(), row.id]);
      await this.store.run('UPDATE task_assignments SET status=\'blocked\',updated_at=? WHERE task_id=? AND status IN (\'assigned\',\'running\',\'in_progress\')', [new Date().toISOString(), row.id]);
      if (processId && ownedProcess) await this.store.run('UPDATE agent_processes SET status=?,last_error=?,stopped_at=CASE WHEN ? THEN stopped_at ELSE ? END WHERE id=?', [processSurvives ? 'recovery-review' : 'stopped', reason, processSurvives ? 1 : 0, new Date().toISOString(), processId]);
      await this.store.run('UPDATE workspace_associations SET released_at=? WHERE task_id=? AND released_at IS NULL', [new Date().toISOString(), row.id]);
      await this.events.emit('TASK_BLOCKED', { taskId: row.id, projectId: row.project_id, reason });
      await this.events.emit('TASK_UPDATED', { taskId: row.id, status: 'blocked' });
      await this.recordMessage(row.id, row.project_id, row.assigned_agent_id, 'AGENT_UNAVAILABLE', reason, []);
    }
    return interrupted.length;
  }

  private async schedulePass(): Promise<void> {
    const candidates = this.store.all<TaskRow>("SELECT * FROM tasks WHERE status IN ('queued','waiting') AND assigned_agent_id IS NOT NULL ORDER BY priority DESC,created_at ASC");
    for (const row of candidates) {
      const dependencies = parseJsonArray(row.dependencies);
      const dependencyStatuses = dependencies.map((id) => this.store.all<{ status: TaskStatus }>('SELECT status FROM tasks WHERE id=?', [id])[0]?.status);
      if (dependencyStatuses.some((status) => !status || ['failed', 'cancelled', 'blocked'].includes(status))) {
        await this.setStatus(row.id, 'blocked', 'A dependency failed, was cancelled, or is blocked.');
        continue;
      }
      if (dependencyStatuses.some((status) => status !== 'completed')) {
        if (row.status !== 'waiting') await this.setStatus(row.id, 'waiting', 'Waiting for task dependencies to complete.');
        continue;
      }
      const inFlight = this.store.all<TaskRow>("SELECT * FROM tasks WHERE status IN ('running','in_progress')");
      if (row.coordination_group) {
        const groupInFlight = inFlight.filter((task) => task.coordination_group === row.coordination_group);
        const groupLimit = Math.max(1, Math.min(this.maxConcurrency, Number(row.group_concurrency) || this.maxConcurrency));
        if (groupInFlight.length >= groupLimit) continue;
      }
      const sameProject = inFlight.filter((task) => task.project_id === row.project_id);
      if (sameProject.length) {
        const project = this.store.all<{ directory: string }>('SELECT directory FROM projects WHERE id=?', [row.project_id])[0];
        const isolatedParallel = row.execution_mode === 'parallel' && sameProject.every((task) => task.execution_mode === 'parallel') && project && await this.canIsolateProject(project.directory);
        if (!isolatedParallel) {
          if (row.execution_mode === 'parallel') await this.noteSharedWorkspaceConflict(row);
          continue;
        }
      }
      if (inFlight.length >= this.maxConcurrency) continue;
      await this.start(row);
    }
  }

  private async start(row: TaskRow): Promise<void> {
    const now = new Date().toISOString();
    const changed = await this.store.run('UPDATE tasks SET status=\'running\',started_at=COALESCE(started_at,?),updated_at=?,error=NULL WHERE id=? AND status IN (\'queued\',\'waiting\')', [now, now, row.id]);
    if (changed === 0) return;
    await this.store.run('UPDATE task_assignments SET status=\'running\',updated_at=? WHERE task_id=?', [now, row.id]);
    await this.events.emit('TASK_UPDATED', { taskId: row.id, status: 'running' });
    await this.recordMessage(row.id, row.project_id, row.assigned_agent_id, 'TASK_STARTED', `Started “${row.title}”.`, []);
    try {
      const current = this.getTask(row.id)!;
      const project = this.store.all<{ directory: string }>('SELECT directory FROM projects WHERE id=?', [row.project_id])[0];
      if (!project) throw new Error('Project was removed before dispatch');
      const dispatched = await this.dispatch({ ...current, workspaceRef: project.directory });
      const completedAt = new Date().toISOString();
      await this.store.run('UPDATE tasks SET session_id=?,workspace_ref=?,updated_at=? WHERE id=?', [dispatched.sessionId, dispatched.workspaceRef, completedAt, row.id]);
      await this.store.run('UPDATE task_assignments SET session_id=?,updated_at=? WHERE task_id=?', [dispatched.sessionId, completedAt, row.id]);
      const latest = this.getTask(row.id);
      await this.store.run('INSERT INTO workspace_associations (id,project_id,agent_id,task_id,workspace_ref,strategy,created_at,released_at) VALUES (?,?,?,?,?,?,?,?)', [randomUUID(), row.project_id, row.assigned_agent_id, row.id, dispatched.workspaceRef, dispatched.strategy ?? 'shared', completedAt, latest && terminal.has(latest.status) ? completedAt : null]);
      await this.store.run('UPDATE conflict_records SET resolved_at=? WHERE task_id=? AND kind=\'shared-workspace\' AND resolved_at IS NULL', [completedAt, row.id]);
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 2000) : 'Task dispatch failed';
      await this.setStatus(row.id, 'failed', reason);
    }
  }

  private async onTerminal(taskId: string): Promise<void> {
    const task = this.getTask(taskId);
    if (!task || !terminal.has(task.status)) return;
    const now = new Date().toISOString();
    await this.store.run('UPDATE task_assignments SET status=?,updated_at=? WHERE task_id=?', [task.status, now, taskId]);
    await this.store.run('UPDATE workspace_associations SET released_at=? WHERE task_id=? AND released_at IS NULL', [now, taskId]);
    const messageType = task.status === 'completed' ? 'TASK_COMPLETED' : task.status === 'failed' ? 'TASK_FAILED' : 'TASK_PROGRESS';
    const summary = task.status === 'failed' ? task.error ?? 'Task failed.' : `Task ${task.status}.`;
    await this.recordMessage(task.id, task.projectId, task.assignedAgentId, messageType, summary, []);
    if (task.title.startsWith('Review:') && task.dependencies?.length) {
      const reviewText = this.store.all<{ payload: string }>("SELECT payload FROM events WHERE type='AGENT_OUTPUT' ORDER BY timestamp DESC LIMIT 500")
        .map((row) => safePayload(row.payload))
        .find((payload) => payload.taskId === task.id)?.output;
      await this.recordMessage(task.dependencies[0]!, task.projectId, task.assignedAgentId, 'REVIEW_COMPLETED', task.status === 'completed' ? String(reviewText ?? 'Review completed without a captured summary.').slice(0, 2000) : `Review task ${task.status}: ${task.error ?? 'no details'}`, [`task:${task.id}`]);
    }
    if (task.title.startsWith('Correction:') && task.dependencies?.length) {
      await this.recordMessage(task.dependencies[0]!, task.projectId, task.assignedAgentId, task.status === 'completed' ? 'TASK_COMPLETED' : 'TASK_FAILED', `Correction task ${task.status}${task.error ? `: ${task.error}` : '.'}`, [`task:${task.id}`, ...(task.workspaceRef ? [`workspace:${task.workspaceRef}`] : [])]);
    }
    await this.schedule();
  }

  private async setStatus(id: string, status: TaskStatus, error: string | null): Promise<void> {
    const prior = this.getTask(id);
    if (!prior || prior.status === status || terminal.has(prior.status)) return;
    const now = new Date().toISOString();
    await this.store.run('UPDATE tasks SET status=?,error=?,updated_at=?,started_at=CASE WHEN ?=\'running\' THEN COALESCE(started_at,?) ELSE started_at END,completed_at=CASE WHEN ? IN (\'failed\',\'cancelled\') THEN ? ELSE completed_at END WHERE id=?', [status, error, now, status, now, status, now, id]);
    await this.store.run('UPDATE task_assignments SET status=?,updated_at=? WHERE task_id=?', [status, now, id]);
    if (status === 'blocked') await this.events.emit('TASK_BLOCKED', { taskId: id, projectId: prior.projectId, reason: error ?? 'Task is blocked.' });
    if (status === 'failed') await this.events.emit('TASK_FAILED', { taskId: id, projectId: prior.projectId, error: error ?? 'Task failed.' });
    if (status === 'cancelled') await this.events.emit('TASK_CANCELLED', { taskId: id, projectId: prior.projectId });
    await this.events.emit('TASK_UPDATED', { taskId: id, status });
  }

  private async noteSharedWorkspaceConflict(row: TaskRow): Promise<void> {
    const exists = this.store.all<{ id: string }>('SELECT id FROM conflict_records WHERE task_id=? AND kind=\'shared-workspace\' AND resolved_at IS NULL', [row.id])[0];
    if (exists) return;
    const summary = 'Parallel execution was requested, but both tasks use the canonical project folder. This task is queued until isolated Git worktrees are available.';
    const now = new Date().toISOString();
    await this.store.run('INSERT INTO conflict_records (id,project_id,task_id,path,kind,summary,created_at) VALUES (?,?,?,?,?,?,?)', [randomUUID(), row.project_id, row.id, null, 'shared-workspace', summary, now]);
    await this.events.emit('CONFLICT_DETECTED', { projectId: row.project_id, taskId: row.id, summary });
    await this.recordMessage(row.id, row.project_id, row.assigned_agent_id, 'CONFLICT_DETECTED', summary, []);
  }

  private async recordMessage(taskId: string, projectId: string, agentId: string | null, type: CollaborationMessage['type'], summary: string, artifacts: string[]): Promise<void> {
    const message: CollaborationMessage = {
      id: randomUUID(), sourceAgentId: agentId, destinationAgentId: null, projectId, taskId,
      timestamp: new Date().toISOString(), type, summary: summary.slice(0, 2000), artifactReferences: artifacts.slice(0, 50), correlationId: taskId,
    };
    await this.store.run('INSERT INTO collaboration_messages (id,source_agent_id,destination_agent_id,project_id,task_id,timestamp,type,summary,artifact_references,correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [message.id, message.sourceAgentId, message.destinationAgentId, projectId, taskId, message.timestamp, type, message.summary, JSON.stringify(message.artifactReferences), message.correlationId]);
    await this.events.emit('COLLABORATION_MESSAGE', message);
  }

  private toTask(row: TaskRow): DevelopmentTask {
    return {
      id: row.id, projectId: row.project_id, title: row.title, description: row.description, status: row.status,
      assignedAgentId: row.assigned_agent_id, sessionId: row.session_id, dependencies: parseJsonArray(row.dependencies),
      priority: Number(row.priority) || 0, executionMode: row.execution_mode, startedAt: row.started_at,
      completedAt: row.completed_at, error: row.error, resultSummary: row.result_summary, workspaceRef: row.workspace_ref,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
}

function parseJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function safePayload(value: string): Record<string, unknown> {
  try { const payload: unknown = JSON.parse(value); return payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}; }
  catch { return {}; }
}
