import { randomUUID } from 'node:crypto';
import { taskTransitions, type DevelopmentTask, type TaskStatus } from '@dualforge/shared';
import { EventBus } from '../events/event-bus.js';
import { SqliteStore } from '../database/store.js';

export class TaskService {
  constructor(private readonly store: SqliteStore, private readonly events: EventBus) {}

  async create(projectId: string, title: string, description = '', idempotencyKey: string | null = null): Promise<DevelopmentTask> {
    const safeTitle = title.trim().slice(0, 200);
    if (!safeTitle) throw new Error('Task title is required');
    if (!this.store.all('SELECT id FROM projects WHERE id=?', [projectId]).length) throw new Error('Project not found');
    const id = randomUUID(); const now = new Date().toISOString();
    await this.store.run('INSERT INTO tasks (id,project_id,title,description,status,assigned_agent_id,created_at,updated_at,idempotency_key) VALUES (?,?,?,?,?,?,?,?,?)', [id, projectId, safeTitle, description.slice(0, 20000), 'pending', null, now, now, idempotencyKey]);
    await this.events.emit('TASK_CREATED', { taskId: id, projectId });
    return { id, projectId, title: safeTitle, description: description.slice(0, 20000), status: 'pending', assignedAgentId: null, createdAt: now, updatedAt: now };
  }

  async updateStatus(id: string, status: TaskStatus): Promise<void> {
    const allowed: TaskStatus[] = ['pending', 'assigned', 'queued', 'running', 'waiting', 'blocked', 'in_progress', 'completed', 'failed', 'cancelled'];
    if (!allowed.includes(status)) throw new Error('Invalid task status');
    const current = this.store.all<{ status: TaskStatus }>('SELECT status FROM tasks WHERE id=?', [id])[0];
    if (!current) throw new Error('Task not found');
    if (current.status === status) return;
    if (!taskTransitions[current.status].includes(status)) throw new Error(`Invalid task transition: ${current.status} → ${status}`);
    const now = new Date().toISOString();
    await this.store.run('UPDATE tasks SET status=?,updated_at=?,started_at=CASE WHEN ? IN (\'running\',\'in_progress\') THEN COALESCE(started_at,?) ELSE started_at END,completed_at=CASE WHEN ? IN (\'completed\',\'failed\',\'cancelled\') THEN ? ELSE completed_at END WHERE id=?', [status, now, status, now, status, now, id]);
    await this.events.emit('TASK_UPDATED', { taskId: id, status });
  }

  async updateFromAgent(id: string, status: 'in_progress' | 'failed' | 'cancelled', reason?: string): Promise<void> {
    const existing = this.store.all<{ status: TaskStatus; project_id: string; error: string | null }>('SELECT status,project_id,error FROM tasks WHERE id=?', [id])[0];
    if (!existing || existing.status === status || ['completed', 'failed', 'cancelled'].includes(existing.status)) return;
    const now = new Date().toISOString();
    const error = reason?.trim().slice(0, 2000) || existing.error || 'Agent reported a task failure';
    await this.store.run('UPDATE tasks SET status=?,updated_at=?,started_at=COALESCE(started_at,?),completed_at=CASE WHEN ? IN (\'failed\',\'cancelled\') THEN ? ELSE completed_at END,error=CASE WHEN ?=\'failed\' THEN ? ELSE error END WHERE id=?', [status, now, now, status, now, status, error, id]);
    await this.store.run('UPDATE task_assignments SET status=?,updated_at=? WHERE task_id=? AND status IN (\'assigned\',\'running\')', [status, now, id]);
    if (status === 'failed') await this.events.emit('TASK_FAILED', { taskId: id, projectId: existing.project_id, error });
    if (status === 'cancelled') await this.events.emit('TASK_CANCELLED', { taskId: id, projectId: existing.project_id });
    await this.events.emit('TASK_UPDATED', { taskId: id, status });
  }

  async complete(id: string, projectId: string, sessionId: string, agentId: string): Promise<void> {
    const existing = this.store.all<{ status: TaskStatus }>('SELECT status FROM tasks WHERE id=? AND project_id=?', [id, projectId])[0];
    if (!existing || existing.status === 'completed' || existing.status === 'failed' || existing.status === 'cancelled') return;
    const now = new Date().toISOString();
    await this.store.run('UPDATE tasks SET status=?,updated_at=?,completed_at=?,session_id=COALESCE(session_id,?) WHERE id=?', ['completed', now, now, sessionId, id]);
    await this.store.run('UPDATE task_assignments SET status=\'completed\',session_id=COALESCE(session_id,?),updated_at=? WHERE task_id=?', [sessionId, now, id]);
    await this.events.emit('TASK_COMPLETED', { taskId: id, projectId, sessionId, agentId });
    await this.events.emit('TASK_UPDATED', { taskId: id, status: 'completed' });
  }
}
