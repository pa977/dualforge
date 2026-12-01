import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ManagedWorktree { directory: string; branch: string; repository: string; }

export class GitWorktreeManager {
  constructor(private readonly storageDirectory: string) {}

  async canIsolate(projectDirectory: string): Promise<boolean> {
    try {
      const repository = await this.repositoryRoot(projectDirectory);
      const { stdout } = await execFileAsync('git', ['-C', repository, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true, timeout: 5000 });
      return stdout.trim() === 'true';
    } catch { return false; }
  }

  async create(projectId: string, taskId: string, projectDirectory: string): Promise<ManagedWorktree> {
    const repository = await this.repositoryRoot(projectDirectory);
    const safeProject = projectId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    const branch = `dualforge/${safeTask}`;
    const directory = path.resolve(this.storageDirectory, safeProject, safeTask);
    await mkdir(path.dirname(directory), { recursive: true });
    await execFileAsync('git', ['-C', repository, 'worktree', 'add', '-b', branch, directory, 'HEAD'], { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
    return { directory, branch, repository };
  }

  async changedFiles(directory: string): Promise<string[]> {
    const { stdout } = await execFileAsync('git', ['-C', directory, 'status', '--porcelain=v1', '--untracked-files=all'], { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
    return stdout.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3).trim()).filter(Boolean);
  }

  async reviewArtifact(directory: string): Promise<{ files: string[]; diff: string }> {
    const files = await this.changedFiles(directory);
    const { stdout } = await execFileAsync('git', ['-C', directory, 'diff', '--no-ext-diff', '--unified=3', 'HEAD'], { windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
    const { stdout: untrackedOutput } = await execFileAsync('git', ['-C', directory, 'ls-files', '--others', '--exclude-standard'], { windowsHide: true, timeout: 10000 });
    const untrackedFiles = untrackedOutput.split(/\r?\n/).filter(Boolean);
    const untracked: string[] = [];
    for (const file of untrackedFiles) {
      try {
        const content = await readFile(path.resolve(directory, file), 'utf8');
        untracked.push(content.includes('\0') ? `--- new file: ${file}\n(binary content omitted)` : `--- new file: ${file}\n${content.slice(0, 10000)}`);
      } catch { /* Binary or unreadable files remain listed in the artifact. */ }
    }
    return { files, diff: `${stdout}\n${untracked.join('\n')}`.slice(0, 30000) };
  }

  async integrate(directory: string, repositoryDirectory: string, allowOwnedChanges = false): Promise<{ files: string[]; targetBranch: string }> {
    const repository = await this.repositoryRoot(repositoryDirectory);
    const { stdout: status } = await execFileAsync('git', ['-C', repository, 'status', '--porcelain=v1', '--untracked-files=all'], { windowsHide: true, timeout: 10000 });
    if (status.trim() && !allowOwnedChanges) throw new Error('The canonical project has uncommitted changes. Commit or move them before integration.');
    const { stdout: targetBranch } = await execFileAsync('git', ['-C', repository, 'branch', '--show-current'], { windowsHide: true, timeout: 5000 });
    const { stdout: sourceBranch } = await execFileAsync('git', ['-C', directory, 'branch', '--show-current'], { windowsHide: true, timeout: 5000 });
    if (!sourceBranch.trim()) throw new Error('The task worktree is detached from its task branch');
    await execFileAsync('git', ['-C', directory, 'add', '--all'], { windowsHide: true, timeout: 15000 });
    const { stdout: patch } = await execFileAsync('git', ['-C', directory, 'diff', '--cached', '--binary', 'HEAD'], { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    if (!patch) throw new Error('The task worktree has no changes to integrate');
    const patchPath = path.join(this.storageDirectory, `.integration-${randomUUID()}.patch`);
    await mkdir(this.storageDirectory, { recursive: true });
    await writeFile(patchPath, patch, { flag: 'wx' });
    try {
      await execFileAsync('git', ['-C', repository, 'apply', '--check', '--3way', patchPath], { windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
      await execFileAsync('git', ['-C', repository, 'apply', '--index', '--3way', patchPath], { windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Git rejected the integration patch';
      throw new Error(`Integration conflict or Git failure. Canonical project was not integrated. ${detail}`);
    } finally { await unlink(patchPath).catch(() => undefined); }
    const files = await this.changedFiles(repository);
    return { files, targetBranch: targetBranch.trim() };
  }

  private async repositoryRoot(directory: string): Promise<string> {
    const { stdout } = await execFileAsync('git', ['-C', path.resolve(directory), 'rev-parse', '--show-toplevel'], { windowsHide: true, timeout: 5000 });
    const root = stdout.trim();
    if (!root) throw new Error('Project is not inside a Git repository');
    return path.resolve(root);
  }
}
