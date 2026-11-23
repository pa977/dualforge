import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OpenCodeAdapter } from '@dualforge/agent-core/adapters/opencode';

const modelValue = process.env.OPENCODE_MODEL ?? '';
const slash = modelValue.indexOf('/');
const model = slash > 0 ? { providerID: modelValue.slice(0, slash), modelID: modelValue.slice(slash + 1) } : null;
const enabled = process.env.DUALFORGE_OPENCODE_TEST === '1' && Boolean(model);

describe.skipIf(!enabled)('OpenCode live integration', () => {
  it('streams a real task, completes it, and cancels a second task', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-opencode-live-'));
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const statuses: Array<{ taskId: string; status: string }> = [];
    let resolveCompleted: (() => void) | undefined;
    const completed = new Promise<void>((resolve) => { resolveCompleted = resolve; });
    const adapter = new OpenCodeAdapter({
      model,
      emit: async (type, payload) => { emitted.push({ type, payload }); },
      persistTaskStatus: async (taskId, status) => { statuses.push({ taskId, status }); },
      completeTask: async () => { resolveCompleted?.(); },
    });
    try {
      await adapter.connect();
      const session = await adapter.createSession({ id: 'live-project', directory }, 'Live integration');
      expect(session).toBeDefined();
      await adapter.submitTask(session!.id, 'live-project', 'live-task-1', directory, "Create a file named live-proof.txt in the current directory containing exactly 'live ok'. Reply with one line.");
      let completionTimer: ReturnType<typeof setTimeout>;
      try {
        await Promise.race([completed, new Promise((_, reject) => { completionTimer = setTimeout(() => reject(new Error('Timed out waiting for OpenCode to complete the task')), 180000); })]);
      } finally { clearTimeout(completionTimer!); }
      expect(await readFile(path.join(directory, 'live-proof.txt'), 'utf8')).toContain('live ok');
      expect(emitted.some((event) => event.type === 'AGENT_OUTPUT' && String(event.payload.output).length > 0)).toBe(true);

      const second = await adapter.createSession({ id: 'live-project', directory }, 'Cancel integration');
      await adapter.submitTask(second!.id, 'live-project', 'live-task-2', directory, 'Write a 400 word essay to essay.txt. Take your time.');
      await adapter.cancelSession(second!.id);
      expect(statuses).toContainEqual({ taskId: 'live-task-2', status: 'cancelled' });
    } finally {
      await adapter.stop().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  }, 240000);
});
