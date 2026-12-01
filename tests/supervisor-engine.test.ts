import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DevelopmentTask } from '@dualforge/shared';
import { OllamaSupervisor, SupervisorContextEngine, type PlannedTask } from '@dualforge/supervisor';
import { SqliteStore } from '../backend/src/database/store.js';
import { EventBus } from '../backend/src/events/event-bus.js';
import { TaskCoordinator } from '../backend/src/services/task-coordinator.js';
import { GitWorktreeManager } from '../backend/src/services/git-worktree-manager.js';
import { detectTestCommand, runTests } from '../backend/src/services/test-runner.js';
import { isValidRunTransition, SupervisorEngine, type RunState } from '../backend/src/services/supervisor-engine.js';

describe('Supervisor engine deterministic orchestration', () => {
  let root: string;
  let store: SqliteStore;
  let bus: EventBus;
  let engine: SupervisorEngine;
  let project: { id: string; name: string; directory: string };
  let created: DevelopmentTask[];
  const plan: PlannedTask[] = [
    { title: 'Build calculator module', description: 'Create a Python calculator module.', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Calculator exports add and subtract.', reviewRequired: true },
    { title: 'Add tests and README', description: 'Add automated tests and documentation.', agentId: 'opencode', dependencies: [0], acceptanceCriteria: 'Tests pass and README exists.', reviewRequired: true },
  ];

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-supervisor-engine-'));
    project = { id: randomUUID(), name: 'Calculator', directory: path.join(root, 'project') };
    const { mkdir } = await import('node:fs/promises');
    await mkdir(project.directory, { recursive: true });
    await writeFile(path.join(project.directory, 'test_calculator.py'), 'def test_smoke():\n    assert 1 + 1 == 2\n');
    store = await SqliteStore.open(path.join(root, 'data.sqlite'));
    await store.run('INSERT INTO projects (id,name,directory,created_at,last_opened_at,is_active) VALUES (?,?,?,?,?,1)', [project.id, project.name, project.directory, new Date().toISOString(), null]);
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('opencode','OpenCode','cli','detected','connected','supported','opencode','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    bus = new EventBus(() => undefined, () => undefined);
    created = [];
    const fakeTasks = {
      concurrencyLimit: 2,
      createAssignedTask: async (input: { projectId: string; title: string; description: string; agentId: string; dependencies?: string[]; executionMode?: string; idempotencyKey?: string }) => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await store.run('INSERT INTO tasks (id,project_id,title,description,status,assigned_agent_id,dependencies,execution_mode,idempotency_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [id, input.projectId, input.title, input.description, 'queued', input.agentId, JSON.stringify(input.dependencies ?? []), input.executionMode ?? 'parallel', input.idempotencyKey ?? null, now, now]);
        const task: DevelopmentTask = { id, projectId: input.projectId, title: input.title, description: input.description, status: 'queued', assignedAgentId: input.agentId, dependencies: input.dependencies ?? [], executionMode: 'parallel', createdAt: now, updatedAt: now };
        created.push(task); return task;
      },
      getTask: (id: string) => created.find((task) => task.id === id),
      listTasks: (projectId?: string) => created.filter((task) => !projectId || task.projectId === projectId),
      cancelTask: async (id: string) => { const task = created.find((item) => item.id === id); if (task) task.status = 'cancelled'; },
      recordConflict: async () => undefined,
      recordChange: async () => undefined,
    } as unknown as TaskCoordinator;
    const worktrees = { reviewArtifact: async () => ({ files: ['src/changed.ts'], diff: 'diff --git a/src/changed.ts b/src/changed.ts\n+implemented' }), integrate: async () => ({ files: [] as string[], targetBranch: 'main' }), canIsolate: async () => false } as unknown as GitWorktreeManager;
    const supervisor = {
      createPlan: async () => ({ tasks: plan, source: 'gemma' as const }),
      decide: async (_context: unknown, _allowed: unknown, fallback: { action: string }) => ({ decision: fallback, source: 'fallback' as const, invalidAttempts: 0 }),
    } as unknown as OllamaSupervisor;
    engine = new SupervisorEngine({ store, bus, tasks: fakeTasks, worktrees, supervisor, contextEngine: new SupervisorContextEngine(), limits: { testTimeoutMs: 30000, runTimeoutMs: 600000 } });
  });

  afterEach(async () => { engine.close(); await store.close(); await rm(root, { recursive: true, force: true }); });

  it('enforces valid run state transitions', () => {
    expect(isValidRunTransition('PLANNING', 'AWAITING_APPROVAL')).toBe(true);
    expect(isValidRunTransition('COMPLETED', 'EXECUTING')).toBe(false);
    expect(isValidRunTransition('INTEGRATING', 'REVIEWING')).toBe(true);
    expect(isValidRunTransition('FAILED', 'FAILED')).toBe(false);
  });

  it('generates a plan, waits for approval, and dispatches dependency-aware tasks', async () => {
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'manual' }, project) as { id: string; state: RunState; plan: PlannedTask[] };
    expect(run.state).toBe('AWAITING_APPROVAL');
    expect(run.plan).toHaveLength(2);
    const approved = await engine.approveRun(run.id) as { state: RunState };
    expect(approved.state).toBe('EXECUTING');
    expect(created).toHaveLength(2);
    expect(created[1]?.dependencies).toEqual([created[0]!.id]);
    const decisions = store.all<{ action: string }>('SELECT action FROM supervisor_decisions WHERE run_id=? ORDER BY timestamp', [run.id]);
    expect(decisions.map((row) => row.action)).toContain('CREATE_PLAN');
    expect(decisions.filter((row) => row.action === 'ASSIGN_TASK')).toHaveLength(2);
  });

  it('runs real local tests, integrates without a worktree, and reports truthfully', async () => {
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    await engine.approveRun(run.id).catch(() => undefined);
    for (const task of created) { task.status = 'completed'; await bus.emit('TASK_COMPLETED', { taskId: task.id, projectId: project.id } as never); }
    await engine.idle();
    const detail = engine.getRunDetail(run.id);
    expect(detail.state).toBe('BLOCKED');
    const tests = store.all<{ passed: number; command: string }>('SELECT passed,command FROM supervisor_test_results WHERE run_id=?', [run.id]);
    expect(tests.length).toBeGreaterThan(0);
    expect(tests[0]?.command).toContain('pytest');
    expect(tests.some((test) => test.passed === 1)).toBe(true);
    const report = detail.report as { status: string; tests: string; integration: string; reasons: string[] };
    expect(report.status).toBe('PARTIAL');
    expect(report.tests).toBe('PASSED');
    expect(report.integration).toContain('No isolated worktree');
    expect(report.reasons.join(' ')).toContain('independent review');
  }, 30000);

  it('enforces approval modes, pause/resume, and emergency stop', async () => {
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'semi-autonomous' }, project) as { id: string; state: RunState };
    expect(run.state).toBe('AWAITING_APPROVAL');
    await engine.pauseRun(run.id);
    expect((engine.getRun(run.id)?.state)).toBe('PAUSED');
    await engine.resumeRun(run.id);
    expect(engine.getRun(run.id)?.state).toBe('EXECUTING');
    await engine.emergencyStop();
    expect(engine.isEmergencyStopped).toBe(true);
    expect(engine.getRun(run.id)?.state).toBe('BLOCKED');
    await expect(engine.createRun({ objective: 'Another', mode: 'autonomous', autonomousApproved: true }, project)).rejects.toThrow(/emergency/i);
    engine.clearEmergencyStop();
    expect(engine.isEmergencyStopped).toBe(false);
  });

  it('persists state and marks uncertain active runs for manual review after restart', async () => {
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    expect(await engine.recoverRuns()).toBe(1);
    expect(engine.getRun(run.id)?.state).toBe('PAUSED');
    const recovered = await new SupervisorEngine({ store, bus, tasks: engine['options'].tasks, worktrees: engine['options'].worktrees, supervisor: engine['options'].supervisor, contextEngine: new SupervisorContextEngine() }).recoverRuns();
    expect(recovered).toBe(0);
    expect(store.all('SELECT id FROM supervisor_runs WHERE id=?', [run.id])).toHaveLength(1);
  });

  it('automatically requests cross-agent review and creates a bounded correction task', async () => {
    await store.run("INSERT OR REPLACE INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'semi-autonomous' }, project) as { id: string; state: RunState };
    expect(run.state).toBe('AWAITING_APPROVAL');
    await engine.approveRun(run.id);
    const implementation = created.find((task) => !task.title.startsWith('Review:'))!;
    implementation.status = 'completed';
    await bus.emit('TASK_COMPLETED', { taskId: implementation.id, projectId: project.id } as never);
    await engine.idle();
    const reviews = created.filter((task) => task.title.startsWith('Review:'));
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.assignedAgentId).toBe('codex');
    expect(engine.getRun(run.id)?.state).toBe('REVIEWING');

    await store.run('INSERT INTO events (id,type,payload,timestamp) VALUES (?,?,?,?)', [randomUUID(), 'AGENT_OUTPUT', JSON.stringify({ taskId: reviews[0]!.id, output: 'CHANGES_REQUIRED\n- Division by zero is not handled.' }), new Date().toISOString()]);
    reviews[0]!.status = 'completed';
    await bus.emit('TASK_COMPLETED', { taskId: reviews[0]!.id, projectId: project.id } as never);
    await engine.idle();
    const corrections = created.filter((task) => task.title.startsWith('Correction:'));
    expect(corrections).toHaveLength(1);
    expect(corrections[0]?.assignedAgentId).toBe('opencode');
    const decisions = store.all<{ action: string }>('SELECT action FROM supervisor_decisions WHERE run_id=?', [run.id]).map((row) => row.action);
    expect(decisions).toContain('REQUEST_REVIEW');
    expect(decisions).toContain('REQUEST_CORRECTION');
    expect(JSON.parse(String(engine.getRun(run.id)?.counters)).corrections).toBe(1);
    const reviewRows = store.all<{ verdict: string }>('SELECT verdict FROM supervisor_reviews WHERE run_id=?', [run.id]);
    expect(reviewRows[0]?.verdict).toBe('CHANGES_REQUIRED');
  }, 30000);

  it('keeps OpenCode as the primary coder when Ollama is unavailable and both agents are eligible', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].supervisor.createPlan = async () => { throw new Error('Ollama is unavailable'); };
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'autonomous', autonomousApproved: true }, project) as { id: string; state: RunState; plan: PlannedTask[] };
    expect(run.state).toBe('PAUSED');
    expect(run.plan).toHaveLength(1);
    expect(run.plan[0]?.agentId).toBe('opencode');
    expect(store.all<{ plan_source: string }>('SELECT plan_source FROM supervisor_runs WHERE id=?', [run.id])[0]?.plan_source).toBe('fallback');
  });

  it('delegates a planned task to Antigravity and reviews it with another agent', async () => {
    await store.run("INSERT OR REPLACE INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('antigravity','Antigravity CLI','cli','detected','connected','supported','agy','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].supervisor.createPlan = async () => ({
      tasks: [{ title: 'Implement UI', description: 'Create the UI', agentId: 'antigravity', dependencies: [], acceptanceCriteria: 'UI renders', reviewRequired: true }],
      source: 'gemma' as const,
    });
    const run = await engine.createRun({ objective: 'Build a UI', mode: 'semi-autonomous' }, project) as { id: string };
    await engine.approveRun(run.id);
    const implementation = created.find((task) => !task.title.startsWith('Review:'))!;
    expect(implementation.assignedAgentId).toBe('antigravity');
    implementation.status = 'completed';
    await bus.emit('TASK_COMPLETED', { taskId: implementation.id, projectId: project.id } as never);
    await engine.idle();
    const review = created.find((task) => task.title.startsWith('Review:'));
    expect(review?.assignedAgentId).toBe('opencode');
    expect(store.all<{ action: string }>('SELECT action FROM supervisor_decisions WHERE run_id=?', [run.id]).map((row) => row.action)).toContain('REQUEST_REVIEW');
  });

  it('decomposes substantial ALL_AVAILABLE requests and distributes work deterministically', async () => {
    for (const [id, name] of [['codex', 'Codex'], ['antigravity', 'Antigravity']]) await store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES (?,?,\'cli\',\'detected\',\'connected\',\'supported\',?,?,1,?)', [id, name, id, '["task-submission"]', new Date().toISOString()]);
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Build application', description: 'Implement the full app', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'The requested application works', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Build an inventory management web application with a REST API, SQLite database, responsive frontend, automated tests and documentation.', mode: 'manual' }, project) as { id: string; plan: PlannedTask[]; collaborationPolicy: string; eligibleAgents: string[]; maxConcurrency: number };
    expect(run.collaborationPolicy).toBe('ALL_AVAILABLE');
    expect(run.eligibleAgents).toEqual(['opencode', 'antigravity', 'codex']);
    expect(run.plan).toHaveLength(3);
    expect(run.plan[0]?.agentId).toBe('opencode');
    expect(new Set(run.plan.map((task) => task.agentId))).toEqual(new Set(run.eligibleAgents));
    expect(run.maxConcurrency).toBe(1);
  });

  it('runs independent cross-agent reviews until every eligible agent has participated', async () => {
    for (const [id, name] of [['codex', 'Codex'], ['antigravity', 'Antigravity']]) await store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES (?,?,\'cli\',\'detected\',\'connected\',\'supported\',?,?,1,?)', [id, name, id, '["task-submission"]', new Date().toISOString()]);
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const finishTask = async (task: DevelopmentTask) => {
      task.status = 'completed';
      await store.run("UPDATE tasks SET status='completed',started_at=COALESCE(started_at,?),completed_at=? WHERE id=?", [new Date().toISOString(), new Date().toISOString(), task.id]);
      await bus.emit('TASK_COMPLETED', { taskId: task.id, projectId: project.id } as never);
      await engine.idle();
    };
    const implementation = created.find((task) => task.title === 'Implement API')!;
    await finishTask(implementation);
    for (const reviewerId of ['antigravity', 'codex']) {
      const review = created.find((task) => task.title.startsWith('Review:') && task.assignedAgentId === reviewerId && task.status !== 'completed');
      expect(review).toBeDefined();
      await finishTask(review!);
    }
    const reviewRows = store.all<{ reviewer_agent_id: string }>('SELECT reviewer_agent_id FROM supervisor_reviews WHERE run_id=? ORDER BY reviewer_agent_id', [run.id]);
    expect(reviewRows.map((row) => row.reviewer_agent_id)).toEqual(['antigravity', 'codex']);
    expect(store.all<{ type: string }>('SELECT type FROM collaboration_messages WHERE project_id=? AND type IN (\'REVIEW_REQUESTED\',\'REVIEW_COMPLETED\')', [project.id]).map((row) => row.type)).toContain('REVIEW_REQUESTED');
    expect(store.all<{ type: string }>('SELECT type FROM collaboration_messages WHERE project_id=? AND type IN (\'REVIEW_REQUESTED\',\'REVIEW_COMPLETED\')', [project.id]).map((row) => row.type)).toContain('REVIEW_COMPLETED');
    const detail = engine.getRunDetail(run.id);
    expect(detail.state).toBe('COMPLETED');
    expect((detail.report as { participatingAgents: string[] }).participatingAgents.sort()).toEqual(['antigravity', 'codex', 'opencode']);
  }, 30000);

  it('honors SINGLE_AGENT selection without dispatching other agents', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    const run = await engine.createRun({ objective: 'A simple request', mode: 'manual', collaborationPolicy: 'SINGLE_AGENT', selectedAgentId: 'codex' }, project) as { plan: PlannedTask[]; eligibleAgents: string[]; collaborationPolicy: string };
    expect(run.collaborationPolicy).toBe('SINGLE_AGENT');
    expect(run.eligibleAgents).toEqual(['codex']);
    expect(run.plan.every((task) => task.agentId === 'codex')).toBe(true);
  });

  it('does not create a review task when no actual code artifact is available', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].worktrees.reviewArtifact = async () => ({ files: [], diff: '' });
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const implementation = created.find((task) => task.title === 'Implement API')!;
    implementation.status = 'completed';
    await bus.emit('TASK_COMPLETED', { taskId: implementation.id, projectId: project.id } as never);
    await engine.idle();
    expect(created.some((task) => task.title.startsWith('Review:'))).toBe(false);
    expect(store.all<{ verdict: string }>('SELECT verdict FROM supervisor_reviews WHERE run_id=?', [run.id]).map((row) => row.verdict)).toContain('UNVERIFIED');
  }, 30000);

  it('excludes an execution-failing agent and reassigns the task once to a healthy peer', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const task = created[0]!;
    task.status = 'failed';
    await store.run("UPDATE tasks SET status='failed',error=? WHERE id=?", ['Agent failed task', task.id]);
    await bus.emit('TASK_FAILED', { taskId: task.id, projectId: project.id, error: 'Antigravity reported a failed step.' } as never);
    await engine.idle();

    const mapping = store.all<{ plan_index: number; task_id: string | null }>('SELECT plan_index,task_id FROM supervisor_run_tasks WHERE run_id=? AND plan_index=0', [run.id])[0];
    const replacement = created.find((candidate) => candidate.id === mapping?.task_id);
    expect(replacement?.assignedAgentId).toBe('codex');
    expect(replacement?.id).not.toBe(task.id);
    expect(JSON.parse(String(engine.getRun(run.id)?.excluded_agents)).map((entry: { id: string }) => entry.id)).toContain('opencode');
    expect(store.all<{ action: string }>('SELECT action FROM supervisor_decisions WHERE run_id=? AND action=?', [run.id, 'REASSIGN_TASK'])).toHaveLength(1);
  }, 30000);

  it('bounds correction and retry counters', async () => {
    const run = await engine.createRun({ objective: 'Build a Python calculator', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const task = created[0]!;
    for (let index = 0; index < 5; index += 1) await bus.emit('TASK_FAILED', { taskId: task.id, projectId: project.id, error: 'worker timed out' } as never);
    await engine.idle();
    const counters = JSON.parse(String(engine.getRun(run.id)?.counters)) as Record<string, number>;
    expect((counters.retries ?? 0) + (counters.corrections ?? 0)).toBeGreaterThan(0);
    expect(counters.retries ?? 0).toBeLessThanOrEqual(3);
    expect(store.all('SELECT id FROM supervisor_decisions WHERE run_id=? AND action IN (\'RETRY_TASK\',\'REASSIGN_TASK\',\'FAIL_RUN\',\'PAUSE_RUN\')', [run.id]).length).toBeGreaterThan(0);
  });

  it('does not fabricate tests when the project has no local test files', async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), 'dualforge-no-tests-'));
    try {
      await writeFile(path.join(empty, 'package.json'), JSON.stringify({ name: 'empty', version: '1.0.0' }));
      const command = detectTestCommand(empty);
      expect(command.args).toEqual([]);
      expect(command.reason).toMatch(/no python test files/i);
      const result = await runTests({ projectDirectory: empty, command });
      expect(result.skipped).toBe(true);
      expect(result.passed).toBe(false);
    } finally { await rm(empty, { recursive: true, force: true }); }
  });

  it('classifies pytest output with no collected tests as no tests rather than failure', async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), 'dualforge-no-collected-tests-'));
    try {
      await writeFile(path.join(empty, 'test_placeholder.py'), '# deliberately empty\n');
      const result = await runTests({ projectDirectory: empty, command: detectTestCommand(empty), timeoutMs: 30000 });
      expect(result.passed).toBe(false);
      expect(result.noTests).toBe(true);
    } finally { await rm(empty, { recursive: true, force: true }); }
  }, 30000);

  it('keeps agents eligible and requests a correction when no review artifact is available', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].worktrees.reviewArtifact = async () => ({ files: [], diff: '' });
    await writeFile(path.join(project.directory, 'test_calculator.py'), 'def test_failure():\n    assert False\n');
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const implementation = created.find((task) => task.title === 'Implement API')!;
    await store.run("UPDATE tasks SET status='completed',completed_at=? WHERE id=?", [new Date().toISOString(), implementation.id]);
    implementation.status = 'completed';
    await bus.emit('TASK_COMPLETED', { taskId: implementation.id, projectId: project.id } as never);
    await engine.idle();
    expect(created.some((task) => task.title.startsWith('Review:'))).toBe(false);
    const exclusions = JSON.parse(String(engine.getRun(run.id)?.excluded_agents)) as Array<{ id: string; reason: string }>;
    expect(exclusions.some((entry) => /artifact/i.test(entry.reason))).toBe(false);
    expect(created.some((task) => task.title.startsWith('Correction:'))).toBe(true);
    expect(String(engine.getRun(run.id)?.error ?? '')).not.toContain('No eligible agent');
  }, 30000);

  it('uses recorded filesystem changes as a real review artifact in a non-Git project', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].worktrees.reviewArtifact = async () => ({ files: [], diff: '' });
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const implementation = created.find((task) => task.title === 'Implement API')!;
    await store.run('INSERT INTO change_records (id,project_id,task_id,agent_id,path,change_type,source,detected_at,summary) VALUES (?,?,?,?,?,?,?,?,?)', [randomUUID(), project.id, null, null, 'test_calculator.py', 'modified', 'filesystem', new Date().toISOString(), 'filesystem observed modified for test_calculator.py']);
    await store.run("UPDATE tasks SET status='completed',completed_at=? WHERE id=?", [new Date().toISOString(), implementation.id]);
    implementation.status = 'completed';
    await bus.emit('TASK_COMPLETED', { taskId: implementation.id, projectId: project.id } as never);
    await engine.idle();
    const review = created.find((task) => task.title.startsWith('Review:'));
    expect(review?.assignedAgentId).toBe('codex');
    expect(review?.description).toContain('test_calculator.py');
    expect(store.all<{ plan_source: string }>('SELECT plan_source FROM supervisor_runs WHERE id=?', [run.id])[0]?.plan_source).toBe('gemma');
  }, 30000);

  it('omits binary content from recorded review artifacts', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].worktrees.reviewArtifact = async () => ({ files: [], diff: '' });
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const implementation = created.find((task) => task.title === 'Implement API')!;
    await writeFile(path.join(project.directory, 'blob.bin'), 'binary\0content');
    await store.run('INSERT INTO change_records (id,project_id,task_id,agent_id,path,change_type,source,detected_at,summary) VALUES (?,?,?,?,?,?,?,?,?)', [randomUUID(), project.id, null, null, 'blob.bin', 'modified', 'filesystem', new Date().toISOString(), 'filesystem observed modified for blob.bin']);
    await store.run("UPDATE tasks SET status='completed',completed_at=? WHERE id=?", [new Date().toISOString(), implementation.id]);
    implementation.status = 'completed';
    await bus.emit('TASK_COMPLETED', { taskId: implementation.id, projectId: project.id } as never);
    await engine.idle();
    const review = created.find((task) => task.title.startsWith('Review:'));
    expect(review?.description).toContain('(binary content omitted)');
    expect(review?.description).not.toContain('\0');
    expect(store.all<{ verdict: string }>('SELECT verdict FROM supervisor_reviews WHERE run_id=?', [run.id]).map((row) => row.verdict)).not.toContain('UNVERIFIED');
  }, 30000);

  it('allows a second worktree integration after the first integration dirtied the canonical workspace', async () => {
    const flags: boolean[] = [];
    engine['options'].worktrees.integrate = async (_directory: string, _repository: string, allowOwnedChanges = false) => { flags.push(allowOwnedChanges); return { files: [] as string[], targetBranch: 'main' }; };
    engine['options'].supervisor.createPlan = async () => ({ tasks: [
      { title: 'Build module A', description: 'Create module A', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'A works', reviewRequired: false },
      { title: 'Build module B', description: 'Create module B', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'B works', reviewRequired: false },
    ], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Build modules A and B', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const ids = [created[0]!.id, created[1]!.id];
    for (const id of ids) await store.run('INSERT INTO worktree_metadata (id,project_id,task_id,agent_id,repository,directory,branch,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)', [randomUUID(), project.id, id, 'opencode', 'repo', path.join(root, `wt-${id.slice(0, 8)}`), `dualforge/${id.slice(0, 8)}`, 'active', new Date().toISOString()]);
    await engine['performIntegration'](run.id, 0, ids[0]!);
    await engine['performIntegration'](run.id, 1, ids[1]!);
    expect(flags).toEqual([false, true]);
  }, 30000);

  it('reassigns a failed task to the least loaded healthy agent', async () => {
    for (const [id, name] of [['antigravity', 'Antigravity CLI'], ['codex', 'Codex']]) await store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES (?,?,\'cli\',\'detected\',\'connected\',\'supported\',?,?,1,?)', [id, name, id, '["task-submission"]', new Date().toISOString()]);
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'antigravity', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const original = created[0]!;
    const busy = { ...original, id: randomUUID(), title: 'Busy task', status: 'running', assignedAgentId: 'opencode' } as DevelopmentTask;
    created.push(busy);
    await store.run('INSERT INTO tasks (id,project_id,title,description,status,assigned_agent_id,dependencies,execution_mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)', [busy.id, project.id, busy.title, busy.description, 'running', 'opencode', '[]', 'parallel', busy.createdAt, busy.updatedAt]);
    original.status = 'failed';
    await store.run("UPDATE tasks SET status='failed',error=? WHERE id=?", ['Antigravity reported a failed step.', original.id]);
    await bus.emit('TASK_FAILED', { taskId: original.id, projectId: project.id, error: 'Antigravity reported a failed step.' } as never);
    await engine.idle();
    const mapping = store.all<{ task_id: string | null }>('SELECT task_id FROM supervisor_run_tasks WHERE run_id=? AND plan_index=0', [run.id])[0];
    expect(created.find((task) => task.id === mapping?.task_id)?.assignedAgentId).toBe('codex');
  }, 30000);

  it('does not complete a run while a completed task still awaits review', async () => {
    engine['options'].supervisor.createPlan = async () => ({ tasks: [
      { title: 'Build module A', description: 'Create module A', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'A works', reviewRequired: true },
      { title: 'Build module B', description: 'Create module B', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'B works', reviewRequired: true },
    ], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Build modules A and B', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    for (const task of created) {
      task.status = 'completed';
      await store.run("UPDATE tasks SET status='completed',started_at=COALESCE(started_at,?),completed_at=? WHERE id=?", [new Date().toISOString(), new Date().toISOString(), task.id]);
    }
    await engine['evaluateCompletion'](run.id);
    expect(engine.getRun(run.id)?.state).not.toBe('COMPLETED');
    for (const task of created) {
      await store.run('UPDATE supervisor_run_tasks SET review_task_id=? WHERE run_id=? AND task_id=?', [task.id, run.id, task.id]);
      await store.run('INSERT INTO supervisor_reviews (id,run_id,task_id,reviewer_agent_id,verdict,findings,timestamp) VALUES (?,?,?,?,?,?,?)', [randomUUID(), run.id, task.id, 'codex', 'APPROVED', '[]', new Date().toISOString()]);
    }
    await store.run("UPDATE supervisor_runs SET state='INTEGRATING' WHERE id=?", [run.id]);
    await engine['evaluateCompletion'](run.id);
    expect(engine.getRun(run.id)?.state).toBe('COMPLETED');
  }, 30000);

  it('waits for active review tasks before completing a run', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const implementation = created[0]!;
    const now = new Date().toISOString();
    await store.run("UPDATE tasks SET status='completed',started_at=?,completed_at=? WHERE id=?", [now, now, implementation.id]);
    implementation.status = 'completed';
    const reviewId = randomUUID();
    await store.run('INSERT INTO tasks (id,project_id,title,description,status,assigned_agent_id,dependencies,execution_mode,coordination_group,created_at,updated_at,started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [reviewId, project.id, 'Review: Implement API', 'Review', 'in_progress', 'codex', JSON.stringify([implementation.id]), 'parallel', run.id, now, now, now]);
    await store.run('UPDATE supervisor_run_tasks SET review_task_id=? WHERE run_id=? AND task_id=?', [reviewId, run.id, implementation.id]);
    await engine['evaluateCompletion'](run.id);
    expect(engine.getRun(run.id)?.state).not.toBe('COMPLETED');
    await store.run("UPDATE tasks SET status='completed',completed_at=? WHERE id=?", [now, reviewId]);
    await store.run("UPDATE supervisor_runs SET state='INTEGRATING' WHERE id=?", [run.id]);
    await engine['evaluateCompletion'](run.id);
    expect(engine.getRun(run.id)?.state).toBe('COMPLETED');
  }, 30000);

  it('reconciles a completed review whose completion event was lost', async () => {
    await store.run("INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,executable_path,capabilities,available,updated_at) VALUES ('codex','Codex','cli','detected','connected','supported','codex','[\"task-submission\"]',1,?)", [new Date().toISOString()]);
    engine['options'].supervisor.createPlan = async () => ({ tasks: [{ title: 'Implement API', description: 'Create one endpoint', agentId: 'opencode', dependencies: [], acceptanceCriteria: 'Endpoint responds', reviewRequired: true }], source: 'gemma' as const });
    const run = await engine.createRun({ objective: 'Add one API endpoint', mode: 'autonomous', autonomousApproved: true }, project) as { id: string };
    const implementation = created[0]!;
    const now = new Date().toISOString();
    await store.run("UPDATE tasks SET status='completed',started_at=?,completed_at=? WHERE id=?", [now, now, implementation.id]);
    implementation.status = 'completed';
    const reviewId = randomUUID();
    await store.run('INSERT INTO tasks (id,project_id,title,description,status,assigned_agent_id,dependencies,execution_mode,coordination_group,created_at,updated_at,started_at,completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [reviewId, project.id, 'Review: Implement API', 'Review', 'completed', 'codex', JSON.stringify([implementation.id]), 'parallel', run.id, now, now, now, now]);
    created.push({ ...implementation, id: reviewId, title: 'Review: Implement API', status: 'completed', assignedAgentId: 'codex', dependencies: [implementation.id] } as DevelopmentTask);
    await store.run('UPDATE supervisor_run_tasks SET review_task_id=? WHERE run_id=? AND task_id=?', [reviewId, run.id, implementation.id]);
    await engine['reevaluate'](run.id);
    await engine.idle();
    expect(store.all<{ verdict: string }>('SELECT verdict FROM supervisor_reviews WHERE run_id=?', [run.id]).map((row) => row.verdict)).toEqual(['APPROVED']);
    expect(engine.getRun(run.id)?.state).toBe('COMPLETED');
  }, 30000);
});
