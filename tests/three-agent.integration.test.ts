import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AntigravityAdapter } from '@dualforge/agent-core/adapters/antigravity';
import { CodexAdapter } from '@dualforge/agent-core/adapters/codex';
import { OpenCodeAdapter } from '@dualforge/agent-core/adapters/opencode';
import { GitWorktreeManager } from '../backend/src/services/git-worktree-manager.js';

const exec = promisify(execFile);
const modelValue = process.env.OPENCODE_MODEL ?? '';
const slash = modelValue.indexOf('/');
const model = slash > 0 ? { providerID: modelValue.slice(0, slash), modelID: modelValue.slice(slash + 1) } : null;
const enabled = process.env.DUALFORGE_THREE_AGENT_TEST === '1' && Boolean(model);

describe.skipIf(!enabled)('real three-agent concurrent execution', () => {
  it('runs OpenCode, Codex and Antigravity in isolated worktrees with overlapping intervals', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-three-agent-'));
    const project = path.join(root, 'project');
    await mkdir(project);
    await writeFile(path.join(project, 'README.md'), '# Three agent fixture\n');
    const manager = new GitWorktreeManager(path.join(root, 'worktrees'));
    const intervals: Record<string, { start: number; end: number }> = {};
    const outputs: Record<string, string[]> = { opencode: [], codex: [], antigravity: [] };
    const codex = new CodexAdapter({ emit: async (type, payload) => {
      if (type === 'AGENT_OUTPUT') outputs.codex!.push(String(payload.output ?? ''));
      if (type === 'TASK_UPDATED' && payload.status === 'completed') finish('codex');
    } });
    const openCode = new OpenCodeAdapter({ model: model!, emit: async () => undefined, completeTask: async (taskId) => { if (taskId === 'opencode-three') finish('opencode'); } });
    const antigravity = new AntigravityAdapter({ emit: async (type, payload) => {
      if (type === 'AGENT_OUTPUT') outputs.antigravity!.push(String(payload.output ?? ''));
      if (type === 'TASK_UPDATED' && payload.status === 'completed') finish('antigravity');
    } });
    const resolvers = new Map<string, () => void>();
    const pending = ['opencode', 'codex', 'antigravity'].map((id) => new Promise<void>((resolve) => {
      resolvers.set(id, resolve);
    }));
    function finish(id: string): void {
      const entry = intervals[id];
      if (entry) intervals[id] = { start: entry.start, end: Date.now() };
      resolvers.get(id)?.();
    }
    try {
      await exec('git', ['init', project]);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'add', 'README.md']);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'commit', '-m', 'fixture']);
      await Promise.all([codex.connect(), openCode.connect(), antigravity.connect()]);
      const worktrees = Object.fromEntries(await Promise.all(['opencode', 'codex', 'antigravity'].map(async (id) => [id, await manager.create('three-agent-project', `${id}-three`, project)])));
      const codexSession = await codex.createSession('three-agent-project', worktrees.codex!.directory);
      const antigravitySession = await antigravity.createSession('three-agent-project', worktrees.antigravity!.directory);
      const openCodeSession = await openCode.createSession({ id: 'three-agent-project', directory: worktrees.opencode!.directory }, 'Three-agent OpenCode task', 'opencode-three');
      for (const id of ['opencode', 'codex', 'antigravity']) intervals[id] = { start: Date.now(), end: Number.MAX_SAFE_INTEGER };
      await Promise.all([
        openCode.submitTask(openCodeSession!.id, 'three-agent-project', 'opencode-three', worktrees.opencode!.directory, 'Create opencode-three-proof.txt containing "three opencode ok". Reply briefly.'),
        codex.submitTask(codexSession.id, 'codex-three', 'three-agent-project', 'Create codex-three-proof.txt containing "three codex ok". Reply briefly.'),
        antigravity.submitTask(antigravitySession.id, 'antigravity-three', 'three-agent-project', 'Create antigravity-three-proof.txt containing "three antigravity ok". Reply briefly.'),
      ]);
      await Promise.race([Promise.all(pending), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('three-agent timeout')), 240000))]);
      for (const [id, file] of [['opencode', 'opencode-three-proof.txt'], ['codex', 'codex-three-proof.txt'], ['antigravity', 'antigravity-three-proof.txt']] as const) {
        expect(await readFile(path.join(worktrees[id]!.directory, file), 'utf8')).toContain(`three ${id} ok`);
        expect(await manager.changedFiles(worktrees[id]!.directory)).toContain(file);
      }
      expect(outputs.antigravity!.join('').length).toBeGreaterThan(0);
      expect(Math.max(...Object.values(intervals).map((entry) => entry.start))).toBeLessThan(Math.min(...Object.values(intervals).map((entry) => entry.end)));
    } finally {
      await Promise.allSettled([openCode.stop(), codex.disconnect(), antigravity.disconnect()]);
      await rm(root, { recursive: true, force: true });
    }
  }, 300000);

  it('runs a real cross-agent review of Antigravity work by Codex', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-antigravity-review-'));
    const project = path.join(root, 'project');
    await mkdir(project);
    await writeFile(path.join(project, 'README.md'), '# Review fixture\n');
    const manager = new GitWorktreeManager(path.join(root, 'worktrees'));
    const antigravity = new AntigravityAdapter();
    const reviewOutput: string[] = [];
    const codex = new CodexAdapter({ emit: async (type, payload) => { if (type === 'AGENT_OUTPUT') reviewOutput.push(String(payload.output ?? '')); } });
    try {
      await exec('git', ['init', project]);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'add', 'README.md']);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'commit', '-m', 'fixture']);
      await Promise.all([antigravity.connect(), codex.connect()]);
      const worktree = await manager.create('review-project', 'agy-review', project);
      const implementation = await antigravity.createSession('review-project', worktree.directory);
      await antigravity.submitTask(implementation.id, 'agy-review-impl', 'review-project', 'Create calculator.py with a safe add(a,b) function that rejects non-numeric input. Reply briefly.');
      await waitFor(async () => (await manager.changedFiles(worktree.directory)).includes('calculator.py'), 120000);
      const diff = await manager.reviewArtifact(worktree.directory);
      expect(diff.files).toContain('calculator.py');
      const review = await codex.createSession('review-project', worktree.directory);
      await codex.submitTask(review.id, 'codex-review-agy', 'review-project', `Review the Antigravity implementation in calculator.py. Do not modify files. Report concrete defects and end with APPROVED or CHANGES_REQUIRED.\n\nChanged files:\n${diff.files.join('\n')}\n\nDiff:\n${diff.diff.slice(0, 6000)}`);
      await waitFor(async () => reviewOutput.join('').length > 0, 120000);
    } finally {
      await Promise.allSettled([antigravity.disconnect(), codex.disconnect()]);
      await rm(root, { recursive: true, force: true });
    }
  }, 300000);
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for real agent work');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
