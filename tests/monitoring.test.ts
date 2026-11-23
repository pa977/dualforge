import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FilesystemMonitor, GitMonitor } from '@dualforge/monitoring';

const gitAvailable = process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux';

describe('GitMonitor', () => {
  it('emits a bounded status-change callback while watching a project', async () => {
    const monitor = new GitMonitor();
    const snapshots = [
      { branch: 'main', changes: [], conflicts: [] },
      { branch: 'main', changes: [' M alpha.ts'], conflicts: [] },
    ];
    vi.spyOn(monitor, 'status').mockImplementation(async () => snapshots.shift() ?? { branch: 'main', changes: [' M alpha.ts'], conflicts: [] });
    const observed = new Promise<{ branch: string; paths: string[] }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Git watch did not report a status change')), 5000);
      const stop = monitor.watch('C:/demo', (status, changedPaths) => {
        clearTimeout(timeout); stop(); resolve({ branch: status.branch, paths: changedPaths });
      }, 1000);
    });
    await expect(observed).resolves.toEqual({ branch: 'main', paths: ['alpha.ts'] });
  });

  it.skipIf(!gitAvailable)('inspects a local repository with fixed git arguments', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-git-'));
    try {
      const { spawnSync } = await import('node:child_process');
      const init = spawnSync('git', ['init', directory], { shell: false, windowsHide: true });
      if (init.status !== 0) return;
      await writeFile(path.join(directory, 'tracked.txt'), 'original\n');
      spawnSync('git', ['-C', directory, 'add', 'tracked.txt'], { shell: false, windowsHide: true });
      spawnSync('git', ['-C', directory, '-c', 'user.name=DualForge Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'initial'], { shell: false, windowsHide: true });
      await writeFile(path.join(directory, 'tracked.txt'), 'changed\n');
      const monitor = new GitMonitor();
      const status = await monitor.status(directory);
      expect(status.changes.join('\n')).toContain('tracked.txt');
      expect(await monitor.diff(directory)).toContain('changed');
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 20000);
});

describe('FilesystemMonitor', () => {
  it('reports file changes and stops cleanly', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-watch-'));
    const seen: string[] = [];
    const monitor = new FilesystemMonitor((event) => seen.push(`${event.type}:${event.path}`));
    try {
      await mkdir(path.join(directory, 'src'));
      await monitor.start('project-1', directory);
      const target = path.join(directory, 'src', 'created.txt');
      await writeFile(target, 'hello');
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(seen.some((event) => event.includes('FILE_CREATED:src'))).toBe(true);
      expect(await readFile(target, 'utf8')).toBe('hello');
    } finally { await monitor.stop(); await rm(directory, { recursive: true, force: true }); }
  });
});
