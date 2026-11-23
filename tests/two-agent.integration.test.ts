import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../packages/agent-core/src/adapters/codex/CodexAdapter';
import { OpenCodeAdapter } from '@dualforge/agent-core/adapters/opencode';
import { GitWorktreeManager } from '../backend/src/services/git-worktree-manager';

const exec = promisify(execFile);
const modelValue = process.env.OPENCODE_MODEL ?? '';
const slash = modelValue.indexOf('/');
const model = slash > 0 ? { providerID: modelValue.slice(0, slash), modelID: modelValue.slice(slash + 1) } : null;
const enabled = process.env.DUALFORGE_TWO_AGENT_TEST === '1' && Boolean(model);

describe.skipIf(!enabled)('real two-agent parallel execution', () => {
  it('runs OpenCode and Codex concurrently in separate Git worktrees', async () => {
    const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'dualforge-two-agent-'));
    const project = path.join(temporaryRoot, 'project');
    await mkdir(project);
    const manager = new GitWorktreeManager(path.join(temporaryRoot, 'worktrees'));
    const codexOutputs: string[] = [];
    const codexDone = deferred();
    const openCodeDone = deferred();
    const codex = new CodexAdapter({ emit: async (type, payload) => {
      if (type === 'AGENT_OUTPUT') codexOutputs.push(String(payload.output ?? ''));
      if (type === 'TASK_UPDATED' && payload.taskId === 'codex-parallel' && payload.status === 'completed') codexDone.resolve();
    } });
    const openCode = new OpenCodeAdapter({ model, completeTask: async (taskId) => { if (taskId === 'opencode-parallel') openCodeDone.resolve(); }, emit: async () => undefined });
    try {
      await exec('git', ['init', project]);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
      const codexWorktree = await manager.create('two-agent-project', 'codex-task', project);
      const openCodeWorktree = await manager.create('two-agent-project', 'opencode-task', project);
      await Promise.all([codex.connect(), openCode.connect()]);
      const codexSession = await codex.createSession('two-agent-project', codexWorktree.directory);
      const openCodeSession = await openCode.createSession({ id: 'two-agent-project', directory: openCodeWorktree.directory }, 'Parallel OpenCode task', 'opencode-parallel');
      const startedAt = Date.now();
      await Promise.all([
        codex.submitTask(codexSession.id, 'codex-parallel', 'two-agent-project', "Create codex-parallel-proof.txt containing exactly codex parallel ok. Reply briefly."),
        openCode.submitTask(openCodeSession!.id, 'two-agent-project', 'opencode-parallel', openCodeWorktree.directory, "Create opencode-parallel-proof.txt containing exactly opencode parallel ok. Reply briefly."),
      ]);
      expect(codex.activeTaskCount).toBe(1);
      expect(openCode.getSession(openCodeSession!.id)?.status).toBe('running');
      await Promise.all([codexDone.promise, openCodeDone.promise]);
      expect(Date.now() - startedAt).toBeLessThan(180000);
      expect(await readFile(path.join(codexWorktree.directory, 'codex-parallel-proof.txt'), 'utf8')).toContain('codex parallel ok');
      expect(await readFile(path.join(openCodeWorktree.directory, 'opencode-parallel-proof.txt'), 'utf8')).toContain('opencode parallel ok');
      expect(codexOutputs.length).toBeGreaterThan(0);
      expect(await manager.changedFiles(codexWorktree.directory)).toContain('codex-parallel-proof.txt');
      expect(await manager.changedFiles(openCodeWorktree.directory)).toContain('opencode-parallel-proof.txt');
    } finally {
      await Promise.allSettled([codex.disconnect(), openCode.stop()]);
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  }, 240000);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise: Promise.race([promise, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for the real agent task')), 200000))]), resolve };
}
