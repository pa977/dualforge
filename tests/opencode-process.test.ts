import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeProcessManager } from '../packages/agent-core/src/adapters/opencode/OpenCodeProcessManager';

class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: Array<NodeJS.Signals | undefined> = [];
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal);
    this.exitCode = 0;
    this.emit('exit', 0, signal ?? null);
    return true;
  }
}

function fakeSpawn() {
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  const children: FakeChild[] = [];
  const spawnProcess = vi.fn((command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    if (command === 'taskkill.exe') {
      const killer = new EventEmitter();
      setImmediate(() => killer.emit('exit', 0));
      return killer as never;
    }
    const child = new FakeChild();
    children.push(child);
    return child as never;
  }) as unknown as typeof import('node:child_process').spawn;
  return { spawnProcess, calls, children };
}

describe('OpenCode owned process manager', () => {
  it('rejects unsafe hosts and invalid ports before starting a process', () => {
    expect(() => new OpenCodeProcessManager({ hostname: '0.0.0.0' })).toThrow('loopback');
    expect(() => new OpenCodeProcessManager({ port: NaN })).toThrow('port');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('starts an owned server, reports health, and signals unexpected exit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ healthy: true, version: '1.2.3' }), { status: 200 })));
    const { spawnProcess, calls, children } = fakeSpawn();
    const exits: string[] = [];
    const manager = new OpenCodeProcessManager({
      executablePath: process.platform === 'win32' ? 'C:\\fake\\opencode.cmd' : '/fake/opencode',
      hostname: '127.0.0.1', port: 4321, spawnProcess, onUnexpectedExit: (message) => exits.push(message),
    });
    const status = await manager.start();
    expect(status).toMatchObject({ running: true, endpoint: 'http://127.0.0.1:4321', version: '1.2.3' });
    const spawnCall = calls.find((call) => call.command !== 'taskkill.exe')!;
    if (process.platform === 'win32') {
      expect(spawnCall.command).toBe('cmd.exe');
      expect(spawnCall.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(spawnCall.args.at(-1)).toContain('opencode.cmd');
      expect(spawnCall.args.at(-1)).toContain('serve');
      expect(spawnCall.options.windowsVerbatimArguments).toBe(true);
    } else {
      expect(spawnCall.command).toBe('/fake/opencode');
      expect(spawnCall.args).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '4321']);
    }
    children[0]!.exitCode = 1;
    children[0]!.emit('exit', 1, null);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toContain('exited');
    expect(manager.getStatus()).toMatchObject({ running: false, lastError: exits[0] });
  });

  it('stops only the owned child through a platform-safe kill', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ healthy: true, version: '1.2.3' }), { status: 200 })));
    const { spawnProcess, calls, children } = fakeSpawn();
    const manager = new OpenCodeProcessManager({
      executablePath: process.platform === 'win32' ? 'C:\\fake\\opencode.cmd' : '/fake/opencode',
      hostname: '127.0.0.1', port: 4322, spawnProcess,
    });
    await manager.start();
    await manager.stop();
    expect(manager.getStatus().running).toBe(false);
    if (process.platform === 'win32') {
      const taskkill = calls.find((call) => call.command === 'taskkill.exe')!;
      expect(taskkill.args).toEqual(['/PID', '4242', '/T', '/F']);
    } else {
      expect(children[0]!.killed).toContain('SIGTERM');
    }
  });
});
