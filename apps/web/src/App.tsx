import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './coordination.css';
import { Activity, ArrowDownToLine, Bot, Boxes, Check, ChevronDown, CircleHelp, Clock3, Code2, FileCode2, FolderGit2, FolderPlus, GitBranch, Gauge, LayoutDashboard, MessageSquareText, Plus, RefreshCw, Settings2, ShieldCheck, SlidersHorizontal, Sparkles, TerminalSquare, Trash2, Wifi, WifiOff, X } from 'lucide-react';
import { taskTransitions } from '@dualforge/shared';
import type { TaskStatus, AgentDescriptor, AppEvent, DevelopmentTask, OpenCodeStatus, Project, SupervisorHealth, SupervisorSettings } from '@dualforge/shared';

const API = 'http://127.0.0.1:4317/api';
const WS = 'ws://127.0.0.1:4317/events';
let apiToken: string | null = null;
let bootstrapPromise: Promise<string> | null = null;

async function getApiToken(): Promise<string> {
  if (apiToken) return apiToken;
  bootstrapPromise ??= fetch(`${API}/bootstrap`).then(async (response) => {
    if (!response.ok) throw new Error(`Backend bootstrap failed (${response.status})`);
    const result = await response.json() as { token?: string };
    if (!result.token) throw new Error('Backend did not provide a local session token');
    apiToken = result.token;
    return result.token;
  }).finally(() => { bootstrapPromise = null; });
  return bootstrapPromise;
}
type GitState = { branch: string; changes: string[] };
type Section = 'dashboard' | 'projects' | 'agents' | 'coordination' | 'supervisor' | 'activity' | 'settings';
type SupervisorMode = 'manual' | 'semi-autonomous' | 'autonomous';
type CollaborationPolicy = 'ALL_AVAILABLE' | 'BALANCED' | 'SINGLE_AGENT';
type SupervisorPlanTask = { title: string; description: string; agentId: string; dependencies: number[]; acceptanceCriteria: string; reviewRequired: boolean };
type SupervisorRun = {
  id: string; project_id: string; objective: string; mode: SupervisorMode; state: string;
  collaborationPolicy: CollaborationPolicy; maxConcurrency: number; selectedAgentId: string | null;
  eligibleAgents: string[]; excludedAgents: Array<{ id?: string | null; reason?: string }>;
  plan: SupervisorPlanTask[]; plan_source: string | null; error: string | null;
  report: Record<string, unknown> | null; counters: Record<string, number>; checkpoint: Record<string, unknown>;
  emergencyStopped: boolean; created_at: string; updated_at: string; completed_at: string | null;
  tasks?: Array<Record<string, unknown>>; decisions?: Array<Record<string, unknown>>;
  executionTasks?: Array<{ id: string; title: string; status: string; assigned_agent_id: string | null; started_at?: string | null; completed_at?: string | null; dependencies?: unknown[]; error?: string | null }>;
  reviews?: Array<Record<string, unknown>>; tests?: Array<Record<string, unknown>>;
};
type SupervisorStatus = { emergencyStopped: boolean; limits: Record<string, number> };
type CoordinationOverview = { agents: AgentDescriptor[]; tasks: DevelopmentTask[]; changes: Array<Record<string, unknown>>; conflicts: Array<Record<string, unknown>>; messages: Array<Record<string, unknown>>; maxConcurrency: number };
type TaskOutputEvent = { id: string; type: string; payload: Record<string, unknown>; timestamp: string };
type FreebuffUIStatus = { detectionState: string; executablePath: string | null; version: string | null; connectionStatus: string; supportLevel: string; activeProject: Project | null; supportedActions: string[]; unsupportedOperations: string[]; explanation: string };
type AntigravityStatus = {
  installed: boolean; detectionState: string; connectionStatus: string; supportLevel: string;
  executablePath: string | null; version: string | null; detectedVersion: string | null;
  authenticated: boolean; models: string[]; model: string; timeoutMs: number; enabled: boolean;
  activeTaskCount: number; sessions: Array<{ id: string; status: string; projectId: string | null; startedAt: string }>;
  capabilities: { supported: string[]; unsupported: string[]; executionMode: string };
  currentTask: { id: string; title: string; status: string; session_id: string | null } | null;
  lastActivityAt: string | null; activeProject: { id: string; name: string; directory: string } | null; error: string | null;
};

async function api<T>(route: string, options?: RequestInit, retry = true): Promise<T> {
  const token = await getApiToken();
  const response = await fetch(`${API}${route}`, { ...options, headers: { ...options?.headers, 'content-type': 'application/json', authorization: `Bearer ${token}` } });
  if (retry && response.status === 401) {
    if (apiToken === token) apiToken = null;
    return api<T>(route, options, false);
  }
  const body = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

function formatTime(timestamp: string): string {
  const date = new Date(timestamp);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function eventLabel(event: AppEvent): string {
  const payload = event.payload as Record<string, unknown>;
  const subject = String(payload.agentId ?? payload.name ?? payload.path ?? payload.summary ?? payload.taskId ?? '');
  const labels: Record<string, string> = {
    AGENT_DISCOVERED: 'Agent discovered', AGENT_CONNECTED: 'Agent connected', AGENT_DISCONNECTED: 'Agent disconnected',
    AGENT_STARTED: 'Session started', AGENT_STOPPED: 'Session stopped', AGENT_OUTPUT: 'Agent output', AGENT_ERROR: 'Agent error',
    TASK_CREATED: 'Task created', TASK_ASSIGNED: 'Task assigned', TASK_UPDATED: 'Task updated', TASK_COMPLETED: 'Task completed',
    TASK_FAILED: 'Task failed', TASK_CANCELLED: 'Task cancelled', TASK_BLOCKED: 'Task blocked', FILE_CREATED: 'File created',
    FILE_MODIFIED: 'File modified', FILE_DELETED: 'File deleted', GIT_CHANGE_DETECTED: 'Git change detected',
    CHANGE_DETECTED: 'Workspace change detected', CONFLICT_DETECTED: 'Conflict detected', CONFLICT_RESOLVED: 'Conflict acknowledged',
    COLLABORATION_MESSAGE: 'Collaboration message', SUPERVISOR_MESSAGE: 'Supervisor message',
  };
  return `${labels[event.type] ?? event.type}${subject ? ` · ${subject}` : ''}`;
}

export function App() {
  const [section, setSection] = useState<Section>('dashboard');
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<AgentDescriptor[]>([]);
  const [events, setEvents] = useState<AppEvent[]>([]);
  const [health, setHealth] = useState<SupervisorHealth | null>(null);
  const [openCode, setOpenCode] = useState<OpenCodeStatus | null>(null);
  const [antigravity, setAntigravity] = useState<AntigravityStatus | null>(null);
  const [antigravityInstruction, setAntigravityInstruction] = useState('');
  const [antigravityDraft, setAntigravityDraft] = useState({ model: '', timeoutMs: 1800000, enabled: true });
  const [freebuff, setFreebuff] = useState<FreebuffUIStatus | null>(null);
  const [openCodeInstruction, setOpenCodeInstruction] = useState('');
  const [openCodeHistory, setOpenCodeHistory] = useState<unknown[]>([]);
  const [settings, setSettings] = useState<SupervisorSettings>({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
  const [settingsDraft, setSettingsDraft] = useState<SupervisorSettings>({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
  const settingsDirty = useRef(false);
  const antigravityDirty = useRef(false);
  const [git, setGit] = useState<GitState | null>(null);
  const [streamOnline, setStreamOnline] = useState(false);
  const [backendOnline, setBackendOnline] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [directory, setDirectory] = useState('');
  const [projectName, setProjectName] = useState('');
  const [createDirectory, setCreateDirectory] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [chatResponse, setChatResponse] = useState('');
  const [diff, setDiff] = useState('');
  const [manualAgent, setManualAgent] = useState({ id: '', name: '', command: '' });
  const [taskTitle, setTaskTitle] = useState('');
  const [tasks, setTasks] = useState<Array<{ id: string; project_id: string; title: string; status: string; assigned_agent_id?: string | null }>>([]);
  const [coordination, setCoordination] = useState<CoordinationOverview>({ agents: [], tasks: [], changes: [], conflicts: [], messages: [], maxConcurrency: 1 });
  const [coordinationAgentId, setCoordinationAgentId] = useState('');
  const [coordinationTitle, setCoordinationTitle] = useState('');
  const [coordinationDescription, setCoordinationDescription] = useState('');
  const [coordinationMode, setCoordinationMode] = useState<'sequential' | 'parallel' | 'dependency-aware'>('sequential');
  const [coordinationDependencies, setCoordinationDependencies] = useState<string[]>([]);
  const [taskOutputId, setTaskOutputId] = useState('');
  const [taskOutput, setTaskOutput] = useState<TaskOutputEvent[]>([]);
  const [workspaceInspection, setWorkspaceInspection] = useState<{ taskId: string; files: string[]; diff: string } | null>(null);
  const [supervisorObservation, setSupervisorObservation] = useState<{ summary: string; recommendation: string; findings: string[] } | null>(null);
  const [runs, setRuns] = useState<SupervisorRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState('');
  const [runDetail, setRunDetail] = useState<SupervisorRun | null>(null);
  const [supervisorStatus, setSupervisorStatus] = useState<SupervisorStatus | null>(null);
  const [objective, setObjective] = useState('');
  const [runMode, setRunMode] = useState<SupervisorMode>('semi-autonomous');
  const [collaborationPolicy, setCollaborationPolicy] = useState<CollaborationPolicy>('ALL_AVAILABLE');
  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [maxConcurrency, setMaxConcurrency] = useState(2);
  const [autonomousApproved, setAutonomousApproved] = useState(false);

  const activeProject = useMemo(() => projects.find((project) => project.isActive), [projects]);
  useEffect(() => { setDiff(''); setOpenCodeHistory([]); setSupervisorObservation(null); setTaskOutput([]); setTaskOutputId(''); setCoordinationDependencies([]); setSelectedRunId(''); setRunDetail(null); }, [activeProject?.id]);
  useEffect(() => { const limit = supervisorStatus?.limits.maxConcurrency; if (limit) setMaxConcurrency((current) => Math.max(1, Math.min(current, limit))); }, [supervisorStatus?.limits.maxConcurrency]);
  const activeTasks = useMemo(() => tasks.filter((task) => task.project_id === activeProject?.id), [tasks, activeProject]);
  const coordinatedTasks = useMemo(() => coordination.tasks.filter((task) => task.projectId === activeProject?.id), [coordination.tasks, activeProject]);
  const assignableAgents = useMemo(() => agents.filter((agent) => agent.supportLevel === 'supported' && agent.available && agent.capabilities.includes('task-submission')), [agents]);
  const loadSequence = useRef(0);
  const initialLoad = useRef(true);
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const first = initialLoad.current;
    if (first) setLoading(true);
    try {
      const [projectRows, agentRows, eventRows, healthRow, settingsRow, taskRows, openCodeRow, freebuffRow, statusRow, antigravityRow] = await Promise.all([
        api<Project[]>('/projects'), api<AgentDescriptor[]>('/agents'), api<AppEvent[]>('/events?limit=80'),
        api<SupervisorHealth>('/supervisor/health'), api<SupervisorSettings>('/supervisor/settings'), api<Array<{ id: string; project_id: string; title: string; status: string; assigned_agent_id?: string | null }>>('/tasks'),
        api<OpenCodeStatus>('/opencode/status'), api<FreebuffUIStatus>('/freebuff/status'), api<SupervisorStatus>('/supervisor/status'),
        api<AntigravityStatus>('/antigravity/status'),
      ]);
      if (sequence !== loadSequence.current) return;
      const activeId = projectRows.find((project) => project.isActive)?.id;
      const coordinationRow = await api<CoordinationOverview>(activeId ? `/coordination/overview?projectId=${encodeURIComponent(activeId)}` : '/coordination/overview');
      if (sequence !== loadSequence.current) return;
      const runRows = activeId ? await api<SupervisorRun[]>('/supervisor/runs').catch(() => [] as SupervisorRun[]) : [];
      if (sequence !== loadSequence.current) return;
      setProjects(projectRows); setAgents(agentRows); setEvents(eventRows); setHealth(healthRow); setSettings(settingsRow);
      if (!settingsDirty.current) setSettingsDraft(settingsRow);
      setTasks(taskRows); setOpenCode(openCodeRow); setCoordination(coordinationRow); setFreebuff(freebuffRow); setSupervisorStatus(statusRow); setRuns(runRows); setAntigravity(antigravityRow); if (!antigravityDirty.current) setAntigravityDraft({ model: antigravityRow.model, timeoutMs: antigravityRow.timeoutMs, enabled: antigravityRow.enabled }); setBackendOnline(true); setError('');
      setCoordinationAgentId((current) => current || (coordinationRow.agents.some((agent) => agent.id === 'opencode' && agent.supportLevel === 'supported' && agent.available) ? 'opencode' : ''));
      if (activeId) {
        const gitState = await api<GitState>('/git/status').catch(() => null); setGit(gitState);
      } else setGit(null);
    } catch (cause) { if (sequence !== loadSequence.current) return; setBackendOnline(false); setError(cause instanceof Error ? cause.message : 'Backend is unavailable'); }
    finally { if (sequence === loadSequence.current && first) { initialLoad.current = false; setLoading(false); } }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout>;
    let alive = true;
    let reconnecting = false;
    let refresh: ReturnType<typeof setTimeout>;
    const connect = () => {
      if (!alive) return;
      void getApiToken().then((token) => {
        if (!alive) return;
        socket = new WebSocket(`${WS}?token=${encodeURIComponent(token)}`);
        socket.onopen = () => {
          setStreamOnline(true);
          if (reconnecting) void load();
        };
        socket.onmessage = (message) => {
          try {
            const event = JSON.parse(String(message.data)) as AppEvent;
            const payload = event.payload as Record<string, unknown>;
            setEvents((current) => [event, ...current.filter((item) => item.id !== event.id)].slice(0, 100));
            if (event.type === 'AGENT_OUTPUT' && typeof payload.output === 'string') {
              const output = payload.output;
              setOpenCode((current) => current?.session && current.session.id === payload.sessionId
                ? { ...current, session: { ...current.session, lastOutput: (current.session.lastOutput + output).slice(-20000) } } : current);
            }
            if (['TASK_UPDATED', 'TASK_COMPLETED', 'TASK_FAILED', 'TASK_CANCELLED', 'TASK_BLOCKED', 'AGENT_STOPPED', 'CONFLICT_DETECTED', 'CONFLICT_RESOLVED', 'GIT_CHANGE_DETECTED', 'CHANGE_DETECTED', 'FILE_CREATED', 'FILE_MODIFIED', 'FILE_DELETED'].includes(event.type)) {
              clearTimeout(refresh);
              refresh = setTimeout(() => { void load(); }, 200);
            }
          }
          catch { setNotice('Received an unreadable backend event'); }
        };
        socket.onclose = () => {
          if (!alive) return;
          setStreamOnline(false);
          void fetch(`${API}/health`).then((result) => { if (alive) setBackendOnline(result.ok); }).catch(() => { if (alive) setBackendOnline(false); });
          if (apiToken === token) apiToken = null;
          reconnecting = true;
          retry = setTimeout(connect, 3000);
        };
      }).catch(() => { if (alive) { reconnecting = true; retry = setTimeout(connect, 3000); } });
    };
    connect();
    return () => { alive = false; clearTimeout(retry); clearTimeout(refresh); socket?.close(); };
  }, []);

  async function runAction(label: string, action: () => Promise<void>) {
    setBusy(label); setError(''); setNotice('');
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'The action failed'); }
    finally { setBusy(''); }
  }

  async function addProject(event: React.FormEvent) {
    event.preventDefault();
    await runAction('add-project', async () => {
      const project = await api<Project>('/projects', { method: 'POST', body: JSON.stringify({ directory, name: projectName || undefined, create: createDirectory }) });
      setDirectory(''); setProjectName(''); setNotice(`${project.name} added to DualForge`); await load();
    });
  }

  async function selectProject(id: string) {
    await runAction('select-project', async () => { await api(`/projects/${encodeURIComponent(id)}/select`, { method: 'POST' }); await load(); setNotice('Active project updated'); });
  }

  async function removeProject(project: Project) {
    await runAction(`remove-${project.id}`, async () => { await api(`/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' }); setNotice(`${project.name} removed from DualForge. Project files were not deleted.`); await load(); });
  }

  async function agentAction(agent: AgentDescriptor, action: 'connect' | 'disconnect' | 'start') {
    await runAction(`${agent.id}-${action}`, async () => { await api(`/agents/${encodeURIComponent(agent.id)}/${action}`, { method: 'POST' }); await load(); });
  }

  async function registerAgent(event: React.FormEvent) {
    event.preventDefault();
    await runAction('register-agent', async () => {
      await api('/agents/manual', { method: 'POST', body: JSON.stringify(manualAgent) });
      setManualAgent({ id: '', name: '', command: '' }); setNotice('Agent metadata registered; detection does not enable execution.'); await load();
    });
  }

  async function createTask(event: React.FormEvent) {
    event.preventDefault();
    if (!activeProject) return;
    await runAction('create-task', async () => {
      await api('/tasks', { method: 'POST', body: JSON.stringify({ projectId: activeProject.id, title: taskTitle }) });
      setTaskTitle(''); await load();
    });
  }

  async function updateTaskStatus(taskId: string, status: string) {
    await runAction(`task-${taskId}`, async () => { await api(`/tasks/${encodeURIComponent(taskId)}/status`, { method: 'PUT', body: JSON.stringify({ status }) }); await load(); });
  }

  async function refreshOpenCode() {
    await runAction('opencode-status', async () => { setOpenCode(await api<OpenCodeStatus>('/opencode/status')); });
  }

  async function connectOpenCode() {
    await runAction('opencode-connect', async () => { await api('/opencode/connect', { method: 'POST' }); await load(); });
  }

  async function disconnectOpenCode() {
    await runAction('opencode-disconnect', async () => { await api('/opencode/disconnect', { method: 'POST' }); await load(); });
  }

  async function startOpenCodeSession() {
    await runAction('opencode-session', async () => {
      const session = await api<{ id: string }>('/opencode/session', { method: 'POST', body: JSON.stringify({ title: activeProject ? `DualForge · ${activeProject.name}` : undefined }) });
      await load(); setNotice(`OpenCode session ${session.id} created for the active project`);
    });
  }

  async function submitOpenCodeTask(event: React.FormEvent) {
    event.preventDefault();
    if (!activeProject || !openCodeInstruction.trim()) return;
    await runAction('opencode-task', async () => {
      const result = await api<{ task: { id: string }; sessionId: string }>('/opencode/task', { method: 'POST', body: JSON.stringify({ instruction: openCodeInstruction, sessionId: openCode?.session?.id }) });
      setOpenCodeInstruction(''); setNotice(`Task ${result.task.id} submitted to OpenCode`); await load();
    });
  }

  async function cancelOpenCodeTask() {
    const sessionId = openCode?.session?.id;
    if (!sessionId) return;
    await runAction('opencode-cancel', async () => { await api('/opencode/cancel', { method: 'POST', body: JSON.stringify({ sessionId }) }); await load(); });
  }

  async function loadOpenCodeHistory() {
    const sessionId = openCode?.session?.id;
    if (!sessionId) return;
    await runAction('opencode-history', async () => { setOpenCodeHistory(await api<unknown[]>(`/opencode/history?sessionId=${encodeURIComponent(sessionId)}`)); });
  }

  async function refreshAntigravity() {
    await runAction('antigravity-refresh', async () => { setAntigravity(await api<AntigravityStatus>('/antigravity/status')); });
  }

  async function connectAntigravity() {
    await runAction('antigravity-connect', async () => { setAntigravity(await api<AntigravityStatus>('/antigravity/connect', { method: 'POST' })); await load(); });
  }

  async function disconnectAntigravity() {
    await runAction('antigravity-disconnect', async () => { setAntigravity(await api<AntigravityStatus>('/antigravity/disconnect', { method: 'POST' })); await load(); });
  }

  async function saveAntigravitySettings(event: React.FormEvent) {
    event.preventDefault();
    await runAction('antigravity-settings', async () => {
      const saved = await api<AntigravityStatus>('/antigravity/settings', { method: 'PUT', body: JSON.stringify({ model: antigravityDraft.model, timeoutMs: antigravityDraft.timeoutMs, enabled: antigravityDraft.enabled }) });
      antigravityDirty.current = false; setAntigravity(saved); setNotice('Antigravity settings saved'); await load();
    });
  }

  async function submitAntigravityTask(event: React.FormEvent) {
    event.preventDefault();
    if (!antigravityInstruction.trim()) return;
    await runAction('antigravity-task', async () => {
      const result = await api<{ task: { id: string }; sessionId: string }>('/antigravity/task', { method: 'POST', body: JSON.stringify({ instruction: antigravityInstruction }) });
      setAntigravityInstruction(''); setNotice(`Task ${result.task.id} submitted to Antigravity`); await load();
    });
  }

  async function cancelAntigravityTask(sessionId: string) {
    await runAction('antigravity-cancel', async () => { await api('/antigravity/cancel', { method: 'POST', body: JSON.stringify({ sessionId }) }); await load(); });
  }

  async function testSupervisor() {
    await runAction('supervisor-test', async () => {
      const result = await api<SupervisorHealth>('/supervisor/health');
      setHealth(result);
      if (result.available) setNotice(result.message); else setError(result.message);
    });
  }

  async function saveSupervisor(event: React.FormEvent) {
    event.preventDefault();
    await runAction('save-settings', async () => {
      const saved = await api<SupervisorSettings>('/supervisor/settings', { method: 'PUT', body: JSON.stringify(settingsDraft) });
      setSettings(saved); setSettingsDraft(saved); settingsDirty.current = false;
      const result = await api<SupervisorHealth>('/supervisor/health');
      setHealth(result);
      if (result.available) setNotice(`Supervisor settings saved. ${result.message}`);
      else setError(`Supervisor settings saved, but ${result.message}`);
    });
  }

  async function sendMessage(event: React.FormEvent) {
    event.preventDefault(); const message = chatInput.trim(); if (!message) return;
    await runAction('chat', async () => { const result = await api<{ content: string }>('/supervisor/chat', { method: 'POST', body: JSON.stringify({ message }) }); setChatResponse(result.content); setChatInput(''); });
  }

  async function checkGit() {
    await runAction('git-status', async () => { setGit(await api<GitState>('/git/status')); });
  }

  async function startWatching() {
    await runAction('watching', async () => { await api('/monitoring/filesystem', { method: 'POST' }); setNotice('Filesystem monitoring started for the active project'); });
  }

  async function showDiff() {
    await runAction('diff', async () => { const result = await api<{ diff: string }>('/git/diff'); setDiff(result.diff || 'No uncommitted diff available.'); });
  }

  async function assignCoordinatedTask(event: React.FormEvent) {
    event.preventDefault();
    if (!activeProject || !coordinationAgentId || !coordinationTitle.trim() || !coordinationDescription.trim()) return;
    await runAction('coordination-task', async () => {
      const task = await api<DevelopmentTask>('/coordination/tasks', { method: 'POST', body: JSON.stringify({
        projectId: activeProject.id, agentId: coordinationAgentId, title: coordinationTitle,
        description: coordinationDescription, executionMode: coordinationMode, dependencies: coordinationDependencies,
        idempotencyKey: crypto.randomUUID(),
      }) });
      setCoordinationTitle(''); setCoordinationDescription(''); setCoordinationDependencies([]);
      if (task.status === 'blocked') setError(`Task is blocked: ${task.error ?? 'The selected agent is unavailable.'}`);
      else setNotice(`Task ${task.id} is ${task.status}.`);
      await load();
    });
  }

  async function cancelCoordinatedTask(taskId: string) {
    await runAction(`cancel-task-${taskId}`, async () => { await api(`/coordination/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' }); await load(); });
  }

  async function viewTaskOutput(taskId: string) {
    await runAction(`task-output-${taskId}`, async () => {
      setTaskOutput(await api<TaskOutputEvent[]>(`/coordination/tasks/${encodeURIComponent(taskId)}/output`)); setTaskOutputId(taskId);
    });
  }

  async function inspectTaskWorkspace(taskId: string) {
    await runAction(`workspace-${taskId}`, async () => {
      const result = await api<{ files: string[]; diff: string }>(`/coordination/tasks/${encodeURIComponent(taskId)}/workspace`);
      setWorkspaceInspection({ taskId, ...result });
    });
  }

  async function integrateReviewedTask(taskId: string) {
    await runAction(`integrate-${taskId}`, async () => {
      const result = await api<{ files: string[]; targetBranch: string }>(`/coordination/tasks/${encodeURIComponent(taskId)}/workspace/integrate`, { method: 'POST', body: JSON.stringify({}) });
      setNotice(`Changes staged on ${result.targetBranch}: ${result.files.join(', ')}`);
      await load();
    });
  }

  async function requestCrossAgentReview(taskId: string) {
    await runAction(`review-${taskId}`, async () => {
      const result = await api<{ task: DevelopmentTask }> (`/coordination/tasks/${encodeURIComponent(taskId)}/review`, { method: 'POST', body: JSON.stringify({}) });
      setNotice(`Review task ${result.task.id} is ${result.task.status}.`);
      await load();
    });
  }

  async function requestTaskCorrection(task: DevelopmentTask) {
    const instructions = window.prompt('Describe the correction requested from the task’s original agent.');
    if (!instructions?.trim()) return;
    await runAction(`correction-${task.id}`, async () => {
      const result = await api<{ task: DevelopmentTask }>(`/coordination/tasks/${encodeURIComponent(task.id)}/correction`, { method: 'POST', body: JSON.stringify({ instructions: instructions.trim(), idempotencyKey: crypto.randomUUID() }) });
      setNotice(`Correction task ${result.task.id} is ${result.task.status}.`);
      await load();
    });
  }

  async function acknowledgeConflict(conflictId: string) {
    await runAction(`acknowledge-${conflictId}`, async () => { await api(`/coordination/conflicts/${encodeURIComponent(conflictId)}/acknowledge`, { method: 'POST' }); await load(); });
  }

  async function requestSupervisorObservation() {
    await runAction('supervisor-observation', async () => {
      const result = await api<{ summary: string; recommendation: string; findings: string[] }>('/supervisor/recommendation', { method: 'POST', body: JSON.stringify({ projectId: activeProject?.id }) });
      setSupervisorObservation(result);
    });
  }

  async function startSupervisorRun(event: React.FormEvent) {
    event.preventDefault();
    if (!activeProject || !objective.trim()) return;
    await runAction('supervisor-run-start', async () => {
      const run = await api<SupervisorRun>('/supervisor/runs', { method: 'POST', body: JSON.stringify({ objective: objective.trim(), mode: runMode, autonomousApproved, collaborationPolicy, selectedAgentId: collaborationPolicy === 'SINGLE_AGENT' ? selectedAgentId : undefined, maxConcurrency }) });
      setObjective(''); setSelectedRunId(run.id); setRunDetail(run);
      setNotice(`Supervisor run ${run.id.slice(0, 8)} created · ${run.state}`); await load();
    });
  }

  async function actOnRun(runId: string, action: 'approve' | 'pause' | 'resume' | 'cancel') {
    await runAction(`run-${action}-${runId}`, async () => {
      const detail = await api<SupervisorRun>(`/supervisor/runs/${encodeURIComponent(runId)}/${action}`, { method: 'POST' });
      setRunDetail(detail); setNotice(`Run ${runId.slice(0, 8)} is now ${detail.state}`); await load();
    });
  }

  async function openRun(runId: string) {
    await runAction(`run-open-${runId}`, async () => { setSelectedRunId(runId); setRunDetail(await api<SupervisorRun>(`/supervisor/runs/${encodeURIComponent(runId)}`)); });
  }

  async function changeEmergencyStop(stop: boolean) {
    await runAction(stop ? 'emergency-stop' : 'emergency-clear', async () => {
      const result = await api<{ stopped: boolean; runs?: number }>(`/supervisor/emergency-stop${stop ? '' : '/clear'}`, { method: 'POST' });
      setNotice(stop ? `Emergency stop engaged for ${result.runs ?? 0} run(s)` : 'Emergency stop cleared'); await load();
    });
  }

  const navItems: Array<{ id: Section; label: string; icon: typeof LayoutDashboard }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard }, { id: 'projects', label: 'Projects', icon: FolderGit2 },
    { id: 'agents', label: 'Agents', icon: Bot }, { id: 'coordination', label: 'Multi-Agent', icon: Boxes },
    { id: 'supervisor', label: 'Supervisor', icon: Sparkles },
    { id: 'activity', label: 'Activity', icon: Activity }, { id: 'settings', label: 'Settings', icon: Settings2 },
  ];
  const pageTitle = navItems.find((item) => item.id === section)?.label ?? 'Dashboard';

  return <div className="app-shell">
    <a className="skip-link" href="#main-content">Skip to workspace</a>
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><Code2 size={18} /></div><span translate="no">DualForge</span><span className="build-tag">LOCAL</span></div>
      <div className="workspace-label">WORKSPACE</div>
      <button className="project-switcher" onClick={() => setSection('projects')} aria-label="Choose active project">
        <span className="project-icon"><FolderGit2 size={16} /></span><span className="project-switcher-copy"><strong>{activeProject?.name ?? 'No project selected'}</strong><small>{activeProject ? activeProject.directory : 'Add a local folder'}</small></span><ChevronDown size={14} />
      </button>
      <nav className="primary-nav" aria-label="Primary navigation">
        {navItems.map(({ id, label, icon: Icon }) => <button key={id} className={`nav-item ${section === id ? 'selected' : ''}`} onClick={() => setSection(id)} aria-current={section === id ? 'page' : undefined}><Icon size={17} /><span>{label}</span>{id === 'activity' && events.length > 0 && <span className="nav-count">{events.length > 99 ? '99+' : events.length}</span>}</button>)}
      </nav>
      <div className="sidebar-bottom">
        <div className="local-note"><ShieldCheck size={15} /><span>Local-first workspace</span></div>
        <div className="backend-state"><span className={`status-dot ${backendOnline ? 'online' : ''}`} />{backendOnline ? 'Backend connected' : 'Backend offline'}</div>
        <div className="sidebar-footer"><span>PHASE 1 FOUNDATION</span><span>v0.1.0</span></div>
      </div>
    </aside>

    <main id="main-content" className="main-area">
      <header className="topbar"><div className="breadcrumbs"><span>Workspace</span><span className="crumb-divider">/</span><strong>{pageTitle}</strong></div><div className="topbar-actions"><div className="connection-label"><span className={`status-dot ${backendOnline ? 'online' : ''}`} />{backendOnline ? 'All systems local' : 'Backend disconnected'}</div><button className="icon-button" onClick={() => void load()} aria-label="Refresh workspace" title="Refresh"><RefreshCw size={16} /></button><button className="avatar-button" onClick={() => setSection('settings')} aria-label="Open settings">DF</button></div></header>
      <div className="content-wrap">
        <div className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />DUALFORGE / LOCAL ORCHESTRATION</div><h1>{section === 'dashboard' ? 'Workspace overview' : pageTitle}</h1><p>{section === 'dashboard' ? 'Monitor your project, integrations, and local supervisor.' : section === 'projects' ? 'Manage local project entries without touching project files.' : section === 'agents' ? 'Inspect integration readiness and adapter capabilities.' : section === 'coordination' ? 'Assign work through deterministic scheduling and shared workspace checks.' : section === 'supervisor' ? 'Autonomous planning, delegation, review, correction and verification.' : section === 'activity' ? 'A timestamped stream of local workspace events.' : 'Configure the local Supervisor connection.'}</p></div><button className="button button-secondary" onClick={() => void load()}><RefreshCw size={15} />Refresh data</button></div>

        {error && <div className="feedback error-feedback" role="alert"><WifiOff size={16} /><div><strong>Could not complete the request</strong><span>{error}</span></div><button className="icon-button" onClick={() => setError('')} aria-label="Dismiss error"><X size={15} /></button></div>}
        {notice && <div className="feedback success-feedback" role="status"><Check size={16} /><span>{notice}</span><button className="icon-button" onClick={() => setNotice('')} aria-label="Dismiss message"><X size={15} /></button></div>}

        {section === 'dashboard' && <>
          <section className="welcome-strip"><div className="welcome-symbol"><Boxes size={22} /></div><div className="welcome-copy"><strong>{activeProject ? `Working in ${activeProject.name}` : 'Your workspace is ready'}</strong><span>{activeProject ? activeProject.directory : 'Add a local project folder to begin monitoring your development workspace.'}</span></div><button className="button button-primary" onClick={() => setSection('projects')}><FolderPlus size={15} />{activeProject ? 'Manage projects' : 'Add a project'}</button></section>

          <section className="metrics-grid" aria-label="Workspace status">
            <Metric icon={<FolderGit2 size={17} />} label="Active project" value={activeProject?.name ?? 'None'} detail={activeProject ? 'Selected workspace' : 'Select a project'} tone="neutral" />
            <Metric icon={<Bot size={17} />} label="Detected agents" value={String(agents.filter((agent) => agent.detectionState === 'detected').length)} detail={`${agents.length} registered adapters`} tone="green" />
            <Metric icon={<Wifi size={17} />} label="Connected agents" value={String(agents.filter((agent) => agent.connectionStatus === 'connected').length)} detail="Control integrations" tone="amber" />
            <Metric icon={<Sparkles size={17} />} label="Supervisor" value={health?.available ? 'Online' : loading ? 'Checking' : 'Offline'} detail={health?.modelAvailable ? `${health.model} available` : `${settings.model} not ready`} tone={health?.available ? 'green' : 'neutral'} />
          </section>

          <div className="dashboard-grid">
            <section className="panel agent-panel"><PanelHeader icon={<Bot size={16} />} title="Agent integrations" action={<button className="text-button" onClick={() => setSection('agents')}>View all <span aria-hidden="true">→</span></button>} /><div className="agent-table-head"><span>INTEGRATION</span><span>DETECTION</span><span>SUPPORT</span><span>CAPABILITIES</span><span>ACTION</span></div>
              {loading ? <div className="panel-state"><RefreshCw className="spin" size={17} />Loading registered adapters</div> : agents.length === 0 ? <div className="empty-state"><Bot size={21} /><strong>No adapters registered</strong><span>Available integrations will appear here.</span></div> : agents.map((agent) => <AgentRow key={agent.id} agent={agent} busy={busy} onAction={(action) => void agentAction(agent, action)} />)}
              <div className="panel-footnote"><span className="phase-dot" />Mock adapter is a test harness, not a coding-agent integration.</div>
            </section>

            <section className="panel supervisor-panel"><PanelHeader icon={<Sparkles size={16} />} title="Supervisor" action={<button className="icon-button" onClick={() => void testSupervisor()} aria-label="Test Supervisor connection"><RefreshCw size={14} /></button>} /><div className="supervisor-model"><span className="model-icon"><TerminalSquare size={17} /></span><div><strong>{settings.model}</strong><span>Ollama · local runtime</span></div><span className={`connection-badge ${health?.available && health.modelAvailable ? 'good' : 'muted'}`}><span className="status-dot" />{health?.modelAvailable ? 'Ready' : health?.available ? 'Model missing' : 'Offline'}</span></div><div className="supervisor-detail"><span>Endpoint</span><code>{settings.endpoint}</code></div><div className="supervisor-detail"><span>Model status</span><strong>{health?.message ?? 'Connection not checked'}</strong></div><button className="button button-secondary full-button" onClick={() => void testSupervisor()} disabled={busy === 'supervisor-test'}>{busy === 'supervisor-test' ? <RefreshCw className="spin" size={15} /> : <Wifi size={15} />}Test connection</button><button className="subtle-link" onClick={() => setSection('settings')}>Configure Supervisor <span>→</span></button></section>

            <OpenCodePanel status={openCode} instruction={openCodeInstruction} history={openCodeHistory} busy={busy} onInstruction={setOpenCodeInstruction} onRefresh={() => void refreshOpenCode()} onConnect={() => void connectOpenCode()} onDisconnect={() => void disconnectOpenCode()} onStartSession={() => void startOpenCodeSession()} onSubmit={(event) => void submitOpenCodeTask(event)} onCancel={() => void cancelOpenCodeTask()} onHistory={() => void loadOpenCodeHistory()} />

            <AntigravityPanel status={antigravity} instruction={antigravityInstruction} draft={antigravityDraft} busy={busy} events={events} onInstruction={setAntigravityInstruction} onDraft={setAntigravityDraft} onEdit={() => { antigravityDirty.current = true; }} onRefresh={() => void refreshAntigravity()} onConnect={() => void connectAntigravity()} onDisconnect={() => void disconnectAntigravity()} onSave={(event) => void saveAntigravitySettings(event)} onSubmit={(event) => void submitAntigravityTask(event)} onCancel={(sessionId) => void cancelAntigravityTask(sessionId)} />

            <section className="panel project-panel"><PanelHeader icon={<FolderGit2 size={16} />} title="Project context" action={activeProject ? <span className="project-active-label"><span className="status-dot online" />ACTIVE</span> : null} />{activeProject ? <><div className="project-context"><div className="context-name"><span className="project-icon large"><Code2 size={19} /></span><div><strong>{activeProject.name}</strong><span>{activeProject.directory}</span></div></div><div className="project-meta"><div><span>Last opened</span><strong>{activeProject.lastOpenedAt ? new Date(activeProject.lastOpenedAt).toLocaleString() : 'First session'}</strong></div><div><span>Git branch</span><strong className="branch-value"><GitBranch size={13} />{git?.branch ?? 'Not checked'}</strong></div></div></div><div className="project-actions"><button className="button button-secondary" onClick={() => void checkGit()} disabled={busy === 'git-status'}><RefreshCw size={14} />Check Git</button><button className="button button-secondary" onClick={() => void showDiff()}><FileCode2 size={14} />View diff</button><button className="button button-secondary" onClick={() => void startWatching()}><Activity size={14} />Watch files</button></div>{diff && <pre className="diff-output">{diff}</pre>}</> : <div className="empty-state project-empty"><FolderGit2 size={21} /><strong>No active project</strong><span>Choose a folder to enable Git and filesystem monitoring.</span><button className="text-button" onClick={() => setSection('projects')}>Open project manager <span>→</span></button></div>}</section>

            <section className="panel task-panel"><PanelHeader icon={<Check size={16} />} title="Project tasks" action={<span className="count-label">{activeTasks.length} tracked</span>} />{activeProject ? <form className="task-create-form" onSubmit={(event) => void createTask(event)}><label htmlFor="task-title">New task</label><input id="task-title" value={taskTitle} onChange={(event) => setTaskTitle(event.target.value)} placeholder="Describe a task to track" required /><button className="button button-secondary" type="submit" disabled={busy === 'create-task'}><Plus size={13} />Create task</button></form> : <div className="empty-activity"><span>Select a project before creating tasks.</span></div>}{activeProject && activeTasks.length === 0 && <div className="empty-activity">No tasks have been created for this workspace.</div>}{activeProject && activeTasks.slice(0, 5).map((task) => <div className="task-row" key={task.id}><span className={`task-state ${task.status}`}>{task.status.replaceAll('_', ' ')}</span><strong>{task.title}</strong><select aria-label={`Update status for ${task.title}`} value={task.status} onChange={(event) => void updateTaskStatus(task.id, event.target.value)} disabled={Boolean(task.assigned_agent_id) || taskTransitions[task.status as TaskStatus]?.length === 0}>{[task.status, ...(taskTransitions[task.status as TaskStatus] ?? [])].map((status) => <option key={status} value={status}>{status.replaceAll('_', ' ')}</option>)}</select></div>)}</section>

            <section className="panel activity-panel"><PanelHeader icon={<Clock3 size={16} />} title="Recent activity" action={<button className="text-button" onClick={() => setSection('activity')}>View stream <span aria-hidden="true">→</span></button>} />{events.length === 0 ? <div className="empty-activity"><Activity size={18} /><span>Events will appear when workspace services report activity.</span></div> : <div className="activity-list">{events.slice(0, 6).map((event) => <ActivityRow key={event.id} event={event} />)}</div>}</section>
          </div>
        </>}

        {section === 'projects' && <div className="section-layout"><section className="panel form-panel"><PanelHeader icon={<FolderPlus size={16} />} title="Add a project" /><p className="panel-description">Register an existing folder or create a new directory. Removing an entry never deletes its files.</p><form className="project-form" onSubmit={(event) => void addProject(event)}><label htmlFor="project-directory">Project directory</label><input id="project-directory" value={directory} onChange={(event) => setDirectory(event.target.value)} placeholder="C:\\Users\\you\\source\\my-project" required /><div className="form-hint">Use an absolute path to a directory on this computer.</div><label htmlFor="project-name">Display name <span className="optional-label">Optional</span></label><input id="project-name" value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="Inferred from folder name" /><label className="checkbox-row"><input type="checkbox" checked={createDirectory} onChange={(event) => setCreateDirectory(event.target.checked)} /><span>Create this directory if it does not exist</span></label><button className="button button-primary" type="submit" disabled={busy === 'add-project'}><Plus size={15} />{busy === 'add-project' ? 'Adding project' : 'Add project'}</button></form></section><section className="panel registered-panel"><PanelHeader icon={<FolderGit2 size={16} />} title="Registered projects" action={<span className="count-label">{projects.length} total</span>} />{projects.length === 0 ? <div className="empty-state"><FolderGit2 size={22} /><strong>No projects registered</strong><span>Add a folder to create your first workspace entry.</span></div> : <div className="project-list">{projects.map((project) => <div className={`project-row ${project.isActive ? 'is-active' : ''}`} key={project.id}><span className="project-icon"><Code2 size={16} /></span><div className="project-row-copy"><strong>{project.name}{project.isActive && <span className="active-tag">ACTIVE</span>}</strong><span title={project.directory}>{project.directory}</span><small>{project.lastOpenedAt ? `Opened ${new Date(project.lastOpenedAt).toLocaleString()}` : 'Not opened yet'}</small></div><div className="project-row-actions">{!project.isActive && <button className="button button-secondary" onClick={() => void selectProject(project.id)} disabled={busy === 'select-project'}>Select</button>}<button className="icon-button danger-icon" onClick={() => void removeProject(project)} aria-label={`Remove ${project.name} from DualForge`} title="Remove from DualForge"><Trash2 size={15} /></button></div></div>)}</div>}</section></div>}

        {section === 'agents' && <section className="panel full-panel"><PanelHeader icon={<Bot size={16} />} title="Registered integrations" action={<button className="button button-secondary" onClick={() => void load()}><RefreshCw size={14} />Rediscover</button>} /><p className="panel-description">Detection only confirms an executable or built-in adapter exists. It does not imply a controllable connection.</p><form className="manual-agent-form" onSubmit={(event) => void registerAgent(event)}><label htmlFor="agent-name">Agent name</label><input id="agent-name" value={manualAgent.name} onChange={(event) => setManualAgent({ ...manualAgent, name: event.target.value })} placeholder="Agent display name" required /><label htmlFor="agent-id">Agent ID</label><input id="agent-id" value={manualAgent.id} onChange={(event) => setManualAgent({ ...manualAgent, id: event.target.value })} placeholder="agent-id" required /><label htmlFor="agent-command">Command name</label><input id="agent-command" value={manualAgent.command} onChange={(event) => setManualAgent({ ...manualAgent, command: event.target.value })} placeholder="agent-cli" required /><button className="button button-secondary" type="submit" disabled={busy === 'register-agent'}><Plus size={14} />Register metadata</button><span>Registration never launches a process.</span></form><div className="agent-detail-list">{agents.map((agent) => <article className="agent-detail" key={agent.id}><div className="agent-detail-title"><div className="agent-logo"><Bot size={18} /></div><div><strong>{agent.name}</strong><span>{agent.integrationType === 'mock' ? 'Mock adapter · test harness' : `${agent.integrationType} integration`}</span></div><StateTag state={agent.detectionState} /><StateTag state={agent.connectionStatus} /><StateTag state={agent.supportLevel} /></div><div className="agent-detail-meta"><div><span>Executable</span><code>{agent.executablePath ?? 'Not applicable'}</code></div>{(agent.id === 'codex' || agent.id === 'antigravity') && <div><span>Version / readiness</span><code>{agent.version ?? 'Version unavailable'} · {agent.integrationDetails ?? 'Authentication unknown'}</code></div>}<div><span>Capabilities</span><div className="capability-list">{agent.capabilities.length ? agent.capabilities.map((capability) => <span key={capability}>{capability}</span>) : 'None reported'}</div></div></div><div className="agent-detail-actions">{agent.id === 'codex' ? agent.connectionStatus === 'connected' ? <button className="button button-secondary" onClick={() => void agentAction(agent, 'disconnect')}>Disconnect Codex</button> : <button className="button button-primary" onClick={() => void agentAction(agent, 'connect')} disabled={!agent.available}>Connect Codex</button> : agent.id === 'antigravity' ? agent.connectionStatus === 'connected' ? <button className="button button-secondary" onClick={() => void agentAction(agent, 'disconnect')}>Disconnect Antigravity</button> : <button className="button button-primary" onClick={() => void agentAction(agent, 'connect')} disabled={!agent.available}>Connect Antigravity</button> : agent.integrationType === 'mock' && agent.connectionStatus === 'connected' ? <button className="button button-secondary" onClick={() => void agentAction(agent, 'disconnect')}>Disconnect</button> : agent.integrationType === 'mock' ? <button className="button button-primary" onClick={() => void agentAction(agent, 'connect')}>Connect mock adapter</button> : <span className="limited-note">Detected only · no adapter</span>}{agent.integrationType === 'mock' && agent.connectionStatus === 'connected' && <button className="button button-secondary" onClick={() => void agentAction(agent, 'start')} disabled={!activeProject}>Start session</button>}</div></article>)}</div><div className="integration-notice"><CircleHelp size={15} /><span>OpenCode has a dedicated process and task panel. Freebuff is currently discovery-only because its official CLI is interactive.</span></div></section>}

        {section === 'agents' && <AntigravityPanel status={antigravity} instruction={antigravityInstruction} draft={antigravityDraft} busy={busy} events={events} onInstruction={setAntigravityInstruction} onDraft={setAntigravityDraft} onEdit={() => { antigravityDirty.current = true; }} onRefresh={() => void refreshAntigravity()} onConnect={() => void connectAntigravity()} onDisconnect={() => void disconnectAntigravity()} onSave={(event) => void saveAntigravitySettings(event)} onSubmit={(event) => void submitAntigravityTask(event)} onCancel={(sessionId) => void cancelAntigravityTask(sessionId)} />}

        {section === 'agents' && freebuff && <section className="panel full-panel freebuff-panel"><PanelHeader icon={<Bot size={16} />} title="Freebuff integration" action={<span className="connection-badge muted"><span className="status-dot" />LIMITED</span>} /><p className="panel-description">Discovery is supported. Programmatic control is unavailable through Freebuff’s documented CLI.</p><div className="freebuff-status-grid"><div><span>Installation</span><strong>{freebuff.detectionState === 'detected' ? 'Detected' : 'Not installed'}</strong></div><div><span>Version</span><strong>{freebuff.version ?? 'Not available through documented interface'}</strong></div><div><span>Connection</span><strong>Disconnected · no process launched</strong></div><div><span>Active project</span><strong>{activeProject?.name ?? 'None selected'}</strong></div><div><span>Current session</span><strong>Unavailable · session control unsupported</strong></div><div><span>Task status</span><strong>{coordination.tasks.find((task) => task.assignedAgentId === 'freebuff')?.status ?? 'No Freebuff task dispatched'}</strong></div><div><span>Last activity</span><strong>{events.find((event) => (event.payload as Record<string, unknown>).agentId === 'freebuff')?.timestamp ?? 'No Freebuff activity'}</strong></div></div><div className="capability-summary"><div><strong>Supported actions</strong><span>{freebuff.supportedActions.join(', ')}</span></div><div><strong>Unavailable operations</strong><span>{freebuff.unsupportedOperations.join(', ')}</span></div></div><div className="integration-notice"><CircleHelp size={15} /><span>{freebuff.explanation} {freebuff.detectionState === 'detected' && freebuff.executablePath ? `Executable: ${freebuff.executablePath}` : 'Install with npm install -g freebuff, then refresh to check detection.'}</span></div></section>}

        {section === 'coordination' && <div className="coordination-layout">
          <section className="panel coordination-form-panel"><PanelHeader icon={<Boxes size={16} />} title="Assign a task" /><p className="panel-description">Tasks are scheduled by backend rules. Gemma can summarize progress but cannot dispatch agents or run commands.</p>
            {!activeProject ? <div className="empty-activity">Select a project before assigning work.</div> : <form className="coordination-form" onSubmit={(event) => void assignCoordinatedTask(event)}>
              <div className="form-hint">Canonical project: <code>{activeProject.name}</code> · default concurrency: {coordination.maxConcurrency}</div>
              <label htmlFor="coordination-agent">Agent</label><select id="coordination-agent" value={coordinationAgentId} onChange={(event) => setCoordinationAgentId(event.target.value)} required disabled={assignableAgents.length === 0}><option value="">{assignableAgents.length ? 'Choose an agent' : 'No task-capable agent detected'}</option>{assignableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select>
              <label htmlFor="coordination-title">Task title</label><input id="coordination-title" value={coordinationTitle} onChange={(event) => setCoordinationTitle(event.target.value)} maxLength={200} required />
              <label htmlFor="coordination-description">Task instructions</label><textarea id="coordination-description" value={coordinationDescription} onChange={(event) => setCoordinationDescription(event.target.value)} rows={5} maxLength={20000} required placeholder="Describe the work and the expected result." />
              <label htmlFor="coordination-mode">Execution mode</label><select id="coordination-mode" value={coordinationMode} onChange={(event) => setCoordinationMode(event.target.value as 'sequential' | 'parallel' | 'dependency-aware')}><option value="sequential">Sequential</option><option value="parallel">Parallel when workspaces are isolated</option><option value="dependency-aware">Dependency aware</option></select>
              <label htmlFor="coordination-dependencies">Dependencies <span className="optional-label">Optional</span></label><select id="coordination-dependencies" multiple value={coordinationDependencies} onChange={(event) => setCoordinationDependencies(Array.from(event.target.selectedOptions, (option) => option.value))}>{coordinatedTasks.filter((task) => !['failed', 'cancelled', 'blocked'].includes(task.status)).map((task) => <option key={task.id} value={task.id}>{task.title} · {task.status}</option>)}</select>
              <p className="form-hint">Same-project tasks share one folder and are serialized. Parallel work in this project waits for isolated Git worktrees.</p>
              <button className="button button-primary" type="submit" disabled={!assignableAgents.length || !coordinationAgentId || busy === 'coordination-task'}><Bot size={14} />{busy === 'coordination-task' ? 'Scheduling task' : 'Assign task'}</button>
            </form>}
            {freebuff && <div className="capability-callout"><strong>Freebuff</strong><span>{freebuff.detectionState === 'detected' ? `Detected${freebuff.version ? ` · v${freebuff.version}` : ' · version unavailable'}` : 'Not installed'} · limited integration</span><small>{freebuff.explanation}</small></div>}
          </section>
          <div className="coordination-main">
            <section className="panel"><PanelHeader icon={<Check size={16} />} title="Task queue" action={<span className="count-label">{coordinatedTasks.length} tasks</span>} />
              {coordinatedTasks.length === 0 ? <div className="empty-state"><Boxes size={21} /><strong>No coordinated tasks</strong><span>Assignments and their real execution state will appear here.</span></div> : <div className="coordinated-task-list">{coordinatedTasks.map((task) => <article className="coordinated-task" key={task.id}>
                <div className="coordinated-task-heading"><div><strong>{task.title}</strong><small>{task.assignedAgentId ?? 'Unassigned'} · {task.executionMode ?? 'sequential'} · {task.id.slice(0, 8)}</small></div><StateTag state={task.status} /></div>
                <p>{task.description}</p>
                {task.dependencies?.length ? <div className="form-hint">Depends on {task.dependencies.length} task(s)</div> : null}
                {task.error && <div className="opencode-error">{task.error}</div>}
                <div className="coordinated-task-actions"><button className="button button-secondary" onClick={() => void viewTaskOutput(task.id)} disabled={busy === `task-output-${task.id}`}>View output</button>{task.status === 'completed' && <><button className="button button-secondary" onClick={() => void inspectTaskWorkspace(task.id)} disabled={busy === `workspace-${task.id}`}>Inspect changes</button><button className="button button-secondary" onClick={() => void requestCrossAgentReview(task.id)} disabled={busy === `review-${task.id}`}>Request review</button><button className="button button-secondary" onClick={() => void requestTaskCorrection(task)} disabled={busy === `correction-${task.id}`}>Request correction</button>{coordination.messages.some((message) => message.task_id === task.id && message.type === 'REVIEW_COMPLETED') && <button className="button button-primary" onClick={() => void integrateReviewedTask(task.id)} disabled={busy === `integrate-${task.id}`}>Integrate reviewed changes</button>}</>}{['running', 'in_progress', 'queued', 'waiting'].includes(task.status) && <button className="button button-danger" onClick={() => void cancelCoordinatedTask(task.id)} disabled={busy === `cancel-task-${task.id}`}>Cancel</button>}</div>
              </article>)}</div>}
            </section>
            {taskOutputId && <section className="panel task-output-panel"><PanelHeader icon={<TerminalSquare size={16} />} title={`Task output · ${taskOutputId.slice(0, 8)}`} />{taskOutput.length ? <pre className="diff-output">{taskOutput.map((event) => `${event.type}: ${String(event.payload.output ?? event.payload.message ?? event.payload.status ?? '')}`).join('\n')}</pre> : <div className="empty-activity">No output events were recorded for this task.</div>}</section>}
            {workspaceInspection && <section className="panel task-output-panel"><PanelHeader icon={<FileCode2 size={16} />} title={`Worktree changes · ${workspaceInspection.taskId.slice(0, 8)}`} /><p className="panel-description">{workspaceInspection.files.length ? workspaceInspection.files.join(' · ') : 'No changed files'}</p><pre className="diff-output">{workspaceInspection.diff || 'No diff available.'}</pre></section>}
            <section className="panel"><PanelHeader icon={<GitBranch size={16} />} title="Workspace conflicts" action={<span className="count-label">{coordination.conflicts.length} records</span>} />{coordination.conflicts.length ? <div className="coordination-record-list">{coordination.conflicts.slice(0, 12).map((item, index) => <div className="coordination-record conflict-record" key={String(item.id ?? index)}><strong>{String(item.kind ?? 'conflict').replaceAll('-', ' ')}</strong><span>{String(item.summary ?? '')}</span><small>{String(item.created_at ?? '')}{item.resolved_at ? ' · acknowledged' : ' · needs review'}</small>{!item.resolved_at && <button className="button button-secondary" onClick={() => void acknowledgeConflict(String(item.id))} disabled={busy === `acknowledge-${String(item.id)}`}>Acknowledge review</button>}</div>)}</div> : <div className="empty-activity">No workspace conflicts have been recorded.</div>}</section>
            <section className="panel"><PanelHeader icon={<FileCode2 size={16} />} title="Detected changes" action={<span className="count-label">{coordination.changes.length} records</span>} />{coordination.changes.length ? <div className="coordination-record-list">{coordination.changes.slice(0, 16).map((item, index) => <div className="coordination-record" key={String(item.id ?? index)}><code>{String(item.path ?? '')}</code><span>{String(item.change_type ?? '')} · {String(item.source ?? '')}</span><small>{String(item.detected_at ?? '')}</small></div>)}</div> : <div className="empty-activity">Start filesystem monitoring from the Dashboard to record changes.</div>}</section>
            <section className="panel"><PanelHeader icon={<Activity size={16} />} title="Live agent activity" action={<span className="live-label"><span className={streamOnline ? 'status-dot online' : 'status-dot'} />{streamOnline ? 'LIVE' : 'DISCONNECTED'}</span>} />{events.length ? <div className="activity-list">{events.slice(0, 8).map((event) => <ActivityRow key={event.id} event={event} />)}</div> : <div className="empty-activity">Agent and project events appear here.</div>}</section>
            <section className="panel supervisor-observation"><PanelHeader icon={<Sparkles size={16} />} title="Supervisor observation" action={<button className="button button-secondary" onClick={() => void requestSupervisorObservation()} disabled={busy === 'supervisor-observation'}>{busy === 'supervisor-observation' ? 'Asking Gemma' : 'Summarize progress'}</button>} />{supervisorObservation ? <div className="supervisor-observation-copy"><strong>{supervisorObservation.summary}</strong><p>{supervisorObservation.recommendation}</p>{supervisorObservation.findings.map((finding, index) => <span key={index}>• {finding}</span>)}</div> : <div className="empty-activity">Gemma 3 1B can produce a structured summary when Ollama is available. It cannot start tasks or execute commands.</div>}</section>
          </div>
        </div>}

        {section === 'supervisor' && <div className="supervisor-layout">
          <section className="panel supervisor-request"><PanelHeader icon={<Sparkles size={16} />} title="Autonomous run" action={<span className={`connection-badge ${health?.modelAvailable ? 'good' : 'muted'}`}><span className="status-dot" />{supervisorStatus?.emergencyStopped ? 'EMERGENCY STOP' : health?.modelAvailable ? 'GEMMA READY' : 'GEMMA OFFLINE'}</span>} />
            {!activeProject ? <div className="empty-activity">Select a project before starting an autonomous run.</div> : <form className="supervisor-form" onSubmit={(event) => void startSupervisorRun(event)}>
              <label htmlFor="supervisor-objective">High-level request</label>
              <textarea id="supervisor-objective" value={objective} onChange={(event) => setObjective(event.target.value)} rows={4} maxLength={10000} required placeholder="Describe the feature or change you want implemented." />
              <div className="supervisor-form-row"><div><label htmlFor="supervisor-mode">Autonomy mode</label><select id="supervisor-mode" value={runMode} onChange={(event) => setRunMode(event.target.value as SupervisorMode)}><option value="semi-autonomous">Semi-autonomous (recommended)</option><option value="manual">Manual (approve every step)</option><option value="autonomous">Autonomous</option></select></div><div className="form-hint">Project: <code>{activeProject.name}</code><br />Model: {settings.model} · {assignableAgents.length} ready agent(s)</div></div>
              <div className="supervisor-form-row supervisor-policy-row"><div><label htmlFor="collaboration-policy">Collaboration policy</label><select id="collaboration-policy" value={collaborationPolicy} onChange={(event) => setCollaborationPolicy(event.target.value as CollaborationPolicy)}><option value="ALL_AVAILABLE">All available agents</option><option value="BALANCED">Balanced workload</option><option value="SINGLE_AGENT">Single agent</option></select></div><div><label htmlFor="supervisor-concurrency">Maximum concurrency</label><select id="supervisor-concurrency" value={maxConcurrency} onChange={(event) => setMaxConcurrency(Number(event.target.value))}>{Array.from({ length: Math.max(1, supervisorStatus?.limits.maxConcurrency ?? coordination.maxConcurrency ?? 2) }, (_, index) => index + 1).map((limit) => <option value={limit} key={limit}>{limit}{limit === 1 ? ' · sequential' : ''}</option>)}</select></div>{collaborationPolicy === 'SINGLE_AGENT' && <div><label htmlFor="single-agent">Coding agent</label><select id="single-agent" value={selectedAgentId} onChange={(event) => setSelectedAgentId(event.target.value)} required><option value="">Select a ready agent</option>{assignableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></div>}</div>
              {runMode === 'autonomous' && <label className="checkbox-row"><input type="checkbox" checked={autonomousApproved} onChange={(event) => setAutonomousApproved(event.target.checked)} /><span>I explicitly authorize unattended planning, delegation and integration inside this project only.</span></label>}
              <button className="button button-primary" type="submit" disabled={!objective.trim() || !assignableAgents.length || (collaborationPolicy === 'SINGLE_AGENT' && !selectedAgentId) || (runMode === 'autonomous' && !autonomousApproved) || supervisorStatus?.emergencyStopped || busy === 'supervisor-run-start'}>{busy === 'supervisor-run-start' ? 'Planning' : 'Start supervisor run'}</button>
            </form>}
            <div className="supervisor-controls"><button className="button button-secondary" onClick={() => void changeEmergencyStop(true)} disabled={supervisorStatus?.emergencyStopped || busy === 'emergency-stop'}>Emergency stop</button><button className="button button-secondary" onClick={() => void changeEmergencyStop(false)} disabled={!supervisorStatus?.emergencyStopped || busy === 'emergency-clear'}>Clear stop</button>{supervisorStatus && <span className="form-hint">Limits: {supervisorStatus.limits.maxCorrections} corrections · {supervisorStatus.limits.maxReassignments} reassignments · {supervisorStatus.limits.maxRetries} retries · {Math.round((supervisorStatus.limits.runTimeoutMs ?? 1800000) / 60000)} min timeout</span>}</div>
          </section>
          <section className="panel supervisor-history"><PanelHeader icon={<Clock3 size={16} />} title="Run history" action={<span className="count-label">{runs.length} runs</span>} />{runs.length === 0 ? <div className="empty-activity">Runs will appear after a request is submitted.</div> : <div className="supervisor-run-list">{runs.map((run) => <button className={`supervisor-run-row ${selectedRunId === run.id ? 'selected' : ''}`} key={run.id} onClick={() => void openRun(run.id)}><span className={`state-tag ${run.state.toLowerCase()}`}>{run.state.replaceAll('_', ' ')}</span><span className="supervisor-run-copy"><strong>{run.objective.slice(0, 90)}</strong><small>{run.mode} · {run.plan_source ?? 'no plan'} · {formatTime(run.created_at)}</small></span></button>)}</div>}</section>
          {runDetail && <section className="panel supervisor-detail"><PanelHeader icon={<Activity size={16} />} title={`Run ${runDetail.id.slice(0, 8)}`} action={<span className={`state-tag ${runDetail.state.toLowerCase()}`}>{runDetail.state.replaceAll('_', ' ')}</span>} />
            <div className="supervisor-detail-actions"><button className="button button-primary" onClick={() => void actOnRun(runDetail.id, 'approve')} disabled={runDetail.state !== 'AWAITING_APPROVAL' || busy.startsWith('run-approve')}>Approve step</button><button className="button button-secondary" onClick={() => void actOnRun(runDetail.id, 'pause')} disabled={['COMPLETED', 'FAILED', 'CANCELLED', 'PAUSED'].includes(runDetail.state)}>Pause</button><button className="button button-secondary" onClick={() => void actOnRun(runDetail.id, 'resume')} disabled={runDetail.state !== 'PAUSED'}>Resume</button><button className="button button-danger" onClick={() => void actOnRun(runDetail.id, 'cancel')} disabled={['COMPLETED', 'FAILED', 'CANCELLED'].includes(runDetail.state)}>Cancel</button></div>
            {runDetail.error && <div className="opencode-error">{runDetail.error}</div>}
            <div className="supervisor-record"><strong>Collaboration: {runDetail.collaborationPolicy} · concurrency {runDetail.maxConcurrency}</strong><span>Eligible: {runDetail.eligibleAgents?.join(', ') || 'none'} · participated: {Array.isArray(runDetail.report?.participatingAgents) ? (runDetail.report?.participatingAgents as string[]).join(', ') : 'pending'}</span>{runDetail.excludedAgents?.map((item, index) => <small key={`excluded-${index}`}>Excluded {item.id ?? 'parallel execution'}: {item.reason}</small>)}</div>
            <div className="supervisor-agent-grid">{runDetail.eligibleAgents?.map((agentId) => { const descriptor = agents.find((agent) => agent.id === agentId); const assigned = runDetail.executionTasks?.filter((task) => task.assigned_agent_id === agentId) ?? []; return <div className="supervisor-agent-card" key={agentId}><strong>{descriptor?.name ?? agentId}</strong><span>{descriptor?.available && descriptor.supportLevel === 'supported' ? 'Ready' : 'Unavailable'} · {assigned.length} run task(s)</span><small>{assigned.filter((task) => ['running', 'in_progress'].includes(task.status)).length} active · {assigned.filter((task) => task.status === 'completed').length} completed · {assigned.filter((task) => ['queued', 'waiting'].includes(task.status)).length} pending</small></div>; })}</div>
            <div className="supervisor-record"><strong>Execution: {runDetail.executionTasks?.filter((task) => ['running', 'in_progress'].includes(task.status)).length ?? 0} running · {runDetail.executionTasks?.filter((task) => task.status === 'queued').length ?? 0} ready · {runDetail.executionTasks?.filter((task) => task.status === 'waiting').length ?? 0} waiting for dependency · limit {runDetail.maxConcurrency}</strong><span>Start and completion times come from backend task records.</span></div>
            <div className="coordination-record-list">{(runDetail.executionTasks ?? []).map((task) => <div className="coordination-record" key={task.id}><strong>{String(task.title).slice(0, 80)}</strong><span>{String(task.assigned_agent_id ?? 'unassigned')} · {String(task.status)}{task.status === 'waiting' ? ' · waiting for dependency' : ''}{task.status === 'queued' && (runDetail.executionTasks?.filter((item) => ['running', 'in_progress'].includes(item.status)).length ?? 0) >= runDetail.maxConcurrency ? ' · resource limited' : ''}</span><small>{String(task.started_at ?? 'not started')} → {String(task.completed_at ?? 'running')}</small></div>)}</div>
            <div className="supervisor-grid">
              <div><h3>Plan ({runDetail.plan.length})</h3>{runDetail.plan.length === 0 ? <div className="empty-activity">No plan was generated.</div> : runDetail.plan.map((task, index) => <div className="supervisor-plan-task" key={index}><strong>{index + 1}. {task.title}</strong><span>{task.description}</span><small>Agent: {task.agentId} · depends on: {task.dependencies.length ? task.dependencies.join(', ') : 'none'} · review: {task.reviewRequired ? 'yes' : 'no'}</small><small>Acceptance: {task.acceptanceCriteria}</small></div>)}</div>
              <div><h3>Decisions</h3>{runDetail.decisions?.length ? runDetail.decisions.map((decision, index) => <div className="supervisor-record" key={index}><strong>{String(decision.action)} {Number(decision.accepted) === 1 ? '✓' : '✕'}</strong><span>{String(decision.summary)}</span><small>{String(decision.timestamp)}</small></div>) : <div className="empty-activity">No decisions recorded.</div>}</div>
              <div><h3>Verification</h3><div className="supervisor-verify"><span>Reviews: {runDetail.reviews?.length ?? 0}</span><span>Tests: {runDetail.tests?.length ?? 0}</span><span>Corrections: {runDetail.counters?.corrections ?? 0}</span><span>Reassignments: {runDetail.counters?.reassignments ?? 0}</span><span>Retries: {runDetail.counters?.retries ?? 0}</span></div>{runDetail.reviews?.map((review, index) => <div className="supervisor-record" key={`review-${index}`}><strong>Review · {String(review.verdict)}</strong><span>{String(review.task_id).slice(0, 8)} by {String(review.reviewer_agent_id)}</span></div>)}{runDetail.tests?.map((test, index) => <div className="supervisor-record" key={`test-${index}`}><strong>{Number(test.passed) === 1 ? 'Test passed' : Number(test.skipped) === 1 ? 'Test skipped' : 'Test failed'}</strong><span>{String(test.command)} · exit {String(test.exit_code ?? 'n/a')}</span></div>)}{coordination.conflicts.filter((conflict) => !conflict.resolved_at).slice(0, 3).map((conflict, index) => <div className="supervisor-record conflict-record" key={`conflict-${index}`}><strong>Unresolved conflict</strong><span>{String(conflict.summary)}</span></div>)}<div className="supervisor-record"><strong>Integration</strong><span>{String(runDetail.report?.integration ?? 'Not attempted')}</span></div></div>
              <div><h3>Final report</h3>{runDetail.report ? <div className="supervisor-report"><strong>Status: {String(runDetail.report.status)}</strong><span>Tests: {String(runDetail.report.tests)}</span>{Array.isArray(runDetail.report.implemented) && (runDetail.report.implemented as unknown[]).map((item, index) => <span key={index}>• {String(item)}</span>)}{Array.isArray(runDetail.report.unverified) && (runDetail.report.unverified as unknown[]).map((item, index) => <span key={index}>Unverified: {String(item)}</span>)}{Array.isArray(runDetail.report.reasons) && (runDetail.report.reasons as unknown[]).map((item, index) => <span key={index}>Blocker: {String(item)}</span>)}</div> : <div className="empty-activity">No final report yet.</div>}</div>
            </div>
            <div className="supervisor-live"><h3>Live agent activity</h3>{events.filter((event) => ['AGENT_OUTPUT', 'AGENT_ERROR', 'TASK_UPDATED', 'TASK_COMPLETED', 'TASK_FAILED', 'COLLABORATION_MESSAGE'].includes(event.type)).slice(0, 8).map((event) => <ActivityRow key={event.id} event={event} />)}</div>
          </section>}
        </div>}

        {section === 'activity' && <section className="panel full-panel"><PanelHeader icon={<Activity size={16} />} title="Workspace event stream" action={<span className="live-label"><span className={streamOnline ? 'status-dot online' : 'status-dot'} />{streamOnline ? 'LIVE' : 'DISCONNECTED'}</span>} /><p className="panel-description">Events are persisted locally and delivered over the backend WebSocket.</p>{events.length === 0 ? <div className="empty-state"><Activity size={22} /><strong>No activity yet</strong><span>Project, agent, and monitoring events will appear here.</span></div> : <div className="full-activity-list">{events.map((event) => <ActivityRow key={event.id} event={event} expanded />)}</div>}</section>}

        {section === 'settings' && <div className="settings-layout"><section className="panel form-panel"><PanelHeader icon={<Sparkles size={16} />} title="Supervisor runtime" /><p className="panel-description">Configure the local Ollama connection used for basic structured prompts.</p><form className="project-form" onSubmit={(event) => void saveSupervisor(event)}><label htmlFor="ollama-endpoint">Ollama endpoint</label><input id="ollama-endpoint" type="url" value={settingsDraft.endpoint} onChange={(event) => { settingsDirty.current = true; setSettingsDraft({ ...settingsDraft, endpoint: event.target.value }); }} required /><div className="form-hint">The backend accesses this endpoint; no credential is sent to the frontend.</div><label htmlFor="ollama-model">Model identifier</label><input id="ollama-model" value={settingsDraft.model} onChange={(event) => { settingsDirty.current = true; setSettingsDraft({ ...settingsDraft, model: event.target.value }); }} required /><button className="button button-primary" type="submit" disabled={busy === 'save-settings'}><Check size={15} />Save and test</button></form><div className="health-summary"><span className={`status-dot ${health?.available ? 'online' : ''}`} /><strong>{health?.available ? health.modelAvailable ? 'Ollama model is ready' : 'Ollama is online, model unavailable' : 'Ollama is unavailable'}</strong><span>{health?.message ?? 'Connection has not been checked.'}</span><button className="button button-secondary" onClick={() => void testSupervisor()}><Wifi size={14} />Test connection</button></div></section><section className="panel supervisor-chat"><PanelHeader icon={<MessageSquareText size={16} />} title="Supervisor interaction" /><p className="panel-description">Basic Ollama chat only. Planning and autonomous orchestration operations remain future work.</p><form className="chat-form" onSubmit={(event) => void sendMessage(event)}><label htmlFor="supervisor-message">Message Gemma</label><textarea id="supervisor-message" value={chatInput} onChange={(event) => setChatInput(event.target.value)} maxLength={20000} rows={4} placeholder="Ask a simple question about your development work" required /><button className="button button-primary" type="submit" disabled={busy === 'chat'}><MessageSquareText size={15} />{busy === 'chat' ? 'Waiting for Ollama' : 'Send message'}</button></form>{chatResponse && <div className="chat-response"><div className="response-heading"><Sparkles size={14} />Gemma response</div><p>{chatResponse}</p></div>}</section><section className="panel settings-note"><PanelHeader icon={<SlidersHorizontal size={16} />} title="Workspace information" /><div className="info-row"><span>Backend address</span><code>127.0.0.1:4317</code></div><div className="info-row"><span>Database</span><code>~/.dualforge/dualforge.sqlite</code></div><div className="info-row"><span>Agent execution</span><strong>Registered adapters only</strong></div><div className="info-row"><span>Phase status</span><strong>Foundation · Phase 1</strong></div></section></div>}
      </div>
      <footer className="statusbar"><span><span className={`status-dot ${backendOnline ? 'online' : ''}`} />Backend {backendOnline ? 'connected' : 'disconnected'}</span><span><GitBranch size={12} />{activeProject ? git?.branch ?? 'Git not checked' : 'No active project'}</span><span><Gauge size={12} />{agents.filter((agent) => agent.connectionStatus === 'connected').length} agents connected</span><span className="statusbar-end"><ArrowDownToLine size={12} />Local-only data</span></footer>
    </main>
  </div>;
}

function OpenCodePanel({ status, instruction, history, busy, onInstruction, onRefresh, onConnect, onDisconnect, onStartSession, onSubmit, onCancel, onHistory }: {
  status: OpenCodeStatus | null;
  instruction: string;
  history: unknown[];
  busy: string;
  onInstruction: (value: string) => void;
  onRefresh: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onStartSession: () => void;
  onSubmit: (event: React.FormEvent) => void;
  onCancel: () => void;
  onHistory: () => void;
}) {
  const running = status?.session?.status === 'running';
  const connected = status?.connectionStatus === 'connected';
  const state = !status ? 'Checking' : !status.installed ? 'Not installed' : status.connectionStatus === 'error' ? 'Failed' : connected ? running ? 'Running' : 'Idle' : 'Detected · disconnected';
  const stateClass = running ? 'state-running' : connected ? 'state-connected' : status?.connectionStatus === 'error' ? 'state-failed' : '';
  return <section className="panel opencode-panel">
    <PanelHeader icon={<Bot size={16} />} title="OpenCode" action={<button className="icon-button" onClick={onRefresh} aria-label="Refresh OpenCode status"><RefreshCw size={14} /></button>} />
    <div className="opencode-summary">
      <span className={`opencode-state ${stateClass}`}><span className={`status-dot ${connected ? 'online' : ''}`} />{state}</span>
      <span className="opencode-version">{status?.version ? `v${status.version}` : 'Version unknown'}</span>
    </div>
    <div className="opencode-details">
      <div><span>Executable</span><code title={status?.executablePath ?? ''}>{status?.executablePath ?? 'Not found'}</code></div>
      <div><span>Default model</span><strong>{status?.model ?? 'opencode/beam-free'}</strong></div>
      <div><span>Owned process</span><strong>{status?.process.running ? `Running · PID ${status.process.pid ?? 'unknown'}` : 'Stopped'}</strong></div>
      <div><span>Server endpoint</span><code>{status?.process.endpoint ?? 'Not started'}</code></div>
      <div><span>Active project</span><strong>{status?.project?.name ?? 'No project selected'}</strong></div>
      <div><span>Active session</span><code>{status?.session?.openCodeSessionId ?? 'None'}</code></div>
      <div><span>Current task</span><strong>{status?.session?.taskId ?? 'None'}</strong></div>
    </div>
    {status?.error && <div className="opencode-error" role="status">{status.error}</div>}
    <div className="opencode-controls">
      {!connected ? <button className="button button-primary" onClick={onConnect} disabled={!status?.installed || busy === 'opencode-connect'}><Wifi size={14} />{busy === 'opencode-connect' ? 'Connecting' : 'Connect OpenCode'}</button> : <button className="button button-secondary" onClick={onDisconnect} disabled={busy === 'opencode-disconnect'}><WifiOff size={14} />Disconnect</button>}
      {connected && !status?.session && <button className="button button-secondary" onClick={onStartSession} disabled={!status?.project || busy === 'opencode-session'}><Plus size={14} />Start session</button>}
      {connected && status?.session && <button className="button button-secondary" onClick={onHistory} disabled={busy === 'opencode-history'}><Clock3 size={14} />Session history</button>}
      {running && <button className="button button-danger" onClick={onCancel} disabled={busy === 'opencode-cancel'}><X size={14} />Stop task</button>}
    </div>
    <form className="opencode-task-form" onSubmit={onSubmit}>
      <label htmlFor="opencode-instruction">Send a task to OpenCode</label>
      <textarea id="opencode-instruction" value={instruction} onChange={(event) => onInstruction(event.target.value)} maxLength={20000} rows={3} placeholder={status?.project ? `Ask OpenCode to work in ${status.project.name}` : 'Select a project before submitting a task'} required disabled={!status?.project || !connected || running} />
      <button className="button button-primary" type="submit" disabled={!status?.project || !connected || running || busy === 'opencode-task' || !instruction.trim()}><MessageSquareText size={14} />{busy === 'opencode-task' ? 'Submitting task' : running ? 'Task running' : 'Submit task'}</button>
    </form>
    <div className="opencode-output" aria-live="polite"><div className="output-heading"><TerminalSquare size={13} />Live output</div>{status?.session?.lastOutput ? <pre>{status.session.lastOutput}</pre> : <p>OpenCode output will appear here when the selected session emits text.</p>}</div>
    {history.length > 0 && <div className="opencode-history"><strong>Session messages</strong>{history.slice(-8).map((entry, index) => <pre key={index}>{JSON.stringify(entry, null, 2)}</pre>)}</div>}
  </section>;
}

function AntigravityPanel({ status, instruction, draft, busy, events,   onInstruction, onDraft, onEdit, onRefresh, onConnect, onDisconnect, onSave, onSubmit, onCancel }: {
  status: AntigravityStatus | null;
  instruction: string;
  draft: { model: string; timeoutMs: number; enabled: boolean };
  busy: string;
  events: AppEvent[];
  onInstruction: (value: string) => void;
  onDraft: (value: { model: string; timeoutMs: number; enabled: boolean }) => void;
  onEdit: () => void;
  onRefresh: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onSave: (event: React.FormEvent) => void;
  onSubmit: (event: React.FormEvent) => void;
  onCancel: (sessionId: string) => void;
}) {
  const connected = status?.connectionStatus === 'connected';
  const running = Boolean(status?.currentTask) || (status?.activeTaskCount ?? 0) > 0;
  const state = !status ? 'Checking' : !status.installed ? 'Not installed' : !status.enabled ? 'Disabled' : connected ? running ? 'Running' : 'Connected' : status.authenticated ? 'Detected · disconnected' : 'Authentication required';
  const activity = events.filter((event) => (event.payload as Record<string, unknown>).agentId === 'antigravity').slice(0, 4);
  return <section className="panel opencode-panel">
    <PanelHeader icon={<Bot size={16} />} title="Antigravity CLI" action={<button className="icon-button" onClick={onRefresh} aria-label="Refresh Antigravity status"><RefreshCw size={14} /></button>} />
    <div className="opencode-summary">
      <span className={`opencode-state ${running ? 'state-running' : connected ? 'state-connected' : ''}`}><span className={`status-dot ${connected ? 'online' : ''}`} />{state}</span>
      <span className="opencode-version">{status?.version ? `v${status.version}` : 'Version unknown'}</span>
    </div>
    <div className="opencode-details">
      <div><span>Executable</span><code title={status?.executablePath ?? ''}>{status?.executablePath ?? 'Not found'}</code></div>
      <div><span>Authentication</span><strong>{status?.authenticated ? 'Ready' : status?.installed ? 'Required · run agy once to sign in' : 'Not checked'}</strong></div>
      <div><span>Selected model</span><strong>{status?.model ?? 'Not configured'}</strong></div>
      <div><span>Capabilities</span><strong>{status?.capabilities.supported.join(', ') || 'None'}</strong></div>
      <div><span>Active project</span><strong>{status?.activeProject?.name ?? 'No project selected'}</strong></div>
      <div><span>Current task</span><strong>{status?.currentTask?.title ?? 'None'}</strong></div>
      <div><span>Active tasks</span><strong>{status?.activeTaskCount ?? 0}</strong></div>
      <div><span>Last activity</span><strong>{status?.lastActivityAt ? formatTime(status.lastActivityAt) : 'No activity'}</strong></div>
    </div>
    {status?.error && <div className="opencode-error" role="status">{status.error}</div>}
    <div className="opencode-controls">
      {!connected ? <button className="button button-primary" onClick={onConnect} disabled={!status?.installed || !status.enabled || busy === 'antigravity-connect'}><Wifi size={14} />{busy === 'antigravity-connect' ? 'Connecting' : 'Connect Antigravity'}</button> : <button className="button button-secondary" onClick={onDisconnect} disabled={busy === 'antigravity-disconnect'}><WifiOff size={14} />Disconnect</button>}
      {running && status?.currentTask?.session_id && <button className="button button-danger" onClick={() => onCancel(status.currentTask!.session_id!)} disabled={busy === 'antigravity-cancel'}><X size={14} />Stop task</button>}
    </div>
    <form className="opencode-task-form" onSubmit={onSave}>
      <label htmlFor="antigravity-model">Model</label>
      <select id="antigravity-model" value={draft.model} onChange={(event) => { onEdit(); onDraft({ ...draft, model: event.target.value }); }} disabled={(status?.models.length ?? 0) === 0}>
        {(status?.models.length ?? 0) === 0 ? <option value={draft.model}>{draft.model || 'No models reported'}</option> : status!.models.map((model) => <option key={model} value={model}>{model}</option>)}
      </select>
      <label htmlFor="antigravity-timeout">Task timeout (seconds)</label>
      <input id="antigravity-timeout" type="number" min={1} max={21600} value={Math.round(draft.timeoutMs / 1000)} onChange={(event) => { onEdit(); onDraft({ ...draft, timeoutMs: Math.max(1, Number(event.target.value) || 1) * 1000 }); }} />
      <label className="checkbox-row"><input type="checkbox" checked={draft.enabled} onChange={(event) => { onEdit(); onDraft({ ...draft, enabled: event.target.checked }); }} /><span>Enable Antigravity tasks</span></label>
      <button className="button button-secondary" type="submit" disabled={busy === 'antigravity-settings'}><Settings2 size={14} />Save configuration</button>
    </form>
    <form className="opencode-task-form" onSubmit={onSubmit}>
      <label htmlFor="antigravity-instruction">Send a task to Antigravity</label>
      <textarea id="antigravity-instruction" value={instruction} onChange={(event) => onInstruction(event.target.value)} maxLength={20000} rows={3} placeholder={status?.activeProject ? `Ask Antigravity to work in ${status.activeProject.name}` : 'Select a project before submitting a task'} required disabled={!status?.activeProject || !connected || !status.enabled || running} />
      <button className="button button-primary" type="submit" disabled={!status?.activeProject || !connected || !status.enabled || running || busy === 'antigravity-task' || !instruction.trim()}><MessageSquareText size={14} />{busy === 'antigravity-task' ? 'Submitting task' : running ? 'Task running' : 'Submit task'}</button>
    </form>
    <div className="opencode-output" aria-live="polite"><div className="output-heading"><TerminalSquare size={13} />Live activity</div>{activity.length ? activity.map((event) => <pre key={event.id}>{String((event.payload as Record<string, unknown>).output ?? (event.payload as Record<string, unknown>).message ?? event.type)}</pre>) : <p>Antigravity events will appear here when a task runs.</p>}</div>
  </section>;
}

function Metric({ icon, label, value, detail, tone }: { icon: React.ReactNode; label: string; value: string; detail: string; tone: string }) {
  return <div className="metric"><div className={`metric-icon ${tone}`}>{icon}</div><div className="metric-label">{label}</div><strong className="metric-value" title={value}>{value}</strong><span className="metric-detail">{detail}</span></div>;
}

function PanelHeader({ icon, title, action }: { icon: React.ReactNode; title: string; action?: React.ReactNode }) {
  return <div className="panel-header"><div className="panel-title-icon">{icon}</div><h2>{title}</h2>{action && <div className="panel-header-action">{action}</div>}</div>;
}

function AgentRow({ agent, busy, onAction }: { agent: AgentDescriptor; busy: string; onAction: (action: 'connect' | 'disconnect' | 'start') => void }) {
  const mock = agent.integrationType === 'mock';
  return <div className="agent-table-row"><div className="agent-name-cell"><span className="agent-logo small"><Bot size={15} /></span><span><strong>{agent.name}</strong><small>{agent.integrationType === 'mock' ? 'Mock · built in' : agent.integrationType}</small></span></div><div><span className={`table-status ${agent.detectionState === 'detected' ? 'detected' : ''}`}><span className="status-dot" />{agent.detectionState}</span></div><div><span className={`support-status ${agent.supportLevel}`}>{agent.supportLevel}</span></div><div className="capability-cell">{agent.capabilities.length ? agent.capabilities.slice(0, 2).join(', ') : 'None'}</div><div>{mock || agent.id === 'antigravity' ? agent.connectionStatus === 'connected' ? <button className="mini-button" onClick={() => onAction('disconnect')}>Disconnect</button> : <button className="mini-button" onClick={() => onAction('connect')} disabled={!agent.available || busy === `${agent.id}-connect`}>{busy === `${agent.id}-connect` ? 'Connecting' : 'Connect'}</button> : <span className="limited-note">{agent.id === 'opencode' ? 'OpenCode panel' : agent.supportLevel === 'limited' ? 'Limited' : 'Detection only'}</span>}</div></div>;
}

function StateTag({ state }: { state: string }) {
  return <span className={`state-tag ${state.replaceAll('_', '-')}`}><span className="status-dot" />{state.replaceAll('-', ' ')}</span>;
}

function ActivityRow({ event, expanded = false }: { event: AppEvent; expanded?: boolean }) {
  const icon = event.type.startsWith('AGENT') ? <Bot size={14} /> : event.type.startsWith('FILE') ? <FileCode2 size={14} /> : event.type.startsWith('GIT') ? <GitBranch size={14} /> : event.type.startsWith('SUPERVISOR') ? <Sparkles size={14} /> : <Activity size={14} />;
  return <div className={`activity-row ${expanded ? 'activity-row-expanded' : ''}`}><span className={`activity-icon ${event.type.startsWith('AGENT') ? 'purple' : event.type.startsWith('FILE') ? 'teal' : event.type.startsWith('SUPERVISOR') ? 'amber' : ''}`}>{icon}</span><div className="activity-copy"><strong>{eventLabel(event)}</strong>{expanded && <code>{JSON.stringify(event.payload)}</code>}<span>{event.type.replaceAll('_', ' ')}</span></div><time dateTime={event.timestamp}>{formatTime(event.timestamp)}</time></div>;
}
