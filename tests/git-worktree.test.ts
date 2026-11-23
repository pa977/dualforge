import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { GitWorktreeManager } from '../backend/src/services/git-worktree-manager';

const exec = promisify(execFile);

describe('Git worktree isolation', () => {
  it('creates an isolated task branch and preserves canonical dirty files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-worktree-'));
    const storage = path.join(root, 'managed-worktrees');
    const project = path.join(root, 'project');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(project));
    try {
      await exec('git', ['init', project]);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
      await writeFile(path.join(project, 'canonical-dirty.txt'), 'preserve me');
      const manager = new GitWorktreeManager(storage);
      expect(await manager.canIsolate(project)).toBe(true);
      const worktree = await manager.create('project-1', 'task-1', project);
      await writeFile(path.join(worktree.directory, 'agent-output.txt'), 'isolated');
      expect(await readFile(path.join(project, 'canonical-dirty.txt'), 'utf8')).toBe('preserve me');
      expect(await manager.changedFiles(worktree.directory)).toContain('agent-output.txt');
      const review = await manager.reviewArtifact(worktree.directory);
      expect(review.files).toContain('agent-output.txt');
      expect(review.diff).toContain('isolated');
      expect(worktree.branch).toBe('dualforge/task-1');
      expect(await readFile(path.join(worktree.directory, 'canonical-dirty.txt'), 'utf8').catch(() => '')).toBe('');
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30000);

  it('integrates reviewed worktree changes only when the canonical tree is clean', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dualforge-integration-'));
    const project = path.join(root, 'project');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(project));
    try {
      await exec('git', ['init', project]);
      await writeFile(path.join(project, 'tracked.txt'), 'base\n');
      await exec('git', ['-C', project, 'add', '.']);
      await exec('git', ['-C', project, '-c', 'user.name=DualForge Test', '-c', 'user.email=dualforge-test@example.invalid', 'commit', '-m', 'fixture']);
      const manager = new GitWorktreeManager(path.join(root, 'worktrees'));
      const worktree = await manager.create('project-2', 'task-2', project);
      await writeFile(path.join(worktree.directory, 'tracked.txt'), 'reviewed update\n');
      await writeFile(path.join(worktree.directory, 'new-file.txt'), 'new reviewed file\n');
      const result = await manager.integrate(worktree.directory, project);
      expect(result.files).toContain('tracked.txt');
      expect(result.files).toContain('new-file.txt');
      expect((await readFile(path.join(project, 'tracked.txt'), 'utf8')).replaceAll('\r\n', '\n')).toBe('reviewed update\n');
      expect((await readFile(path.join(project, 'new-file.txt'), 'utf8')).replaceAll('\r\n', '\n')).toBe('new reviewed file\n');
      const dirty = await manager.create('project-2', 'task-3', project);
      await writeFile(path.join(project, 'canonical-local.txt'), 'user data');
      await expect(manager.integrate(dirty.directory, project)).rejects.toThrow('uncommitted changes');
      expect(await readFile(path.join(project, 'canonical-local.txt'), 'utf8')).toBe('user data');
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30000);
});
