import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { FreebuffInstallation } from './FreebuffTypes.js';

export interface FreebuffDiscoveryOptions {
  configuredPaths?: string[];
  lookupCommand?: (command: string) => string | null;
}

/** Detects the executable without starting Freebuff's interactive terminal UI. */
export class FreebuffDiscovery {
  private readonly configuredPaths: string[];
  private readonly lookupCommand: (command: string) => string | null;

  constructor(options: FreebuffDiscoveryOptions = {}) {
    this.configuredPaths = options.configuredPaths ?? [];
    this.lookupCommand = options.lookupCommand ?? findOnPath;
  }

  async detectInstallation(): Promise<FreebuffInstallation> {
    for (const directory of this.configuredPaths) {
      for (const name of process.platform === 'win32' ? ['freebuff.exe', 'freebuff.cmd', 'freebuff.bat', 'freebuff'] : ['freebuff']) {
        const candidate = path.resolve(directory, name);
        try {
          await access(candidate, constants.F_OK);
          return { detected: true, executablePath: candidate, version: null, message: 'Freebuff CLI detected; its documented interface is interactive only.' };
        } catch { /* Continue through configured directories. */ }
      }
    }
    const executablePath = this.lookupCommand('freebuff');
    return executablePath
      ? { detected: true, executablePath, version: null, message: 'Freebuff CLI detected; version and headless control are not available through a documented interface.' }
      : { detected: false, executablePath: null, version: null, message: 'Freebuff executable was not found.' };
  }

  async getVersion(): Promise<string | null> {
    // The supported Freebuff CLI quick start documents launching the interactive TUI,
    // not a version protocol. Do not probe undocumented flags or start the TUI.
    return (await this.detectInstallation()).version;
  }
}

function findOnPath(command: string): string | null {
  const resolver = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(resolver, [command], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000 });
  return result.status === 0 ? result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null : null;
}
