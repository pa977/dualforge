import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCapabilityError, FreebuffAdapter, FreebuffDiscovery } from '@dualforge/agent-core';

describe('Freebuff limited adapter', () => {
  it('reports absence without starting the interactive CLI', async () => {
    const lookupCommand = vi.fn(() => null);
    const adapter = new FreebuffAdapter({ lookupCommand });
    const detection = await adapter.detectInstallation();
    const capabilities = await adapter.inspectCapabilities();
    expect(detection).toMatchObject({ detected: false, executablePath: null, version: null });
    expect(capabilities).toMatchObject({ detected: false, supportLevel: 'limited', interface: 'not-installed', capabilities: [] });
    expect(capabilities.unsupportedOperations).toContain('submitTask');
    expect(lookupCommand).toHaveBeenCalledWith('freebuff');
  });

  it('discovers an executable path but does not probe undocumented version flags', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-freebuff-'));
    try {
      const executable = path.join(directory, process.platform === 'win32' ? 'freebuff.cmd' : 'freebuff');
      await writeFile(executable, 'test executable placeholder');
      const lookupCommand = vi.fn(() => null);
      const discovery = new FreebuffDiscovery({ configuredPaths: [directory], lookupCommand });
      expect(await discovery.detectInstallation()).toMatchObject({ detected: true, executablePath: executable, version: null });
      expect(await discovery.getVersion()).toBeNull();
      expect(lookupCommand).not.toHaveBeenCalled();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('returns explicit capability errors for unsupported execution and session controls', async () => {
    const adapter = new FreebuffAdapter({ lookupCommand: () => null });
    await expect(adapter.connect()).rejects.toBeInstanceOf(AgentCapabilityError);
    await expect(adapter.submitTask('session', 'project', 'task', process.cwd(), 'do work')).rejects.toMatchObject({ code: 'AGENT_CAPABILITY_UNSUPPORTED', operation: 'submitTask' });
    await expect(adapter.cancelSession('session')).rejects.toMatchObject({ code: 'AGENT_CAPABILITY_UNSUPPORTED', operation: 'cancelTask' });
    expect(adapter.isConnected).toBe(false);
  });
});
