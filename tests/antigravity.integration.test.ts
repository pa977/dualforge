import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AntigravityAdapter } from '@dualforge/agent-core/adapters/antigravity';
import { GitWorktreeManager } from '../backend/src/services/git-worktree-manager.js';

const exec = promisify(execFile);
const enabled = process.env.DUALFORGE_ANTIGRAVITY_TEST === '1';

describe.skipIf(!enabled)('real Antigravity CLI integration', () => {
  it('detects, authenticates, streams, writes files in an isolated worktree, and cancels', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-antigravity-live-'));
    const project = path.join(root, 'project');
    await mkdir(project);
    await writeFile(path.join(project, 'README.md'), '# Live Antigravity fixture\n');
    const manager = new GitWorktreeManager(path.join(root, 'worktrees'));
    const statuses: Array<{ taskId: string; status: string; message?: string }> = [];
    const outputs: string[] = [];
    const adapter = new AntigravityAdapter({
      timeoutMs: 180000,
      emit: async (type, payload) => {
        if (type === 'AGENT_OUTPUT') outputs.push(String(payload.output ?? ''));
        if (type === 'TASK_UPDATED') statuses.push({ taskId: String(payload.taskId), status: String(payload.status) });
        if (type === 'AGENT_ERROR') statuses.push({ taskId: String(payload.taskId), status: 'failed', message: String(payload.message ?? '') });
      },
    });
    try {
      await exec('git', ['init', project]);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'add', 'README.md']);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'commit', '-m', 'fixture']);
      const detection = await adapter.discover();
      expect(detection.detected).toBe(true);
      expect(detection.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(detection.authenticated).toBe(true);
      expect(adapter.getModels().length).toBeGreaterThan(0);
      await adapter.connect();

      const worktree = await manager.create('antigravity-live', 'agy-implementation', project);
      const session = await adapter.createSession('antigravity-live', worktree.directory);
      await adapter.submitTask(session.id, 'agy-implementation', 'antigravity-live', 'Create agy-proof.txt containing exactly "antigravity live ok". Reply briefly when done.');
      await waitFor(() => statuses.some((entry) => entry.taskId === 'agy-implementation' && ['completed', 'failed'].includes(entry.status)), 180000);
      expect(statuses.find((entry) => entry.taskId === 'agy-implementation')?.status).toBe('completed');
      expect(await readFile(path.join(worktree.directory, 'agy-proof.txt'), 'utf8')).toContain('antigravity live ok');
      await expect(readFile(path.join(project, 'agy-proof.txt'), 'utf8')).rejects.toThrow();
      expect(await manager.changedFiles(worktree.directory)).toContain('agy-proof.txt');
      expect(outputs.join('').length).toBeGreaterThan(0);

      const cancelSession = await adapter.createSession('antigravity-live', worktree.directory);
      await adapter.submitTask(cancelSession.id, 'agy-cancel', 'antigravity-live', 'Write a very long 5000 word essay into agy-cancel.txt. Keep working until you are told to stop.');
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await adapter.cancelSession(cancelSession.id);
      await waitFor(() => statuses.some((entry) => entry.taskId === 'agy-cancel' && ['cancelled', 'failed'].includes(entry.status)), 60000);
      expect(statuses.find((entry) => entry.taskId === 'agy-cancel')?.status).toBe('cancelled');
    } finally {
      await adapter.disconnect();
      await rm(root, { recursive: true, force: true });
    }
  }, 300000);

  it('lets real Gemma produce a validated plan that assigns Antigravity', async () => {
    const { OllamaSupervisor, validatePlan } = await import('@dualforge/supervisor');
    const supervisor = new OllamaSupervisor({ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'gemma3:1b' });
    const plan = await supervisor.createPlan(
      'Add a documented add(a, b) function to a small calculator module and verify it.',
      JSON.stringify({ files: ['calculator.py', 'test_calculator.py'], agents: ['antigravity: available/connected/supported auth=ready caps=task-submission'] }),
      ['antigravity'],
    );
    const tasks = validatePlan({ tasks: plan.tasks }, ['antigravity']);
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.every((task) => task.agentId === 'antigravity')).toBe(true);
    expect(tasks.every((task) => task.acceptanceCriteria.length > 0)).toBe(true);
  }, 120000);

});

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for Antigravity task status');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
