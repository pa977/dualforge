import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CollaborationMessage, DevelopmentTask } from '@dualforge/shared';
import {
  fallbackDecision, OllamaSupervisor, preferPrimaryAgent, SupervisorContextEngine,
  type CodingAgentId, type PlannedTask, type SupervisorAction, type SupervisorDecision,
} from '@dualforge/supervisor';
import { SqliteStore } from '../database/store.js';
import { EventBus } from '../events/event-bus.js';
import { TaskCoordinator } from './task-coordinator.js';
import { GitWorktreeManager } from './git-worktree-manager.js';
import { detectTestCommand, runTests, testRunFoundNoTests } from './test-runner.js';

export type RunState = 'CREATED' | 'ANALYZING' | 'PLANNING' | 'AWAITING_APPROVAL' | 'EXECUTING' | 'REVIEWING' | 'CORRECTING' | 'TESTING' | 'INTEGRATING' | 'PAUSED' | 'BLOCKED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export type CollaborationPolicy = 'ALL_AVAILABLE' | 'BALANCED' | 'SINGLE_AGENT';

const RUN_TRANSITIONS: Record<RunState, RunState[]> = {
  CREATED: ['ANALYZING', 'PLANNING', 'AWAITING_APPROVAL', 'EXECUTING', 'BLOCKED', 'CANCELLED'],
  ANALYZING: ['PLANNING', 'BLOCKED', 'CANCELLED'],
  PLANNING: ['AWAITING_APPROVAL', 'EXECUTING', 'BLOCKED', 'CANCELLED'],
  AWAITING_APPROVAL: ['EXECUTING', 'PAUSED', 'BLOCKED', 'CANCELLED'],
  EXECUTING: ['REVIEWING', 'CORRECTING', 'TESTING', 'INTEGRATING', 'AWAITING_APPROVAL', 'PAUSED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  REVIEWING: ['CORRECTING', 'TESTING', 'INTEGRATING', 'AWAITING_APPROVAL', 'PAUSED', 'BLOCKED', 'CANCELLED'],
  CORRECTING: ['REVIEWING', 'TESTING', 'EXECUTING', 'AWAITING_APPROVAL', 'PAUSED', 'BLOCKED', 'CANCELLED'],
  TESTING: ['CORRECTING', 'REVIEWING', 'INTEGRATING', 'AWAITING_APPROVAL', 'PAUSED', 'BLOCKED', 'CANCELLED'],
  INTEGRATING: ['REVIEWING', 'TESTING', 'COMPLETED', 'AWAITING_APPROVAL', 'PAUSED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PAUSED: ['EXECUTING', 'REVIEWING', 'CORRECTING', 'TESTING', 'INTEGRATING', 'AWAITING_APPROVAL', 'BLOCKED', 'CANCELLED'],
  BLOCKED: ['EXECUTING', 'REVIEWING', 'CORRECTING', 'TESTING', 'AWAITING_APPROVAL', 'PAUSED', 'COMPLETED', 'CANCELLED'],
  COMPLETED: [], FAILED: [], CANCELLED: [],
};
const TERMINAL_STATES = new Set<RunState>(['COMPLETED', 'FAILED', 'CANCELLED']);
const ACTIVE_STATES = new Set<RunState>(['EXECUTING', 'REVIEWING', 'CORRECTING', 'TESTING', 'INTEGRATING']);

export function isValidRunTransition(from: RunState, to: RunState): boolean {
  if (from === to && !TERMINAL_STATES.has(from)) return true;
  return RUN_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface SupervisorLimits {
  maxCorrections: number;
  maxReassignments: number;
  maxRetries: number;
  maxInvalidResponses: number;
  maxConcurrency: number;
  contextChars: number;
  runTimeoutMs: number;
  testTimeoutMs: number;
}

export interface RunRow {
  id: string; project_id: string; objective: string; mode: 'manual' | 'semi-autonomous' | 'autonomous';
  collaboration_policy: CollaborationPolicy; max_concurrency: number; selected_agent_id: string | null; eligible_agents: string; excluded_agents: string;
  state: RunState; plan: string; plan_source: string | null; error: string | null;
  report: string | null; counters: string; checkpoint: string; emergency_stop: number;
  created_at: string; updated_at: string; completed_at: string | null;
}

interface Checkpoint { pendingStep?: 'review' | 'integrate'; taskId?: string; planIndex?: number; originalTaskId?: string; reason?: string; }

export interface SupervisorEngineOptions {
  store: SqliteStore;
  bus: EventBus;
  tasks: TaskCoordinator;
  worktrees: GitWorktreeManager;
  supervisor: OllamaSupervisor;
  contextEngine: SupervisorContextEngine;
  getRegisteredAgents?: () => Array<{ id: string; capabilities: string[] }>;
  limits?: Partial<SupervisorLimits>;
}

function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

export class SupervisorEngine {
  readonly limits: SupervisorLimits;
  private emergencyStopped = false;
  private chain: Promise<void> = Promise.resolve();
  private queued = 0;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reconcileTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly options: SupervisorEngineOptions) {
    this.limits = {
      maxCorrections: envInt('DUALFORGE_MAX_CORRECTIONS', 3),
      maxReassignments: envInt('DUALFORGE_MAX_REASSIGNMENTS', 2),
      maxRetries: envInt('DUALFORGE_MAX_RETRIES', 3),
      maxInvalidResponses: envInt('DUALFORGE_MAX_INVALID_RESPONSES', 3),
      maxConcurrency: options.tasks.concurrencyLimit,
      contextChars: envInt('DUALFORGE_SUPERVISOR_CONTEXT_CHARS', 8000),
      runTimeoutMs: envInt('DUALFORGE_RUN_TIMEOUT_MS', 30 * 60 * 1000),
      testTimeoutMs: envInt('DUALFORGE_TEST_TIMEOUT_MS', 120000),
      ...options.limits,
    };
    options.bus.subscribe('TASK_COMPLETED', (event) => this.enqueue(() => this.onTaskTerminal(String(event.payload.taskId), 'completed')));
    options.bus.subscribe('TASK_FAILED', (event) => this.enqueue(() => this.onTaskTerminal(String(event.payload.taskId), 'failed', String(event.payload.error ?? ''))));
    options.bus.subscribe('TASK_BLOCKED', (event) => this.enqueue(() => this.onTaskTerminal(String(event.payload.taskId), 'blocked', String(event.payload.reason ?? ''))));
  }

  get isEmergencyStopped(): boolean { return this.emergencyStopped; }

  private enqueue(operation: () => Promise<void>): void {
    if (this.queued >= 100) return;
    this.queued += 1;
    this.chain = this.chain.then(operation).catch((error: unknown) => console.error('Supervisor event handling failed', error)).finally(() => { this.queued -= 1; });
  }

  async idle(): Promise<void> { while (this.queued > 0) await this.chain; await this.chain; }

  getRun(runId: string): RunRow | undefined {
    return this.options.store.all<RunRow>('SELECT * FROM supervisor_runs WHERE id=?', [runId])[0];
  }

  listRuns(projectId: string): Array<Record<string, unknown>> {
    return this.options.store.all<Record<string, unknown>>('SELECT * FROM supervisor_runs WHERE project_id=? ORDER BY created_at DESC LIMIT 50', [projectId]).map((row) => this.toPublicRun(row as unknown as RunRow));
  }

  getRunDetail(runId: string): Record<string, unknown> {
    const run = this.getRun(runId);
    if (!run) throw new Error('Supervisor run was not found');
    const storedReport = safeObject(run.report);
    const report = TERMINAL_STATES.has(run.state) && !storedReport.status
      ? { status: run.state === 'COMPLETED' ? 'COMPLETED' : 'PARTIAL', objective: run.objective, implemented: [], agents: [], reviews: [], corrections: this.counters(run).corrections ?? 0, tests: 'UNVERIFIED', integration: 'NOTATTEMPTED', unverified: [], limitations: [], reasons: run.error ? [run.error] : [`Run ended in ${run.state}`] }
      : storedReport;
    return {
      ...this.toPublicRun(run),
      report,
      tasks: this.options.store.all<Record<string, unknown>>('SELECT * FROM supervisor_run_tasks WHERE run_id=? ORDER BY plan_index', [runId]),
      executionTasks: this.options.store.all<Record<string, unknown>>(`SELECT id,title,status,assigned_agent_id,dependencies,started_at,completed_at,error FROM tasks WHERE coordination_group=?
        OR id IN (SELECT task_id FROM supervisor_run_tasks WHERE run_id=? AND task_id IS NOT NULL)
        OR id IN (SELECT review_task_id FROM supervisor_run_tasks WHERE run_id=? AND review_task_id IS NOT NULL) ORDER BY created_at`, [runId, runId, runId]),
      decisions: this.options.store.all<Record<string, unknown>>('SELECT action,accepted,summary,timestamp FROM supervisor_decisions WHERE run_id=? ORDER BY timestamp DESC LIMIT 60', [runId]),
      reviews: this.options.store.all<Record<string, unknown>>('SELECT * FROM supervisor_reviews WHERE run_id=? ORDER BY timestamp DESC LIMIT 40', [runId]).map((row) => ({ ...row, findings: safeArray(String(row.findings)) })),
      tests: this.options.store.all<Record<string, unknown>>('SELECT * FROM supervisor_test_results WHERE run_id=? ORDER BY timestamp DESC LIMIT 40', [runId]),
    };
  }

  private toPublicRun(run: RunRow): Record<string, unknown> {
    return {
      ...run,
      plan: safeArray(run.plan),
      collaborationPolicy: run.collaboration_policy ?? 'ALL_AVAILABLE',
      maxConcurrency: Number(run.max_concurrency) || 1,
      selectedAgentId: run.selected_agent_id ?? null,
      eligibleAgents: safeArray(run.eligible_agents),
      excludedAgents: safeArray(run.excluded_agents),
      counters: safeObject(run.counters),
      checkpoint: safeObject(run.checkpoint),
      report: safeObject(run.report),
      emergencyStopped: Number(run.emergency_stop) === 1,
    };
  }

  private async setState(runId: string, state: RunState, error: string | null = null): Promise<void> {
    const run = this.getRun(runId);
    if (!run || TERMINAL_STATES.has(run.state)) return;
    if (!isValidRunTransition(run.state, state)) return;
    const completed = TERMINAL_STATES.has(state) ? new Date().toISOString() : null;
    await this.options.store.run('UPDATE supervisor_runs SET state=?,error=?,updated_at=?,completed_at=COALESCE(?,completed_at) WHERE id=?', [state, state === 'BLOCKED' || state === 'FAILED' ? (error ?? run.error) : error, new Date().toISOString(), completed, runId]);
    if (TERMINAL_STATES.has(state) && !safeObject(this.getRun(runId)?.report).status) {
      const report = {
        status: state === 'COMPLETED' ? 'COMPLETED' : 'PARTIAL', objective: run.objective,
        implemented: [], agents: [], reviews: [], corrections: this.counters(run).corrections ?? 0,
        tests: 'UNVERIFIED', integration: 'NOTATTEMPTED', unverified: [], limitations: [],
        reasons: error ? [error.slice(0, 500)] : [`Run ended in ${state}`],
      };
      await this.options.store.run('UPDATE supervisor_runs SET report=? WHERE id=?', [JSON.stringify(report), runId]);
    }
    const timer = this.timers.get(runId);
    if (timer) clearTimeout(timer);
    const reconcileTimer = this.reconcileTimers.get(runId);
    if (reconcileTimer) clearInterval(reconcileTimer);
    this.reconcileTimers.delete(runId);
    if (ACTIVE_STATES.has(state)) {
      const watchdog = setTimeout(() => void this.enqueue(() => this.onRunTimeout(runId)), this.limits.runTimeoutMs);
      watchdog.unref?.();
      this.timers.set(runId, watchdog);
      const reconcile = setInterval(() => void this.enqueue(() => this.reevaluate(runId)), 15000);
      reconcile.unref?.();
      this.reconcileTimers.set(runId, reconcile);
    } else this.timers.delete(runId);
  }

  private async recordDecision(runId: string, decision: SupervisorDecision, accepted: boolean, summary: string): Promise<void> {
    await this.options.store.run('INSERT INTO supervisor_decisions (id,run_id,action,accepted,summary,timestamp) VALUES (?,?,?,?,?,?)', [randomUUID(), runId, decision.action, accepted ? 1 : 0, `${decision.reason} — ${summary}`.slice(0, 1000), new Date().toISOString()]);
  }

  private async recordCollaboration(run: RunRow, taskId: string, sourceAgentId: string | null, destinationAgentId: string | null, type: CollaborationMessage['type'], summary: string, artifacts: string[] = []): Promise<void> {
    const message: CollaborationMessage = { id: randomUUID(), projectId: run.project_id, taskId, sourceAgentId, destinationAgentId, timestamp: new Date().toISOString(), type, summary: summary.slice(0, 2000), artifactReferences: artifacts.slice(0, 50), correlationId: taskId };
    await this.options.store.run('INSERT INTO collaboration_messages (id,source_agent_id,destination_agent_id,project_id,task_id,timestamp,type,summary,artifact_references,correlation_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [message.id, sourceAgentId, destinationAgentId, run.project_id, taskId, message.timestamp, type, message.summary, JSON.stringify(message.artifactReferences), taskId]);
    await this.options.bus.emit('COLLABORATION_MESSAGE', message);
  }

  private counters(run: RunRow): Record<string, number> {
    const raw = safeObject(run.counters);
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw)) if (Number.isFinite(Number(value))) result[key] = Number(value);
    return result;
  }

  private async bump(runId: string, key: string): Promise<number> {
    const run = this.getRun(runId)!;
    const counters = this.counters(run);
    counters[key] = (counters[key] ?? 0) + 1;
    await this.options.store.run('UPDATE supervisor_runs SET counters=?,updated_at=? WHERE id=?', [JSON.stringify(counters), new Date().toISOString(), runId]);
    return counters[key]!;
  }

  private async checkpoint(runId: string, value: Checkpoint | null): Promise<void> {
    await this.options.store.run('UPDATE supervisor_runs SET checkpoint=?,updated_at=? WHERE id=?', [JSON.stringify(value ?? {}), new Date().toISOString(), runId]);
  }

  private async excludeUnavailableAgents(run: RunRow, agentIds: string[]): Promise<void> {
    if (!agentIds.length) return;
    const current = this.runAvailableAgents(run);
    await this.recordAgentExclusions(run, agentIds.filter((id) => !current.includes(id)).map((id) => ({ id, reason: 'Agent became unavailable before it could participate; remaining work was continued with available agents.' })));
  }

  private async recordAgentExclusions(run: RunRow, additions: Array<{ id: string | null; reason: string }>): Promise<void> {
    if (!additions.length) return;
    const excluded = safeArray(run.excluded_agents) as Array<{ id?: string | null; reason?: string }>;
    for (const item of additions) if (!excluded.some((entry) => entry.id === item.id && entry.reason === item.reason)) excluded.push(item);
    await this.options.store.run('UPDATE supervisor_runs SET excluded_agents=?,updated_at=? WHERE id=?', [JSON.stringify(excluded), new Date().toISOString(), run.id]);
  }

  private checkGuard(run: RunRow): boolean {
    if (this.emergencyStopped || Number(run.emergency_stop) === 1) return false;
    return ACTIVE_STATES.has(run.state) || run.state === 'AWAITING_APPROVAL';
  }

  async createRun(input: { objective: string; mode: string; autonomousApproved?: boolean; collaborationPolicy?: string | undefined; selectedAgentId?: string | undefined; maxConcurrency?: number | undefined }, project: { id: string; name: string; directory: string }): Promise<Record<string, unknown>> {
    if (this.emergencyStopped) throw new Error('Supervisor is emergency-stopped; clear the stop before starting a run');
    const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
    const mode = ['manual', 'semi-autonomous', 'autonomous'].includes(input.mode) ? input.mode as RunRow['mode'] : 'semi-autonomous';
    if (!objective || objective.length > 10000) throw new Error('Objective must contain 1–10000 characters');
    if (mode === 'autonomous' && input.autonomousApproved !== true) throw new Error('Autonomous execution requires explicit approval');
    const directory = await this.options.store.all<{ directory: string }>('SELECT directory FROM projects WHERE id=?', [project.id])[0]?.directory ?? project.directory;
    if (input.collaborationPolicy !== undefined && !['ALL_AVAILABLE', 'BALANCED', 'SINGLE_AGENT'].includes(input.collaborationPolicy)) throw new Error('Collaboration policy must be ALL_AVAILABLE, BALANCED, or SINGLE_AGENT');
    const policy: CollaborationPolicy = (input.collaborationPolicy as CollaborationPolicy | undefined) ?? 'ALL_AVAILABLE';
    const requestedConcurrency = input.maxConcurrency ?? Math.min(2, this.options.tasks.concurrencyLimit);
    if (!Number.isInteger(requestedConcurrency) || requestedConcurrency < 1 || requestedConcurrency > this.options.tasks.concurrencyLimit) throw new Error(`Concurrency must be between 1 and ${this.options.tasks.concurrencyLimit}`);
    const candidates = this.availableAgents();
    if (!candidates.length) throw new Error('No authenticated, supported coding agent with task-submission capability is available');
    if (policy === 'SINGLE_AGENT' && (!input.selectedAgentId || !candidates.includes(input.selectedAgentId))) throw new Error('SINGLE_AGENT policy requires an available selected agent');
    const eligibleAgents = policy === 'SINGLE_AGENT' ? [input.selectedAgentId!] : candidates;
    const excludedAgents: Array<{ id: string | null; reason: string }> = this.options.store.all<{ id: string; support_level: string; available: number; details: string | null }>("SELECT a.id,a.support_level,a.available,c.details FROM agents a LEFT JOIN agent_capabilities c ON c.agent_id=a.id AND c.capability='task-submission' ORDER BY a.id")
      .filter((agent) => !candidates.includes(agent.id)).map((agent) => ({ id: agent.id, reason: /authentication|required|login/i.test(agent.details ?? '') ? 'Authentication is not ready.' : agent.support_level !== 'supported' ? `Support level is ${agent.support_level}.` : agent.available !== 1 ? 'Agent is not currently available.' : 'Task submission capability is unavailable.' }));
    if (policy === 'SINGLE_AGENT') for (const id of candidates.filter((candidate) => candidate !== input.selectedAgentId)) excludedAgents.push({ id, reason: 'Excluded by SINGLE_AGENT policy.' });
    const names = (await readdir(directory, { withFileTypes: true })).filter((entry) => !entry.name.startsWith('.') && !/^(node_modules|dist|build|target|coverage|worktrees)$/i.test(entry.name)).slice(0, 60).map((entry) => `${entry.isDirectory() ? 'directory' : 'file'} ${entry.name}`);
    const documents: string[] = [];
    for (const name of ['README.md', 'package.json', 'pyproject.toml']) {
      const content = await readFile(path.join(directory, name), 'utf8').catch(() => '');
      if (content) documents.push(`${name}: ${content.slice(0, 1500)}`);
    }
    const worktreeIsolation = await this.options.worktrees.canIsolate(directory);
    const effectiveConcurrency = worktreeIsolation ? requestedConcurrency : 1;
    if (!worktreeIsolation && requestedConcurrency > 1) excludedAgents.push({ id: null, reason: 'Execution concurrency reduced to 1 because this project cannot be isolated with Git worktrees.' });
    const runId = randomUUID();
    const now = new Date().toISOString();
    await this.options.store.run('INSERT INTO supervisor_runs (id,project_id,objective,mode,state,collaboration_policy,max_concurrency,selected_agent_id,eligible_agents,excluded_agents,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [runId, project.id, objective, mode, 'PLANNING', policy, effectiveConcurrency, policy === 'SINGLE_AGENT' ? input.selectedAgentId : null, JSON.stringify(eligibleAgents), JSON.stringify(excludedAgents), now, now]);
    try {
      const previous = this.options.tasks.listTasks(project.id).slice(0, 8).map((task) => ({ title: task.title, status: task.status }));
      const agentRows = this.options.store.all<{ id: string; connection_status: string; support_level: string; available: number; capabilities: string; version: string | null; details: string | null }>("SELECT a.id,a.connection_status,a.support_level,a.available,a.capabilities,i.version,c.details FROM agents a LEFT JOIN agent_installations i ON i.agent_id=a.id LEFT JOIN agent_capabilities c ON c.agent_id=a.id AND c.capability='task-submission' ORDER BY a.id");
      const allTasks = this.options.tasks.listTasks(project.id);
      const registeredIds = new Set(this.registeredAgentIds());
      const agentInfo = agentRows.filter((agent) => registeredIds.has(agent.id)).map((agent) => {
        const caps = safeArray(agent.capabilities).slice(0, 5).join('|');
        const active = allTasks.filter((task) => task.assignedAgentId === agent.id && ['running', 'in_progress', 'queued', 'waiting'].includes(task.status)).length;
        const recent = allTasks.filter((task) => task.assignedAgentId === agent.id && ['completed', 'failed', 'cancelled'].includes(task.status)).slice(0, 2).map((task) => task.status).join(',') || 'none';
        const auth = /authentication|required|login/i.test(agent.details ?? '') ? 'not-ready' : agent.support_level === 'supported' && agent.available === 1 ? 'ready-or-not-required' : 'unverified';
        return `${agent.id}: avail=${agent.available === 1 ? 'yes' : 'no'} conn=${agent.connection_status} support=${agent.support_level} v=${agent.version ?? 'unknown'} auth=${auth} caps=${caps} active=${active} recent=${recent}`;
      }).map((line) => line.slice(0, 220)).slice(0, 3);
      const context = JSON.stringify({ files: names, documents, previousTasks: previous, agents: agentInfo, worktreeIsolation, collaborationPolicy: policy, eligibleAgents, maxConcurrency: effectiveConcurrency, requireIndependentReviews: policy === 'ALL_AVAILABLE' }).slice(0, this.limits.contextChars);
      const generated = await this.options.supervisor.createPlan(objective, context, eligibleAgents);
      const plan = { ...generated, tasks: this.enforcePolicy(generated.tasks, objective, eligibleAgents, policy) };
      await this.options.store.run('UPDATE supervisor_runs SET state=?,plan=?,plan_source=?,updated_at=? WHERE id=?', [mode === 'autonomous' ? 'EXECUTING' : 'AWAITING_APPROVAL', JSON.stringify(plan.tasks), plan.source, new Date().toISOString(), runId]);
      await this.recordDecision(runId, fallbackDecision('CREATE_PLAN', `Generated ${plan.tasks.length} tasks via ${plan.source} under ${policy}.`), true, `Plan source: ${plan.source}`);
      if (mode === 'autonomous') await this.dispatchPlan(runId);
      return this.getRunDetail(runId);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Planning failed';
      const ollamaDown = /Ollama is unavailable|fetch failed|ECONNREFUSED|timed out|HTTP 5\d\d/i.test(message);
      if (ollamaDown && eligibleAgents.length) {
        const fallback: PlannedTask[] = this.enforcePolicy([{ title: 'Implement the requested change', description: objective, agentId: eligibleAgents[0]!, dependencies: [], acceptanceCriteria: 'Implement the request and report changed files and verification results.', reviewRequired: true }], objective, eligibleAgents, policy);
        await this.options.store.run('UPDATE supervisor_runs SET state=?,plan=?,plan_source=?,error=?,updated_at=? WHERE id=?', ['PAUSED', JSON.stringify(fallback), 'fallback', 'Ollama is unavailable; autonomous decisions were paused safely. Resume after it recovers.', new Date().toISOString(), runId]);
        await this.recordDecision(runId, fallbackDecision('PAUSE_RUN', 'Ollama unavailable; a deterministic plan was preserved.'), true, 'Plan source: fallback');
        return this.getRunDetail(runId);
      }
      await this.setState(runId, 'BLOCKED', message.slice(0, 1000));
      throw error;
    }
  }

  private availableAgents(): string[] {
    const registered = new Set(this.registeredAgentIds());
    return preferPrimaryAgent(this.options.store.all<{ id: string; support_level: string; available: number; capabilities: string; details: string | null }>("SELECT a.id,a.support_level,a.available,a.capabilities,c.details FROM agents a LEFT JOIN agent_capabilities c ON c.agent_id=a.id AND c.capability='task-submission' WHERE a.available=1 AND a.support_level='supported' AND a.connection_status<>'error' ORDER BY a.id")
      .filter((agent) => {
        if (process.env.DUALFORGE_DISABLE_ANTIGRAVITY === '1' && agent.id === 'antigravity') return false;
        if (!registered.has(agent.id)) return false;
        const capabilities = safeArray(agent.capabilities);
        const explicitTaskCapability = this.options.store.all<{ supported: number }>("SELECT supported FROM agent_capabilities WHERE agent_id=? AND capability='task-submission'", [agent.id])[0];
        return (explicitTaskCapability ? explicitTaskCapability.supported === 1 : capabilities.includes('task-submission')) && !/authentication required|login required|not authenticated/i.test(agent.details ?? '');
      }).map((agent) => agent.id));
  }

  private registeredAgentIds(): string[] {
    if (this.options.getRegisteredAgents) return this.options.getRegisteredAgents().filter((agent) => agent.capabilities.includes('task-submission')).map((agent) => agent.id);
    return this.options.store.all<{ id: string }>("SELECT id FROM agents WHERE capabilities LIKE '%task-submission%' ORDER BY id").map((agent) => agent.id);
  }

  private runAvailableAgents(run: RunRow): string[] {
    const eligible = safeArray(run.eligible_agents) as string[];
    const allowed = eligible.length ? new Set(eligible) : null;
    const excluded = new Set((safeArray(run.excluded_agents) as Array<{ id?: string | null }>).map((item) => item.id).filter((id): id is string => Boolean(id)));
    return this.availableAgents().filter((id) => (!allowed || allowed.has(id)) && !excluded.has(id));
  }

  private leastLoadedAgent(ids: string[], exclude?: string | null): string | undefined {
    const active = new Set(['running', 'in_progress', 'queued', 'waiting']);
    const tasks = this.options.tasks.listTasks();
    return ids.filter((id) => id !== exclude).sort((a, b) => tasks.filter((task) => task.assignedAgentId === a && active.has(task.status)).length - tasks.filter((task) => task.assignedAgentId === b && active.has(task.status)).length)[0];
  }

  private enforcePolicy(tasks: PlannedTask[], objective: string, agents: string[], policy: CollaborationPolicy): PlannedTask[] {
    if (!agents.length) throw new Error('No eligible agents are available for task assignment');
    let plan = [...tasks];
    if (policy === 'ALL_AVAILABLE' && agents.length > 1 && plan.length === 1) {
      const request = objective.toLowerCase();
      const wantsApi = /api|backend|server|endpoint|rest|service|auth/.test(request);
      const wantsData = /database|sqlite|sql|schema|persist|storage/.test(request);
      const wantsFrontend = /frontend|front-end|user interface|\bui\b|responsive|web app|dashboard/.test(request);
      const wantsTests = /test|testing|automated|verification|qa/.test(request);
      const wantsDocs = /documentation|\bdocs\b|readme/.test(request);
      const streams: Array<{ title: string; scope: string }> = [];
      if (wantsApi || wantsData) streams.push({ title: wantsApi && wantsData ? 'Implement the API, data model and persistence' : wantsApi ? 'Implement the API and backend' : 'Implement persistence and data model', scope: `${wantsApi ? 'Implement server-side APIs, request validation and application behavior. ' : ''}${wantsData ? 'Implement the data model, persistence layer and database operations.' : ''}`.trim() });
      if (wantsFrontend) streams.push({ title: 'Implement the frontend', scope: 'Implement the user-facing interface, responsive states and integration with the requested backend.' });
      if (wantsTests || wantsDocs) streams.push({ title: wantsTests && wantsDocs ? 'Add automated tests and documentation' : wantsTests ? 'Add automated verification' : 'Write project documentation', scope: `${wantsTests ? 'Add and run automated tests for the requested behavior. ' : ''}${wantsDocs ? 'Document setup, usage and the implemented behavior.' : ''}`.trim() });
      const substantial = objective.length >= 180 || streams.length >= 3;
      if (substantial && streams.length >= 2) {
        plan = streams.map((stream, index) => ({
          title: stream.title, description: `${stream.scope}\nOverall request: ${objective.slice(0, 2500)}\nWork only in the assigned workspace and coordinate through committed or reported artifacts.`,
          agentId: agents[index % agents.length]!, dependencies: [], acceptanceCriteria: `Complete this workstream for the overall request and report changed files and verification. ${objective.slice(0, 300)}`,
          reviewRequired: true,
        }));
      }
    }
    if (policy === 'SINGLE_AGENT') return plan.map((task) => ({ ...task, agentId: agents[0]! }));
    const activeStates = new Set(['running', 'in_progress', 'queued', 'waiting']);
    const existingTasks = this.options.tasks.listTasks();
    const counts = new Map(agents.map((agent) => [agent, existingTasks.filter((task) => task.assignedAgentId === agent && activeStates.has(task.status)).length]));
    return plan.map((task, index) => {
      const minimum = Math.min(...counts.values());
      const initial = index === 0 && agents.includes(task.agentId) && counts.get(task.agentId) === minimum ? task.agentId : undefined;
      const selected = initial ?? agents.reduce((best, candidate) => counts.get(candidate)! < counts.get(best)! ? candidate : best, agents[0]!);
      counts.set(selected, counts.get(selected)! + 1);
      return { ...task, agentId: selected, reviewRequired: policy === 'ALL_AVAILABLE' && agents.length > 1 ? true : task.reviewRequired };
    });
  }

  private projectDirectory(projectId: string): string {
    const row = this.options.store.all<{ directory: string }>('SELECT directory FROM projects WHERE id=?', [projectId])[0];
    if (!row) throw new Error('Project was removed');
    return row.directory;
  }

  async dispatchPlan(runId: string): Promise<void> {
    const run = this.getRun(runId)!;
    if (!this.checkGuard(run)) throw new Error('Run is not accepting dispatches');
    const plan = safeArray(run.plan) as PlannedTask[];
    const taskIds: string[] = [];
    try {
      for (const [index, entry] of plan.entries()) {
        const prior = this.options.store.all<{ task_id: string | null }>('SELECT task_id FROM supervisor_run_tasks WHERE run_id=? AND plan_index=?', [runId, index])[0];
        const task = prior?.task_id ? this.options.tasks.getTask(prior.task_id) : await this.options.tasks.createAssignedTask({
          projectId: run.project_id, agentId: entry.agentId, title: entry.title,
          description: `${entry.description}\n\nAcceptance criteria: ${entry.acceptanceCriteria}`,
          dependencies: entry.dependencies.map((dependency) => taskIds[dependency]!).filter(Boolean),
          executionMode: run.max_concurrency > 1 ? 'parallel' : 'sequential', idempotencyKey: `supervisor:${runId}:${index}`,
          coordinationGroup: runId, groupConcurrency: run.max_concurrency,
        });
        if (!task) throw new Error(`Task ${index} could not be created`);
        taskIds.push(task.id);
        await this.options.store.run('INSERT INTO supervisor_run_tasks (run_id,plan_index,task_id) VALUES (?,?,?) ON CONFLICT(run_id,plan_index) DO UPDATE SET task_id=excluded.task_id', [runId, index, task.id]);
        await this.recordDecision(runId, fallbackDecision('ASSIGN_TASK', `Assigned ${entry.title} to ${entry.agentId}.`, task.id, entry.agentId), true, `Task index ${index}`);
      }
      await this.setState(runId, 'EXECUTING');
    } catch (error) {
      await this.setState(runId, 'BLOCKED', error instanceof Error ? error.message.slice(0, 1000) : 'Task assignment failed');
      throw error;
    }
  }

  async approveRun(runId: string): Promise<Record<string, unknown>> {
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found');
    if (!this.checkGuard(run)) throw new Error('Run cannot be approved in its current state');
    if (run.state !== 'AWAITING_APPROVAL') throw new Error('Run is not awaiting approval');
    const point = safeObject(run.checkpoint) as unknown as Checkpoint;
    await this.checkpoint(runId, null);
    await this.setState(runId, 'EXECUTING');
    if (point.pendingStep === 'review' && point.taskId !== undefined && point.planIndex !== undefined) {
      await this.createReviewTask(runId, point.planIndex, point.taskId);
    } else if (point.pendingStep === 'integrate' && point.originalTaskId && point.planIndex !== undefined) {
      await this.performIntegration(runId, point.planIndex, point.originalTaskId);
    } else await this.dispatchPlan(runId);
    return this.getRunDetail(runId);
  }

  private needsApproval(run: RunRow, step: 'review' | 'integrate'): boolean {
    if (run.mode === 'manual') return true;
    if (run.mode === 'semi-autonomous') return step === 'integrate';
    return false;
  }

  async pauseRun(runId: string, reason = 'Paused by user'): Promise<Record<string, unknown>> {
    const run = this.getRun(runId);
    if (!run || TERMINAL_STATES.has(run.state)) throw new Error('Run cannot be paused');
    await this.checkpoint(runId, { reason });
    await this.setState(runId, 'PAUSED', reason);
    await this.recordDecision(runId, fallbackDecision('PAUSE_RUN', reason), true, runId);
    return this.getRunDetail(runId);
  }

  async resumeRun(runId: string): Promise<Record<string, unknown>> {
    const run = this.getRun(runId);
    if (!run || run.state !== 'PAUSED') throw new Error('Only paused runs can be resumed');
    if (this.emergencyStopped) throw new Error('Supervisor is emergency-stopped');
    const point = safeObject(run.checkpoint) as unknown as Checkpoint;
    const mapping = this.options.store.all<{ plan_index: number; task_id: string | null }>('SELECT plan_index,task_id FROM supervisor_run_tasks WHERE run_id=? ORDER BY plan_index', [runId]);
    await this.checkpoint(runId, null);
    await this.setState(runId, 'EXECUTING');
    if (point.pendingStep === 'review' && point.taskId && point.planIndex !== undefined) await this.createReviewTask(runId, point.planIndex, point.taskId);
    else if (point.pendingStep === 'integrate' && point.originalTaskId && point.planIndex !== undefined) await this.performIntegration(runId, point.planIndex, point.originalTaskId);
    else if (mapping.length) await this.reevaluate(runId);
    else await this.dispatchPlan(runId);
    return this.getRunDetail(runId);
  }

  async cancelRun(runId: string): Promise<Record<string, unknown>> {
    const run = this.getRun(runId);
    if (!run || TERMINAL_STATES.has(run.state)) throw new Error('Run cannot be cancelled');
    await this.cancelOwnedTasks(runId);
    await this.setState(runId, 'CANCELLED', 'Run cancelled by user');
    return this.getRunDetail(runId);
  }

  async emergencyStop(): Promise<{ stopped: boolean; runs: number }> {
    this.emergencyStopped = true;
    let runs = 0;
    for (const run of this.options.store.all<RunRow>("SELECT * FROM supervisor_runs WHERE state NOT IN ('COMPLETED','FAILED','CANCELLED')")) {
      await this.cancelOwnedTasks(run.id);
      await this.options.store.run('UPDATE supervisor_runs SET emergency_stop=1,state=?,error=?,updated_at=? WHERE id=?', ['BLOCKED', 'Emergency stop engaged', new Date().toISOString(), run.id]);
      await this.recordDecision(run.id, fallbackDecision('PAUSE_RUN', 'Emergency stop engaged; new dispatches are disabled.'), true, run.id);
      runs += 1;
    }
    return { stopped: true, runs };
  }

  clearEmergencyStop(): { stopped: boolean } {
    this.emergencyStopped = false;
    return { stopped: false };
  }

  private async cancelOwnedTasks(runId: string): Promise<void> {
    const rows = this.options.store.all<{ task_id: string | null; review_task_id: string | null }>('SELECT task_id,review_task_id FROM supervisor_run_tasks WHERE run_id=?', [runId]);
    const controller = this.controllers.get(runId);
    controller?.abort();
    for (const row of rows) for (const taskId of [row.task_id, row.review_task_id]) {
      if (!taskId) continue;
      const task = this.options.tasks.getTask(taskId);
      if (task && !['completed', 'failed', 'cancelled'].includes(task.status)) await this.options.tasks.cancelTask(taskId).catch(() => undefined);
    }
  }

  private async onRunTimeout(runId: string): Promise<void> {
    const run = this.getRun(runId);
    if (!run || !ACTIVE_STATES.has(run.state)) return;
    await this.setState(runId, 'BLOCKED', `Run exceeded the configured ${Math.round(this.limits.runTimeoutMs / 60000)} minute timeout`);
  }

  private async onTaskTerminal(taskId: string, outcome: 'completed' | 'failed' | 'blocked', detail = ''): Promise<void> {
    const task = this.options.tasks.getTask(taskId);
    if (!task) return;
    let lookupId = taskId;
    let role: 'implementation' | 'review' | 'correction' = 'implementation';
    if (task.title.startsWith('Review:')) {
      lookupId = task.dependencies?.[0] ?? taskId;
      role = 'review';
    } else if (task.title.startsWith('Correction:')) {
      lookupId = task.dependencies?.[0] ?? taskId;
      role = 'correction';
    }
    const mapping = this.options.store.all<{ run_id: string; plan_index: number; task_id: string | null; review_task_id: string | null }>('SELECT * FROM supervisor_run_tasks WHERE task_id=? OR review_task_id=?', [lookupId, lookupId])[0];
    if (!mapping) return;
    const run = this.getRun(mapping.run_id);
    if (!run || !this.checkGuard(run)) return;
    if (outcome !== 'completed') { await this.onFailure(run, mapping, task, role, outcome, detail); return; }
    if (role === 'review') { await this.onReviewComplete(run, mapping, task); return; }
    if (role === 'correction') { await this.onCorrectionComplete(run, mapping, task); return; }
    await this.onImplementationComplete(run, mapping);
  }

  private async onImplementationComplete(run: RunRow, mapping: { run_id: string; plan_index: number; task_id: string | null }): Promise<void> {
    if (!mapping.task_id) return;
    await this.setState(run.id, 'REVIEWING');
    const plan = safeArray(run.plan) as PlannedTask[];
    const entry = plan[mapping.plan_index];
    const reviewRequired = entry?.reviewRequired !== false;
    const runAgents = safeArray(run.eligible_agents) as string[];
    const alternatives = runAgents.filter((id) => id !== this.options.tasks.getTask(mapping.task_id!)?.assignedAgentId);
    if (!reviewRequired) {
      await this.recordDecision(run.id, fallbackDecision('REQUEST_TEST', 'Review was not required by the plan.', mapping.task_id), true, 'Skipped review');
      await this.verifyAndIntegrate(run.id, mapping.plan_index, mapping.task_id);
      return;
    }
    if (!alternatives.length) {
      await this.recordDecision(run.id, fallbackDecision('WAIT', 'No second supported agent is available for cross-agent review.', mapping.task_id), true, 'Review unverified');
      await this.options.store.run('INSERT INTO supervisor_reviews (id,run_id,task_id,reviewer_agent_id,verdict,findings,timestamp) VALUES (?,?,?,?,?,?,?)', [randomUUID(), run.id, mapping.task_id, 'unavailable', 'UNVERIFIED', JSON.stringify(['No alternative supported coding agent was available; review was not performed.']), new Date().toISOString()]);
      if (run.collaboration_policy === 'ALL_AVAILABLE') await this.excludeUnavailableAgents(run, alternatives);
      await this.verifyAndIntegrate(run.id, mapping.plan_index, mapping.task_id);
      return;
    }
    if (this.needsApproval(run, 'review')) {
      await this.checkpoint(run.id, { pendingStep: 'review', taskId: mapping.task_id, planIndex: mapping.plan_index });
      await this.setState(run.id, 'AWAITING_APPROVAL');
      await this.recordDecision(run.id, fallbackDecision('REQUEST_USER_APPROVAL', 'Plan approval includes a cross-agent review step.', mapping.task_id), true, 'Review approval');
      return;
    }
    await this.createReviewTask(run.id, mapping.plan_index, mapping.task_id);
  }

  private async createReviewTask(runId: string, planIndex: number, taskId: string, requestedReviewer?: string): Promise<void> {
    const original = this.options.tasks.getTask(taskId);
    const run = this.getRun(runId)!;
    if (!original) return;
    const eligible = (safeArray(run.eligible_agents) as string[]).filter((id) => id !== original.assignedAgentId);
    const reviewed = this.options.store.all<{ reviewer_agent_id: string }>('SELECT reviewer_agent_id FROM supervisor_reviews WHERE run_id=? AND task_id=?', [runId, taskId]).map((row) => row.reviewer_agent_id);
    const current = this.runAvailableAgents(run);
    const reviewer = requestedReviewer ?? eligible.find((id) => current.includes(id) && !reviewed.includes(id));
    if (!reviewer || !current.includes(reviewer)) { await this.excludeUnavailableAgents(run, eligible.filter((id) => !current.includes(id))); await this.verifyAndIntegrate(runId, planIndex, taskId); return; }
    const worktree = this.options.store.all<{ directory: string }>('SELECT directory FROM worktree_metadata WHERE task_id=?', [taskId])[0];
    const artifact = await this.buildReviewArtifact(run, original, worktree?.directory);
    if (!artifact.files.length || !artifact.diff.trim()) {
      await this.options.store.run('INSERT INTO supervisor_reviews (id,run_id,task_id,reviewer_agent_id,verdict,findings,timestamp) VALUES (?,?,?,?,?,?,?)', [randomUUID(), runId, taskId, 'unavailable', 'UNVERIFIED', JSON.stringify(['No actual changed-file or diff artifact was available; no review task was fabricated.']), new Date().toISOString()]);
      await this.recordAgentExclusions(run, eligible.filter((id) => !current.includes(id) && !reviewed.includes(id)).map((id) => ({ id, reason: 'Review was not dispatched because the agent was unavailable.' })));
      await this.recordDecision(runId, fallbackDecision('WAIT', 'Cross-agent review is unverified because no code artifact is available.', taskId), false, 'No review task was dispatched');
      await this.verifyAndIntegrate(runId, planIndex, taskId);
      return;
    }
    const review = await this.options.tasks.createAssignedTask({
      projectId: run.project_id, agentId: reviewer, title: `Review: ${original.title}`,
      description: `Review the completed work from ${original.assignedAgentId}. Report concrete defects and suggested corrections. Do not modify files.\n\nAcceptance criteria: ${original.description.slice(0, 2000)}\n\nChanged files:\n${artifact.files.join('\n') || '(none recorded)'}\n\nDiff artifact:\n${artifact.diff || '(No tracked diff available)'}`,
      dependencies: [taskId], executionMode: run.max_concurrency > 1 ? 'parallel' : 'sequential', idempotencyKey: `supervisor:review:${runId}:${planIndex}:${this.counters(run).corrections ?? 0}:${reviewer}`,
      coordinationGroup: runId, groupConcurrency: run.max_concurrency,
    });
    await this.options.store.run('UPDATE supervisor_run_tasks SET review_task_id=? WHERE run_id=? AND plan_index=?', [review.id, runId, planIndex]);
    await this.setState(runId, 'REVIEWING');
    await this.recordCollaboration(run, taskId, original.assignedAgentId ?? null, reviewer, 'REVIEW_REQUESTED', `Review ${review.id} will inspect the actual code artifact for ${original.title}.`, artifact.files);
    await this.recordDecision(runId, fallbackDecision('REQUEST_REVIEW', `Cross-agent review requested from ${reviewer}.`, taskId, reviewer as CodingAgentId), true, `Review task ${review.id} is ${review.status}`);
  }

  private async buildReviewArtifact(run: RunRow, task: DevelopmentTask, directoryOverride?: string): Promise<{ files: string[]; diff: string }> {
    const directory = directoryOverride ?? task.workspaceRef ?? this.projectDirectory(run.project_id);
    let artifact = await this.options.worktrees.reviewArtifact(directory).catch(() => ({ files: [] as string[], diff: '' }));
    if (artifact.files.length && artifact.diff.trim()) return artifact;
    const root = path.resolve(directory);
    const startedAt = task.startedAt ?? task.createdAt;
    const endedAt = task.completedAt ?? new Date().toISOString();
    const changed = this.options.store.all<{ path: string }>('SELECT DISTINCT path FROM change_records WHERE project_id=? AND (task_id=? OR (task_id IS NULL AND detected_at>=? AND detected_at<=?)) ORDER BY path LIMIT 40', [run.project_id, task.id, startedAt, endedAt]);
    const files = [...new Set([...artifact.files, ...changed.map((row) => row.path)])];
    const content: string[] = [];
    for (const relativePath of files) {
      const absolutePath = path.resolve(root, relativePath);
      const relative = path.relative(root, absolutePath);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      try {
        const text = await readFile(absolutePath, 'utf8');
        content.push(text.includes('\0') ? `--- changed file: ${relativePath}\n(binary content omitted)` : `--- changed file: ${relativePath}\n${text.slice(0, 5000)}`);
      } catch { /* unreadable changes remain listed as artifact references */ }
    }
    artifact = { files, diff: [artifact.diff, ...content].filter(Boolean).join('\n').slice(0, 30000) };
    return artifact;
  }

  private async onReviewComplete(run: RunRow, mapping: { run_id: string; plan_index: number; task_id: string | null }, reviewTask: DevelopmentTask): Promise<void> {
    if (!mapping.task_id) return;
    const outputRow = this.options.store.all<{ payload: string }>("SELECT payload FROM events WHERE type='AGENT_OUTPUT' ORDER BY timestamp DESC LIMIT 500")
      .map((row) => safeObject(row.payload))
      .find((payload) => payload.taskId === reviewTask.id)?.output;
    const text = typeof outputRow === 'string' ? outputRow : '';
    const verdict = /BLOCKED/i.test(text) ? 'BLOCKED' : /CHANGES_REQUIRED|CHANGES REQUIRED|REQUEST_CHANGES/i.test(text) ? 'CHANGES_REQUIRED' : 'APPROVED';
    const findings = text.split(/\r?\n/).map((line) => line.trim().replace(/^[-*\d.\s]+/, '')).filter((line) => line.length > 8).slice(0, 6);
    await this.options.store.run('INSERT INTO supervisor_reviews (id,run_id,task_id,reviewer_agent_id,verdict,findings,timestamp) VALUES (?,?,?,?,?,?,?)', [randomUUID(), run.id, mapping.task_id, reviewTask.assignedAgentId ?? 'unknown', verdict, JSON.stringify(findings), new Date().toISOString()]);
    await this.recordCollaboration(run, mapping.task_id, reviewTask.assignedAgentId ?? null, this.options.tasks.getTask(mapping.task_id)?.assignedAgentId ?? null, 'REVIEW_COMPLETED', `Review verdict ${verdict}: ${findings.join(' | ') || 'No findings reported.'}`, [`task:${reviewTask.id}`]);
    const implementation = this.options.tasks.getTask(mapping.task_id);
    const reviewRun = this.getRun(run.id)!;
    const reviewEligible = (safeArray(reviewRun.eligible_agents) as string[]).filter((id) => id !== implementation?.assignedAgentId);
    const completedReviewers = this.options.store.all<{ reviewer_agent_id: string }>('SELECT reviewer_agent_id FROM supervisor_reviews WHERE run_id=? AND task_id=?', [run.id, mapping.task_id]).map((row) => row.reviewer_agent_id);
    if (reviewRun.collaboration_policy === 'ALL_AVAILABLE') {
      const plannedAgents = new Set((safeArray(reviewRun.plan) as PlannedTask[]).map((task) => task.agentId));
      const nextReviewer = reviewEligible.find((id) => !plannedAgents.has(id) && !completedReviewers.includes(id) && this.runAvailableAgents(reviewRun).includes(id));
      if (nextReviewer) { await this.createReviewTask(run.id, mapping.plan_index, mapping.task_id, nextReviewer); return; }
      await this.excludeUnavailableAgents(reviewRun, reviewEligible.filter((id) => !plannedAgents.has(id) && !completedReviewers.includes(id)));
    }
    const allReviews = this.options.store.all<{ verdict: string; findings: string }>('SELECT verdict,findings FROM supervisor_reviews WHERE run_id=? AND task_id=?', [run.id, mapping.task_id]);
    const aggregateFindings = allReviews.flatMap((row) => safeArray(row.findings)).slice(0, 12);
    const aggregateVerdict = allReviews.some((row) => row.verdict === 'BLOCKED') ? 'BLOCKED' : allReviews.some((row) => row.verdict === 'CHANGES_REQUIRED') ? 'CHANGES_REQUIRED' : 'APPROVED';
    const counters = this.counters(run);
    const canCorrect = (counters.corrections ?? 0) < this.limits.maxCorrections;
    const allowed: SupervisorAction[] = ['REQUEST_TEST', 'REQUEST_INTEGRATION', 'PAUSE_RUN'];
    if (canCorrect) allowed.push('REQUEST_CORRECTION');
    const fallback = fallbackDecision(
      aggregateVerdict !== 'APPROVED' && canCorrect ? 'REQUEST_CORRECTION' : 'REQUEST_TEST',
      `Review verdict ${aggregateVerdict} across ${allReviews.length} reviewer(s) with ${aggregateFindings.length} finding(s).`, mapping.task_id,
    );
    const result = await this.options.supervisor.decide(this.decisionContext(run, mapping.task_id, { verdict: aggregateVerdict, findings: aggregateFindings, source: 'review' }), allowed, fallback);
    await this.recordDecision(run.id, result.decision, true, `${result.source} decision`);
    if (result.decision.action === 'REQUEST_CORRECTION' && canCorrect) {
      const count = await this.bump(run.id, 'corrections');
      await this.createCorrection(run.id, mapping.plan_index, mapping.task_id, `Review found issues (${aggregateVerdict}). ${aggregateFindings.join(' | ')}`.slice(0, 4000), count);
      return;
    }
    if (result.decision.action === 'PAUSE_RUN') { await this.pauseRun(run.id, 'Review requested a run pause'); return; }
    await this.verifyAndIntegrate(run.id, mapping.plan_index, mapping.task_id);
  }

  private async onCorrectionComplete(run: RunRow, mapping: { run_id: string; plan_index: number; task_id: string | null }, task: DevelopmentTask): Promise<void> {
    if (!mapping.task_id) return;
    const originalTaskId = task.dependencies?.[0] ?? mapping.task_id;
    await this.options.store.run('DELETE FROM supervisor_reviews WHERE run_id=? AND task_id=?', [run.id, originalTaskId]);
    const alternatives = this.runAvailableAgents(run).filter((id) => id !== task.assignedAgentId);
    if (!alternatives.length) { await this.verifyAndIntegrate(run.id, mapping.plan_index, originalTaskId); return; }
    const original = this.options.tasks.getTask(originalTaskId);
    if (!original) { await this.verifyAndIntegrate(run.id, mapping.plan_index, originalTaskId); return; }
    await this.createReviewTask(run.id, mapping.plan_index, originalTaskId);
  }

  private async createCorrection(runId: string, planIndex: number, taskId: string, instructions: string, count: number): Promise<void> {
    const original = this.options.tasks.getTask(taskId);
    const run = this.getRun(runId)!;
    if (!original) return;
    let agentId = original.assignedAgentId ?? (safeArray(run.eligible_agents) as string[])[0] ?? '';
    const available = this.runAvailableAgents(run);
    if (!available.includes(agentId) && available.length) agentId = this.leastLoadedAgent(available) ?? available[0]!;
    if (!available.includes(agentId)) { await this.setState(runId, 'BLOCKED', 'No eligible agent is available to apply the requested correction.'); return; }
    const correction = await this.options.tasks.createAssignedTask({
      projectId: run.project_id, agentId, title: `Correction: ${original.title}`,
      description: instructions.slice(0, 20000), dependencies: [taskId], executionMode: run.max_concurrency > 1 ? 'parallel' : 'sequential', coordinationGroup: runId, groupConcurrency: run.max_concurrency,
      idempotencyKey: `supervisor:correction:${runId}:${planIndex}:${count}`,
    });
    const reviewerId = this.options.store.all<{ reviewer_agent_id: string }>('SELECT reviewer_agent_id FROM supervisor_reviews WHERE run_id=? AND task_id=? ORDER BY timestamp DESC LIMIT 1', [runId, taskId])[0]?.reviewer_agent_id ?? null;
    await this.recordCollaboration(run, taskId, reviewerId, agentId, 'CORRECTION_REQUESTED', instructions.slice(0, 1800), [`task:${correction.id}`]);
    await this.setState(runId, 'CORRECTING');
    await this.recordDecision(runId, fallbackDecision('REQUEST_CORRECTION', `Correction attempt ${count} of ${this.limits.maxCorrections}.`, taskId, agentId as CodingAgentId), true, `Correction task ${correction.id} is ${correction.status}`);
  }

  private async onFailure(run: RunRow, mapping: { plan_index: number; task_id: string | null; review_task_id: string | null }, task: DevelopmentTask, role: string, outcome: 'failed' | 'blocked', detail = ''): Promise<void> {
    const taskId = role === 'review' ? task.dependencies?.[0] ?? mapping.task_id : role === 'correction' ? task.dependencies?.[0] ?? mapping.task_id : mapping.task_id;
    if (!taskId) return;
    const errorText = detail || task.error || outcome;
    if (role === 'review') {
      const reviewerId = task.assignedAgentId ?? 'unknown';
      await this.options.store.run('INSERT INTO supervisor_reviews (id,run_id,task_id,reviewer_agent_id,verdict,findings,timestamp) VALUES (?,?,?,?,?,?,?)', [randomUUID(), run.id, taskId, reviewerId, 'UNVERIFIED', JSON.stringify([`Review task ${outcome}: ${errorText.slice(0, 400)}`]), new Date().toISOString()]);
      await this.recordAgentExclusions(run, [{ id: reviewerId, reason: `Cross-agent review failed: ${errorText.slice(0, 300)}` }]);
      await this.recordCollaboration(run, taskId, reviewerId, this.options.tasks.getTask(taskId)?.assignedAgentId ?? null, 'AGENT_UNAVAILABLE', `Reviewer task ${outcome}: ${errorText}`, [`task:${task.id}`]);
      const implementation = this.options.tasks.getTask(taskId);
      const completedReviewers = this.options.store.all<{ reviewer_agent_id: string }>('SELECT reviewer_agent_id FROM supervisor_reviews WHERE run_id=? AND task_id=?', [run.id, taskId]).map((row) => row.reviewer_agent_id);
      const nextReviewer = (safeArray(run.eligible_agents) as string[]).find((id) => id !== implementation?.assignedAgentId && !completedReviewers.includes(id) && this.runAvailableAgents(run).includes(id));
      if (nextReviewer) await this.createReviewTask(run.id, mapping.plan_index, taskId, nextReviewer);
      else await this.verifyAndIntegrate(run.id, mapping.plan_index, taskId);
      return;
    }
    const text = `${errorText} ${outcome}`;
    const kind = /auth|login|token|unauthoriz/i.test(text) ? 'auth'
      : /rate.?limit|429/i.test(text) ? 'rate-limit'
        : /timeout|exceed/i.test(text) ? 'timeout'
          : /conflict/i.test(text) ? 'conflict'
            : /ollama|ECONNREFUSED|provider/i.test(text) ? 'provider' : 'execution';
    const counters = this.counters(run);
    const allowed: SupervisorAction[] = ['PAUSE_RUN', 'FAIL_RUN'];
    if (task.assignedAgentId && run.collaboration_policy !== 'SINGLE_AGENT' && ['auth', 'execution'].includes(kind)) {
      await this.recordAgentExclusions(run, [{ id: task.assignedAgentId, reason: `Agent failed task ${task.id}: ${errorText.slice(0, 300)}` }]);
    }
    const alternatives = this.runAvailableAgents(run).filter((id) => id !== task.assignedAgentId);
    if ((counters.retries ?? 0) < this.limits.maxRetries && ['timeout', 'rate-limit', 'provider'].includes(kind) || (kind === 'execution' && !alternatives.length && (counters.retries ?? 0) < this.limits.maxRetries)) allowed.push('RETRY_TASK');
    if ((counters.reassignments ?? 0) < this.limits.maxReassignments && alternatives.length) allowed.push('REASSIGN_TASK');
    const fallback = fallbackDecision(
      allowed.includes('REASSIGN_TASK') && ['auth', 'execution'].includes(kind) ? 'REASSIGN_TASK'
        : allowed.includes('RETRY_TASK') && ['timeout', 'rate-limit', 'provider', 'execution'].includes(kind) ? 'RETRY_TASK'
          : kind === 'conflict' || kind === 'auth' ? 'PAUSE_RUN' : 'FAIL_RUN',
      `Task failure classified as ${kind}.`, taskId,
    );
    const result = await this.options.supervisor.decide(this.decisionContext(run, taskId, { errorKind: kind, error: errorText.slice(0, 500) }), allowed, fallback);
    await this.recordDecision(run.id, result.decision, true, `${result.source} recovery`);
    const action = allowed.includes(result.decision.action) ? result.decision.action : fallback.action;
    const original = this.options.tasks.getTask(taskId);
    if (!original) return;
    if (action === 'RETRY_TASK') {
      const count = await this.bump(run.id, 'retries');
      const available = this.runAvailableAgents(run);
      const agentId = original.assignedAgentId && available.includes(original.assignedAgentId) ? original.assignedAgentId : available.find((id) => id !== original.assignedAgentId);
      if (!agentId) { await this.setState(run.id, 'BLOCKED', 'No eligible agent is available to retry this task.'); return; }
      const retry = await this.options.tasks.createAssignedTask({
        projectId: run.project_id, agentId, title: original.title,
        description: original.description, dependencies: original.dependencies ?? [], executionMode: run.max_concurrency > 1 ? 'parallel' : 'sequential', coordinationGroup: run.id, groupConcurrency: run.max_concurrency,
        idempotencyKey: `supervisor:retry:${run.id}:${mapping.plan_index}:${count}`,
      });
      await this.options.store.run('UPDATE supervisor_run_tasks SET task_id=? WHERE run_id=? AND plan_index=?', [retry.id, run.id, mapping.plan_index]);
      await this.setState(run.id, 'EXECUTING');
    } else if (action === 'REASSIGN_TASK') {
      const reviewer = this.leastLoadedAgent(this.runAvailableAgents(run), original.assignedAgentId);
      if (reviewer) {
        await this.bump(run.id, 'reassignments');
        const reassigned = await this.options.tasks.createAssignedTask({
          projectId: run.project_id, agentId: reviewer, title: original.title, description: original.description,
          dependencies: original.dependencies ?? [], executionMode: run.max_concurrency > 1 ? 'parallel' : 'sequential', coordinationGroup: run.id, groupConcurrency: run.max_concurrency,
          idempotencyKey: `supervisor:reassign:${run.id}:${mapping.plan_index}:${counters.reassignments ?? 0}`,
        });
        await this.options.store.run('UPDATE supervisor_run_tasks SET task_id=? WHERE run_id=? AND plan_index=?', [reassigned.id, run.id, mapping.plan_index]);
        await this.setState(run.id, 'EXECUTING');
      } else await this.setState(run.id, 'PAUSED', 'Reassignment was requested but no alternative agent is available');
    } else if (action === 'PAUSE_RUN') {
      await this.pauseRun(run.id, `Paused after ${kind} failure: ${errorText.slice(0, 300)}`);
    } else {
      await this.setState(run.id, 'FAILED', `Task failed (${kind}): ${errorText.slice(0, 500)}`);
    }
  }

  private decisionContext(run: RunRow, taskId: string, extra: Record<string, unknown>): Record<string, unknown> {
    const tasks = this.options.store.all<{ plan_index: number; task_id: string | null; review_task_id: string | null }>('SELECT plan_index,task_id,review_task_id FROM supervisor_run_tasks WHERE run_id=?', [run.id]);
    const active = tasks.flatMap((row) => [row.task_id, row.review_task_id]).filter((id): id is string => Boolean(id)).map((id) => {
      const task = this.options.tasks.getTask(id);
      return task ? { id: task.id, title: task.title.slice(0, 120), status: task.status, agentId: task.assignedAgentId, error: task.error ? task.error.slice(0, 200) : undefined } : null;
    }).filter(Boolean);
    return {
      objective: run.objective.slice(0, 1000), mode: run.mode, state: run.state, taskId,
      counters: this.counters(run), activeTasks: active.slice(0, 8),
      availableAgents: this.runAvailableAgents(run),
      agentWorkload: this.options.store.all<{ assigned_agent_id: string; status: string; count: number }>("SELECT assigned_agent_id,status,COUNT(*) AS count FROM tasks WHERE assigned_agent_id IS NOT NULL GROUP BY assigned_agent_id,status LIMIT 20"),
      blockers: this.options.store.all<{ summary: string }>('SELECT summary FROM conflict_records WHERE project_id=? AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 4', [run.project_id]),
      ...extra,
    };
  }

  private async verifyAndIntegrate(runId: string, planIndex: number, taskId: string): Promise<void> {
    const run = this.getRun(runId)!;
    await this.setState(runId, 'TESTING');
    const controller = new AbortController();
    this.controllers.set(runId, controller);
    const worktree = this.options.store.all<{ directory: string }>('SELECT directory FROM worktree_metadata WHERE task_id=?', [taskId])[0];
    const testDirectory = worktree?.directory ?? this.projectDirectory(run.project_id);
    let result;
    try {
      result = await runTests({ projectDirectory: testDirectory, command: detectTestCommand(testDirectory), timeoutMs: this.limits.testTimeoutMs, signal: controller.signal });
    } finally { this.controllers.delete(runId); }
    await this.options.store.run('INSERT INTO supervisor_test_results (id,run_id,task_id,project_id,command,passed,skipped,exit_code,output,duration_ms,timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [randomUUID(), runId, taskId, run.project_id, result.command, result.passed ? 1 : 0, result.skipped ? 1 : 0, result.exitCode, result.output.slice(0, 20000), result.durationMs, new Date().toISOString()]);
      await this.recordDecision(runId, fallbackDecision('REQUEST_TEST', `Tests ${result.skipped ? 'skipped' : result.noTests ? 'did not run' : result.passed ? 'passed' : 'failed'}: ${result.command}.`, taskId), true, `Exit ${result.exitCode ?? 'n/a'}`);
    if (!result.skipped && !result.noTests && !result.passed) {
      const counters = this.counters(run);
      if ((counters.corrections ?? 0) < this.limits.maxCorrections) {
        const count = await this.bump(runId, 'corrections');
        await this.createCorrection(runId, planIndex, taskId, `Automated tests failed (${result.command}). Fix the failure and re-run verification.\n${result.output.slice(-3000)}`, count);
        return;
      }
      await this.setState(runId, 'BLOCKED', `Automated tests failed after ${this.limits.maxCorrections} correction attempts`);
      return;
    }
    if (this.needsApproval(run, 'integrate')) {
      await this.checkpoint(runId, { pendingStep: 'integrate', originalTaskId: taskId, planIndex });
      await this.setState(runId, 'AWAITING_APPROVAL');
      await this.recordDecision(runId, fallbackDecision('REQUEST_USER_APPROVAL', 'Integration requires explicit user approval in this autonomy mode.', taskId), true, 'Integration approval');
      return;
    }
    await this.performIntegration(runId, planIndex, taskId);
  }

  private async performIntegration(runId: string, planIndex: number, taskId: string): Promise<void> {
    const run = this.getRun(runId)!;
    if (!this.checkGuard(run)) return;
    await this.setState(runId, 'INTEGRATING');
    const metadata = this.options.store.all<{ directory: string; status: string }>('SELECT directory,status FROM worktree_metadata WHERE task_id=?', [taskId])[0];
    const priorIntegration = this.options.store.all<{ task_id: string }>("SELECT w.task_id FROM supervisor_run_tasks m JOIN worktree_metadata w ON w.task_id=m.task_id WHERE m.run_id=? AND w.status='integrated' LIMIT 1", [runId]).length > 0;
    let integration: string;
    if (metadata && metadata.status !== 'integrated') {
      try {
        await this.options.worktrees.integrate(metadata.directory, this.projectDirectory(run.project_id), priorIntegration);
        await this.options.store.run("UPDATE worktree_metadata SET status='integrated',last_inspected_at=? WHERE task_id=?", [new Date().toISOString(), taskId]);
        integration = 'Integrated isolated worktree changes into the canonical workspace.';
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Worktree integration failed';
        await this.options.tasks.recordConflict(run.project_id, null, message, 'concurrent-change');
        await this.setState(runId, 'BLOCKED', message);
        return;
      }
    } else integration = metadata ? 'Changes were already integrated.' : 'No isolated worktree was created; changes remain in the approved project workspace.';
    const report = safeObject(run.report);
    report.integration = integration;
    await this.options.store.run('UPDATE supervisor_runs SET report=?,updated_at=? WHERE id=?', [JSON.stringify(report), new Date().toISOString(), runId]);
    await this.recordDecision(runId, fallbackDecision('REQUEST_INTEGRATION', integration, taskId), true, `Plan item ${planIndex}`);
    await this.evaluateCompletion(runId);
  }

  private async reevaluate(runId: string): Promise<void> {
    const run = this.getRun(runId)!;
    const mappings = this.options.store.all<{ run_id: string; plan_index: number; task_id: string | null; review_task_id: string | null }>('SELECT * FROM supervisor_run_tasks WHERE run_id=? ORDER BY plan_index', [runId]);
    const pending = mappings.filter((row) => {
      const task = row.task_id ? this.options.tasks.getTask(row.task_id) : undefined;
      return !task || !['completed', 'failed', 'cancelled', 'blocked'].includes(task.status);
    });
    if (pending.length) return;
    if (!this.checkGuard(run)) return;
    for (const mapping of mappings) {
      if (!mapping.review_task_id) continue;
      const review = this.options.tasks.getTask(mapping.review_task_id);
      if (review?.status !== 'completed' || !mapping.task_id) continue;
      const recorded = this.options.store.all('SELECT 1 FROM supervisor_reviews WHERE run_id=? AND task_id=? LIMIT 1', [runId, mapping.task_id]).length;
      if (!recorded) await this.onReviewComplete(run, mapping, review);
    }
    await this.evaluateCompletion(runId);
  }

  private async evaluateCompletion(runId: string): Promise<void> {
    const run = this.getRun(runId)!;
    const mappings = this.options.store.all<{ plan_index: number; task_id: string | null; review_task_id: string | null }>('SELECT * FROM supervisor_run_tasks WHERE run_id=? ORDER BY plan_index', [runId]);
    const plan = safeArray(run.plan) as PlannedTask[];
    if (!mappings.length || mappings.some((mapping) => {
      const task = mapping.task_id ? this.options.tasks.getTask(mapping.task_id) : undefined;
      return !task || task.status !== 'completed';
    })) return;
    if (mappings.some((mapping) => {
      const task = mapping.task_id ? this.options.tasks.getTask(mapping.task_id) : undefined;
      return task?.status === 'completed' && plan[mapping.plan_index]?.reviewRequired !== false && !mapping.review_task_id
        && mapping.task_id && !this.options.store.all('SELECT 1 FROM supervisor_reviews WHERE run_id=? AND task_id=? LIMIT 1', [runId, mapping.task_id]).length;
    })) return;
    if (this.options.store.all("SELECT 1 FROM tasks WHERE coordination_group=? AND status IN ('running','in_progress','queued','waiting') LIMIT 1", [runId]).length) return;
    if (mappings.some((mapping) => mapping.task_id && this.options.store.all("SELECT 1 FROM worktree_metadata WHERE task_id=? AND status<>'integrated' LIMIT 1", [mapping.task_id]).length)) return;
    const reasons: string[] = [];
    const implemented: string[] = [];
    const unverified: string[] = [];
    const eligibleAgents = safeArray(run.eligible_agents) as string[];
    const excludedAgents = safeArray(run.excluded_agents) as Array<{ id?: string | null; reason?: string }>;
    const agents = new Set(this.options.store.all<{ assigned_agent_id: string }>(`SELECT DISTINCT assigned_agent_id FROM tasks WHERE coordination_group=? AND assigned_agent_id IS NOT NULL AND started_at IS NOT NULL
      UNION SELECT DISTINCT t.assigned_agent_id FROM supervisor_run_tasks m JOIN tasks t ON t.id=m.task_id WHERE m.run_id=? AND t.assigned_agent_id IS NOT NULL AND t.started_at IS NOT NULL`, [runId, runId]).map((row) => row.assigned_agent_id));
    for (const [index, mapping] of mappings.entries()) {
      const task = mapping.task_id ? this.options.tasks.getTask(mapping.task_id) : undefined;
      if (!task || task.status !== 'completed') reasons.push(`Plan item ${index} is ${task?.status ?? 'missing'}`);
      else {
        implemented.push(task.title);
      }
      if (plan[index]?.reviewRequired !== false && !mapping.review_task_id) unverified.push(`Plan item ${index} has no assigned review task`);
    }
    if (!mappings.length) reasons.push('No plan tasks were created');
    const reviews = this.options.store.all<{ verdict: string; task_id: string }>('SELECT verdict,task_id FROM supervisor_reviews WHERE run_id=?', [runId]);
    const reviewers = this.options.store.all<{ reviewer_agent_id: string }>('SELECT DISTINCT reviewer_agent_id FROM supervisor_reviews WHERE run_id=? AND reviewer_agent_id<>\'unavailable\'', [runId]).map((row) => row.reviewer_agent_id);
    for (const reviewer of reviewers) agents.add(reviewer);
    const excludedIds = new Set(excludedAgents.map((item) => item.id).filter((id): id is string => Boolean(id)));
    if (run.collaboration_policy === 'ALL_AVAILABLE') for (const id of eligibleAgents) {
      if (!agents.has(id) && !excludedIds.has(id)) reasons.push(`Eligible agent ${id} did not participate and has no recorded exclusion.`);
    }
    for (const exclusion of excludedAgents) if (exclusion.reason) unverified.push(`${exclusion.id ?? 'Concurrency'} excluded: ${exclusion.reason}`);
    if (reviews.some((review) => review.verdict === 'BLOCKED')) reasons.push('A review returned a BLOCKED verdict');
    if (reviews.some((review) => review.verdict === 'UNVERIFIED')) reasons.push('A required independent review was unavailable or failed.');
    const tests = this.options.store.all<{ passed: number; skipped: number; output: string }>('SELECT passed,skipped,output FROM supervisor_test_results WHERE run_id=? ORDER BY timestamp DESC', [runId]);
    const latestTest = tests[0];
    const testSummary = !latestTest ? 'NOT RUN' : latestTest.skipped ? 'UNVERIFIED: no trusted test command was available' : latestTest.passed ? 'PASSED' : testRunFoundNoTests(latestTest.output ?? '') ? 'UNVERIFIED: no tests were found' : 'FAILED';
    if (testSummary === 'UNVERIFIED: no tests were found') unverified.push('No tests were found in the project root; test verification was not performed.');
    if (testSummary === 'FAILED') reasons.push('The most recent test run failed');
    const conflicts = this.options.store.all<{ summary: string }>('SELECT summary FROM conflict_records WHERE project_id=? AND resolved_at IS NULL LIMIT 5', [run.project_id]);
    if (conflicts.length) unverified.push(`${conflicts.length} unresolved workspace conflict(s)`);
    const report = {
      status: reasons.length ? 'PARTIAL' : 'COMPLETED',
      objective: run.objective,
      implemented,
      agents: [...agents],
      collaborationPolicy: run.collaboration_policy ?? 'ALL_AVAILABLE',
      eligibleAgents,
      participatingAgents: [...agents],
      excludedAgents,
      maxConcurrency: Number(run.max_concurrency) || 1,
      reviews: reviews.map((review) => ({ taskId: review.task_id, verdict: review.verdict })),
      corrections: this.counters(run).corrections ?? 0,
      tests: testSummary,
      integration: safeObject(run.report).integration ?? 'NOTATTEMPTED',
      unverified,
      limitations: unverified.length ? unverified : [],
      reasons,
    };
    await this.options.store.run('UPDATE supervisor_runs SET report=?,updated_at=?,completed_at=CASE WHEN ?=\'COMPLETED\' THEN ? ELSE completed_at END WHERE id=?', [JSON.stringify(report), new Date().toISOString(), report.status, new Date().toISOString(), runId]);
    if (reasons.length) {
      await this.setState(runId, 'BLOCKED', reasons.join('; ').slice(0, 1000));
      await this.recordDecision(runId, fallbackDecision('FAIL_RUN', `Run ended partially: ${reasons.join('; ')}`.slice(0, 500)), false, report.status);
    } else {
      await this.setState(runId, 'COMPLETED');
      await this.recordDecision(runId, fallbackDecision('COMPLETE_RUN', 'All required tasks, reviews, tests and integration were satisfied.'), true, report.status);
    }
  }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const timer of this.reconcileTimers.values()) clearInterval(timer);
    this.reconcileTimers.clear();
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  async recoverRuns(): Promise<number> {
    let recovered = 0;
    for (const run of this.options.store.all<RunRow>("SELECT * FROM supervisor_runs WHERE state IN ('EXECUTING','REVIEWING','CORRECTING','TESTING','INTEGRATING')")) {
      await this.setState(run.id, 'PAUSED', 'Backend restarted while the run was active. State was preserved for review; resume explicitly to continue.');
      await this.recordDecision(run.id, fallbackDecision('PAUSE_RUN', 'Recovered after backend restart; no task was repeated.'), true, run.id);
      recovered += 1;
    }
    return recovered;
  }
}

function safeArray(value: string | null | undefined): unknown[] {
  try { const parsed: unknown = JSON.parse(value ?? '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}
function safeObject(value: string | null | undefined): Record<string, unknown> {
  try { const parsed: unknown = JSON.parse(value ?? '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; } catch { return {}; }
}
