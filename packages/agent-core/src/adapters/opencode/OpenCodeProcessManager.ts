import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { stat, access, constants } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { OpenCodeHealth, OpenCodeOwnedProcessStatus } from './OpenCodeTypes.js';

const STARTUP_TIMEOUT_MS = 20000;
const MIN_SUPPORTED_MAJOR = 1;

export interface OpenCodeProcessOptions {
  executablePath?: string | null;
  hostname?: string;
  port?: number;
  onUnexpectedExit?: (message: string) => void;
  spawnProcess?: typeof spawn;
}

export class OpenCodeProcessManager {
  private child: ChildProcess | null = null;
  private status: OpenCodeOwnedProcessStatus = { running: false, pid: null, endpoint: null, version: null, lastError: null, startedAt: null };
  private readonly hostname: string;
  private readonly requestedPort: number;
  private readonly onUnexpectedExit: (message: string) => void;
  private stopping = false;
  private stdout = '';
  private stderr = '';

  constructor(private readonly options: OpenCodeProcessOptions = {}) {
    this.hostname = options.hostname ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    if (this.hostname !== '127.0.0.1' && this.hostname !== 'localhost') throw new Error('OpenCode requires an IPv4 loopback host');
    if (!Number.isInteger(this.requestedPort) || this.requestedPort < 0 || this.requestedPort > 65535) throw new Error('Invalid OpenCode port');
    this.onUnexpectedExit = options.onUnexpectedExit ?? (() => undefined);
  }

  static async discover(override?: string | null): Promise<{ executablePath: string | null; version: string | null }> {
    const windows = process.platform === 'win32';
    const names = windows ? ['opencode.exe', 'opencode.cmd', 'opencode.bat'] : ['opencode'];
    const candidates = override ? [path.resolve(override)] : (process.env.PATH ?? '')
      .split(path.delimiter).filter(Boolean).flatMap((dir) => names.map((name) => path.join(dir, name)));
    let unversioned: { executablePath: string; version: null } | null = null;
    for (const candidate of candidates) {
      try {
        if (!(await stat(candidate)).isFile()) continue;
        await access(candidate, constants.X_OK);
      } catch { continue; }
      try {
        const batch = windows && /\.(cmd|bat)$/i.test(candidate);
        if (batch) validateBatchPath(candidate);
        const args = batch ? ['/d', '/s', '/c', '""' + candidate + '" --version"'] : ['--version'];
        const result = await promisify(execFile)(batch ? 'cmd.exe' : candidate, args, {
          encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: batch, timeout: 6000, maxBuffer: 65536,
        });
        return { executablePath: candidate, version: result.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null };
      } catch {
        unversioned ??= { executablePath: candidate, version: null };
        continue;
      }
    }
    return unversioned ?? { executablePath: null, version: null };
  }

  getStatus(): OpenCodeOwnedProcessStatus { return { ...this.status }; }
  getOutput(): { stdout: string; stderr: string } { return { stdout: this.stdout, stderr: this.stderr }; }

  async start(): Promise<OpenCodeOwnedProcessStatus> {
    if (this.child && this.status.running) return this.getStatus();
    const discovered = this.options.executablePath ? { executablePath: this.options.executablePath, version: null } : await OpenCodeProcessManager.discover();
    if (!discovered.executablePath) throw new Error('OpenCode executable was not found on PATH');
    const port = this.requestedPort || await this.allocatePort();
    const args = ['serve', '--hostname', this.hostname, '--port', String(port)];
    this.stopping = false;
    this.stdout = '';
    this.stderr = '';
    this.child = this.spawnOwned(discovered.executablePath, args);
    const child = this.child;
    const startedAt = new Date().toISOString();
    this.status = { running: true, pid: child.pid ?? null, endpoint: `http://${this.hostname}:${port}`, version: discovered.version, lastError: null, startedAt };
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { this.stdout = (this.stdout + chunk).slice(-20000); });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-20000); });
    child.once('error', (error) => { this.status = { ...this.status, running: false, lastError: error.message }; });
    child.once('exit', (code, signal) => {
      const unexpected = !this.stopping;
      const message = `OpenCode server exited (${signal ?? code ?? 'unknown'})`;
      this.status = { ...this.status, running: false, lastError: unexpected ? message : this.status.lastError };
      this.child = null;
      if (unexpected) this.onUnexpectedExit(message);
    });

    try {
      await this.waitUntilHealthy(child);
      const health = await this.health();
      if (!health.healthy) throw new Error('OpenCode server health check failed');
      this.status = { ...this.status, running: true, version: health.version };
      return this.getStatus();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async health(): Promise<OpenCodeHealth> {
    if (!this.status.endpoint) throw new Error('OpenCode server has not been started');
    const response = await fetch(`${this.status.endpoint}/global/health`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`OpenCode health check returned HTTP ${response.status}`);
    return await response.json() as OpenCodeHealth;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) { this.status = { ...this.status, running: false }; return; }
    this.stopping = true;
    this.child = null;
    const spawnProcess = this.options.spawnProcess ?? spawn;
    if (process.platform === 'win32' && child.pid) {
      await new Promise<void>((resolve) => {
        const killer = spawnProcess('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => resolve());
        killer.once('exit', () => resolve());
      });
    } else {
      child.kill('SIGTERM');
      await Promise.race([new Promise<void>((resolve) => child.once('exit', () => resolve())), delay(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    this.status = { ...this.status, running: false };
  }

  private spawnOwned(executablePath: string, args: string[]): ChildProcess {
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)) {
      validateBatchPath(executablePath);
      const command = `""${executablePath}" ${args.map((value) => `"${value.replaceAll('"', '')}"`).join(' ')}"`;
      return (this.options.spawnProcess ?? spawn)('cmd.exe', ['/d', '/s', '/c', command], { shell: false, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    return (this.options.spawnProcess ?? spawn)(executablePath, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  private async allocatePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, this.hostname, () => {
        const address = server.address();
        if (!address || typeof address === 'string') { server.close(); reject(new Error('Could not allocate OpenCode server port')); return; }
        server.close((error) => error ? reject(error) : resolve(address.port));
      });
    });
  }

  private async waitUntilHealthy(child: ChildProcess): Promise<void> {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`OpenCode exited during startup: ${this.stderr || this.stdout}`);
      try {
        const response = await fetch(`${this.status.endpoint}/global/health`, { signal: AbortSignal.timeout(1000) });
        if (response.ok) return;
      } catch { /* Server is still binding or initializing. */ }
      await delay(150);
    }
    throw new Error(`OpenCode server did not become ready: ${this.stderr || this.stdout}`);
  }
}

function validateBatchPath(candidate: string): void {
  if (/[%!"\r\n]/.test(candidate)) throw new Error('Unsupported character in OpenCode batch path');
}
