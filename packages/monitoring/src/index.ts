import { spawn } from 'node:child_process';
import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import type { EventType } from '@dualforge/shared';

export interface MonitorEvent { type: EventType; path: string; }
export type MonitorListener = (event: MonitorEvent) => void;

export class FilesystemMonitor {
  private watcher: FSWatcher | null = null;
  constructor(private readonly listener: MonitorListener) {}

  async start(projectId: string, directory: string): Promise<void> {
    if (this.watcher) throw new Error('Filesystem monitor is already running');
    this.watcher = watch(directory, { ignoreInitial: true, ignored: /(^|[\\/])(\.git|node_modules|dist|target)([\\/]|$)/, awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 } });
    const emit = (type: EventType) => (filePath: string) => this.listener({ type, path: path.relative(directory, filePath) });
    this.watcher.on('add', emit('FILE_CREATED'));
    this.watcher.on('change', emit('FILE_MODIFIED'));
    this.watcher.on('unlink', emit('FILE_DELETED'));
    const watcher = this.watcher;
    await new Promise<void>((resolve, reject) => {
      watcher.once('error', reject);
      watcher.once('ready', () => {
        watcher.off('error', reject);
        watcher.on('error', (error) => console.error('Filesystem monitor failed', projectId, error));
        resolve();
      });
    });
  }

  async stop(): Promise<void> { await this.watcher?.close(); this.watcher = null; }
}

export interface GitStatus { branch: string; changes: string[]; conflicts: string[]; }

export class GitMonitor {
  watch(directory: string, onChange: (status: GitStatus, changedPaths: string[]) => void | Promise<void>, intervalMs = 3000) {
    let previous: string | null = null;
    let checking = false;
    let stopped = false;
    const poll = async () => {
      if (checking || stopped) return;
      checking = true;
      try {
        const status = await this.status(directory);
        if (stopped) return;
        const serialized = JSON.stringify(status);
        if (previous !== null && previous !== serialized) {
          const changedPaths = [...new Set(status.changes.map(gitPath).concat(parseRemovedPaths(previous, serialized)))].slice(0, 500);
          await onChange(status, changedPaths);
        }
        previous = serialized;
      } catch { /* Git may be unavailable or the project may not be a repository. */ }
      finally { checking = false; }
    };
    const ready = poll();
    const timer = setInterval(() => { void poll(); }, Math.max(1000, intervalMs));
    return Object.assign(() => { stopped = true; clearInterval(timer); }, { ready });
  }

  async status(directory: string): Promise<GitStatus> {
    const branch = await this.run(directory, ['branch', '--show-current']);
    const status = await this.run(directory, ['status', '--porcelain']);
    const changes = status.split(/\r?\n/).filter(Boolean);
    const conflicts = changes.filter((line) => /^(UU|AA|DD|AU|UA|DU|UD)\s/.test(line)).map(gitPath);
    return { branch: branch.trim() || 'detached', changes, conflicts };
  }

  async diff(directory: string): Promise<string> { return this.run(directory, ['diff', '--no-ext-diff', '--', '.']); }

  private run(directory: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', ['-C', directory, ...args], { shell: false, windowsHide: true, timeout: 10000 });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `git exited with code ${code}`)));
    });
  }
}

function gitPath(line: string): string {
  return line.length > 3 ? line.slice(3).replace(/^"|"$/g, '') : line;
}

function parseRemovedPaths(previous: string, current: string): string[] {
  try {
    const oldChanges = (JSON.parse(previous) as GitStatus).changes;
    const currentChanges = new Set((JSON.parse(current) as GitStatus).changes);
    return oldChanges.filter((line) => !currentChanges.has(line)).map(gitPath);
  } catch { return []; }
}
