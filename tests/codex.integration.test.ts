import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../packages/agent-core/src/adapters/codex/CodexAdapter';

const enabled = process.env.DUALFORGE_CODEX_TEST === '1';

describe.skipIf(!enabled)('Codex live integration', () => {
  it('discovers, authenticates, streams a real task, and cancels a task', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-codex-live-'));
    const statuses: Array<{ taskId: string; status: string }> = [];
    const outputs: string[] = [];
    const adapter = new CodexAdapter({
      timeoutMs: 120000,
      emit: async (type, payload) => {
        if (type === 'TASK_UPDATED') statuses.push({ taskId: String(payload.taskId), status: String(payload.status) });
        if (type === 'AGENT_OUTPUT') outputs.push(String(payload.output ?? ''));
      },
    });
    try {
      const discovery = await adapter.discover();
      expect(discovery.detected).toBe(true);
      expect(discovery.authenticated).toBe(true);
      await adapter.connect();
      const session = await adapter.createSession('live-project', directory);
      await adapter.submitTask(session.id, 'live-task-1', 'live-project', "Create codex-proof.txt containing exactly codex ok. Reply briefly.");
      await waitFor(() => statuses.some((entry) => entry.taskId === 'live-task-1' && entry.status === 'completed'), 120000);
      expect(await readFile(path.join(directory, 'codex-proof.txt'), 'utf8')).toContain('codex ok');
      expect(outputs.some((output) => output.length > 0)).toBe(true);

      const cancelSession = await adapter.createSession('live-project', directory);
      await adapter.submitTask(cancelSession.id, 'live-task-2', 'live-project', 'Create a 1000 word essay in cancel-proof.txt. Continue working until asked to stop.');
      await adapter.cancelSession(cancelSession.id);
      await waitFor(() => statuses.some((entry) => entry.taskId === 'live-task-2' && entry.status === 'cancelled'), 30000);
    } finally {
      await adapter.disconnect();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180000);
});

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for Codex task status');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
