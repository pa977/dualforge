import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../backend/src/database/store';
import { EventBus } from '../backend/src/events/event-bus';
import { TaskCoordinator } from '../backend/src/services/task-coordinator';
import { TaskService } from '../backend/src/services/task-service';
import { sanitizeTaskPrompt } from '@dualforge/agent-core/adapters/codex';

async function setup() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-coordination-'));
  const store = await SqliteStore.open(path.join(directory, 'db.sqlite'));
  const now = new Date().toISOString();
  await store.run('INSERT INTO projects (id,name,directory,created_at,is_active) VALUES (?,?,?,?,1)', ['p1', 'Test project', directory, now]);
  await store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,capabilities,available,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', ['opencode', 'OpenCode', 'cli', 'detected', 'disconnected', 'supported', '["task-submission"]', 1, now]);
  await store.run('INSERT INTO agent_capabilities (agent_id,capability,supported,details,updated_at) VALUES (?,?,?,?,?)', ['opencode', 'task-submission', 1, null, now]);
  const bus = new EventBus(async (event) => {
    await store.run('INSERT INTO events (id,type,payload,timestamp) VALUES (?,?,?,?)', [event.id, event.type, JSON.stringify(event.payload), event.timestamp]);
  }, () => undefined);
  const service = new TaskService(store, bus);
  const dispatched: string[] = [];
  const coordinator = new TaskCoordinator(store, bus, service, async (task) => {
    dispatched.push(task.id);
    return { sessionId: `session-${task.id}`, workspaceRef: task.workspaceRef };
  }, async () => undefined, 1);
  return { directory, store, bus, service, coordinator, dispatched };
}

const activeStores: Array<Awaited<ReturnType<typeof setup>>> = [];
afterEach(async () => {
  for (const entry of activeStores.splice(0)) {
    await entry.store.close();
    await rm(entry.directory, { recursive: true, force: true });
  }
});

describe('Task coordinator', () => {
  it('waits for dependencies, starts queued work in order, and deduplicates a client retry', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const first = await ctx.coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'First', description: 'Do first', idempotencyKey: 'request-1' });
    expect(first.status).toBe('running');
    const duplicate = await ctx.coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'Ignored retry', description: 'Do not dispatch twice', idempotencyKey: 'request-1' });
    expect(duplicate.id).toBe(first.id);
    const dependent = await ctx.coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'Second', description: 'Wait for first', dependencies: [first.id] });
    expect(dependent.status).toBe('waiting');
    expect(ctx.dispatched).toEqual([first.id]);

    await ctx.service.complete(first.id, 'p1', `session-${first.id}`, 'opencode');
    await vi.waitFor(() => expect(ctx.dispatched).toContain(dependent.id));
    await ctx.coordinator.waitForIdle();
    expect(ctx.coordinator.getTask(dependent.id)?.status).toBe('running');
    expect(ctx.dispatched).toEqual([first.id, dependent.id]);
    expect(ctx.coordinator.getTask(dependent.id)?.dependencies).toEqual([first.id]);
  });

  it('records and serializes parallel work that shares the canonical project directory', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const first = await ctx.coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'Writer A', description: 'Edit files' });
    const second = await ctx.coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'Writer B', description: 'Edit other files', executionMode: 'parallel' });
    expect(first.status).toBe('running');
    expect(second.status).toBe('queued');
    expect(ctx.store.all<{ kind: string; task_id: string }>('SELECT kind,task_id FROM conflict_records WHERE project_id=? AND resolved_at IS NULL', ['p1'])).toMatchObject([{ kind: 'shared-workspace', task_id: second.id }]);

    await ctx.service.complete(first.id, 'p1', `session-${first.id}`, 'opencode');
    await vi.waitFor(() => expect(ctx.dispatched).toContain(second.id));
    await ctx.coordinator.waitForIdle();
    expect(ctx.coordinator.getTask(second.id)?.status).toBe('running');
    expect(ctx.dispatched).toEqual([first.id, second.id]);
  });

  it('runs independent tasks in different project workspaces when concurrency is configured above one', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const now = new Date().toISOString();
    await ctx.store.run('INSERT INTO projects (id,name,directory,created_at,is_active) VALUES (?,?,?,?,0)', ['p2', 'Other project', `${ctx.directory}-other`, now]);
    const coordinator = new TaskCoordinator(ctx.store, ctx.bus, ctx.service, async (task) => {
      ctx.dispatched.push(task.id);
      return { sessionId: `session-${task.id}`, workspaceRef: task.workspaceRef };
    }, async () => undefined, 2);
    const first = await coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'Project one', description: 'Independent project task', executionMode: 'parallel' });
    const second = await coordinator.createAssignedTask({ projectId: 'p2', agentId: 'opencode', title: 'Project two', description: 'Independent project task', executionMode: 'parallel' });
    await coordinator.waitForIdle();
    expect(first.status).toBe('running');
    expect(second.status).toBe('running');
    expect(ctx.dispatched).toEqual([first.id, second.id]);
    expect(ctx.store.all('SELECT * FROM conflict_records')).toHaveLength(0);
  });

  it('dispatches same-project parallel tasks when worktree isolation is available', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const coordinator = new TaskCoordinator(ctx.store, ctx.bus, ctx.service, async (task) => {
      ctx.dispatched.push(task.id);
      return { sessionId: `session-${task.id}`, workspaceRef: `${task.workspaceRef}-${task.id}`, strategy: 'git-worktree' };
    }, async () => undefined, 2, async () => true);
    const first = await coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'Backend task', description: 'Implement backend', executionMode: 'parallel' });
    const second = await coordinator.createAssignedTask({ projectId: 'p1', agentId: 'opencode', title: 'Frontend task', description: 'Implement frontend', executionMode: 'parallel' });
    expect(first.status).toBe('running');
    expect(second.status).toBe('running');
    expect(ctx.dispatched).toEqual([first.id, second.id]);
    expect(ctx.store.all<{ strategy: string }>('SELECT strategy FROM workspace_associations WHERE project_id=?', ['p1']).every((row) => row.strategy === 'git-worktree')).toBe(true);
    expect(ctx.store.all('SELECT * FROM conflict_records')).toHaveLength(0);
  });

  it('schedules three distinct coding agents with worktree isolation and configurable concurrency', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const now = new Date().toISOString();
    for (const id of ['codex', 'antigravity']) {
      await ctx.store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,capabilities,available,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', [id, id, 'cli', 'detected', 'connected', 'supported', '["task-submission"]', 1, now]);
      await ctx.store.run('INSERT INTO agent_capabilities (agent_id,capability,supported,details,updated_at) VALUES (?,?,?,?,?)', [id, 'task-submission', 1, null, now]);
    }
    const coordinator = new TaskCoordinator(ctx.store, ctx.bus, ctx.service, async (task) => {
      ctx.dispatched.push(task.id);
      return { sessionId: `session-${task.id}`, workspaceRef: `${task.workspaceRef}-${task.id}`, strategy: 'git-worktree' };
    }, async () => undefined, 3, async () => true);
    const tasks = await Promise.all((['opencode', 'codex', 'antigravity'] as const).map((agentId) => coordinator.createAssignedTask({ projectId: 'p1', agentId, title: `${agentId} task`, description: 'Independent implementation', executionMode: 'parallel' })));
    await coordinator.waitForIdle();
    expect(tasks.map((task) => coordinator.getTask(task.id)?.status)).toEqual(['running', 'running', 'running']);
    expect(ctx.dispatched).toHaveLength(3);
    expect(ctx.store.all<{ agent_id: string; strategy: string }>('SELECT agent_id,strategy FROM workspace_associations WHERE project_id=?', ['p1']).map((row) => row.agent_id).sort()).toEqual(['antigravity', 'codex', 'opencode']);
  });

  it('enforces a per-run concurrency ceiling while allowing later tasks to proceed', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const now = new Date().toISOString();
    for (const id of ['codex', 'antigravity']) {
      await ctx.store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,capabilities,available,updated_at) VALUES (?,?,\'cli\',\'detected\',\'connected\',\'supported\',?,1,?)', [id, id, '["task-submission"]', now]);
      await ctx.store.run('INSERT INTO agent_capabilities (agent_id,capability,supported,updated_at) VALUES (?,\'task-submission\',1,?)', [id, now]);
    }
    const coordinator = new TaskCoordinator(ctx.store, ctx.bus, ctx.service, async (task) => {
      ctx.dispatched.push(task.id);
      return { sessionId: `group-${task.id}`, workspaceRef: `${task.workspaceRef}-${task.id}` };
    }, async () => undefined, 3, async () => true);
    const tasks = await Promise.all(['opencode', 'codex', 'antigravity'].map((agentId) => coordinator.createAssignedTask({ projectId: 'p1', agentId, title: `Run task ${agentId}`, description: 'Independent task', executionMode: 'parallel', coordinationGroup: 'run-1', groupConcurrency: 2 })));
    await coordinator.waitForIdle();
    expect(ctx.dispatched).toHaveLength(2);
    const running = tasks.find((task) => coordinator.getTask(task.id)?.status === 'running')!;
    await ctx.service.complete(running.id, 'p1', `group-${running.id}`, running.assignedAgentId!);
    await coordinator.waitForIdle();
    expect(ctx.dispatched).toHaveLength(3);
  });

  it('persists a blocked task instead of pretending Freebuff can accept work', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const now = new Date().toISOString();
    await ctx.store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,capabilities,available,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', ['freebuff', 'Freebuff', 'cli', 'not-found', 'disconnected', 'limited', '[]', 0, now]);
    const task = await ctx.coordinator.createAssignedTask({ projectId: 'p1', agentId: 'freebuff', title: 'Unsupported', description: 'Must stay blocked' });
    expect(task.status).toBe('blocked');
    expect(task.error).toContain('interactive CLI only');
    expect(ctx.dispatched).toEqual([]);
    expect(ctx.store.all('SELECT * FROM collaboration_messages WHERE task_id=? AND type=?', [task.id, 'TASK_ASSIGNED'])).toHaveLength(1);
  });

  it('does not dispatch a queued task that was cancelled before its guarded status update', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const task = await ctx.service.create('p1', 'Cancelled early', 'Must not be dispatched');
    await ctx.store.run("UPDATE tasks SET status='queued',assigned_agent_id='opencode' WHERE id=?", [task.id]);
    const originalRun = ctx.store.run.bind(ctx.store);
    let intercepted = false;
    ctx.store.run = async (sql: string, params: unknown[] = []) => {
      if (!intercepted && sql.startsWith("UPDATE tasks SET status='running'")) {
        intercepted = true;
        await originalRun("UPDATE tasks SET status='cancelled' WHERE id=?", [task.id]);
      }
      return originalRun(sql, params);
    };
    await ctx.coordinator.schedule();
    expect(intercepted).toBe(true);
    expect(ctx.dispatched).toEqual([]);
    expect(ctx.coordinator.getTask(task.id)?.status).toBe('cancelled');
  });

  it('marks in-flight tasks blocked after a backend restart for manual review', async () => {
    const ctx = await setup(); activeStores.push(ctx);
    const task = await ctx.service.create('p1', 'Interrupted', 'Do not redispatch automatically');
    await ctx.store.run('UPDATE tasks SET status=\'running\',assigned_agent_id=\'opencode\' WHERE id=?', [task.id]);
    expect(await ctx.coordinator.recoverInterruptedTasks()).toBe(1);
    expect(ctx.coordinator.getTask(task.id)).toMatchObject({ status: 'blocked', error: expect.stringContaining('Backend restarted') });
    expect(ctx.dispatched).toEqual([]);
  });

  it('removes null bytes from CLI task prompts', () => {
    expect(sanitizeTaskPrompt('Review\0 binary content')).toBe('Review binary content');
    expect(sanitizeTaskPrompt('clean prompt')).toBe('clean prompt');
  });
});
