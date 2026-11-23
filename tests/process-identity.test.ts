import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesProcessIdentity, readProcessIdentity } from '../backend/src/services/process-identity';

describe('owned process identity recovery', () => {
  it('requires the same executable and process start time', () => {
    const expected = { executablePath: 'C:/Program Files/nodejs/node.exe', startedAt: '2026-11-23T12:00:00.000Z' };
    expect(matchesProcessIdentity(expected, { ...expected, executablePath: 'c:\\program files\\nodejs\\node.exe' })).toBe(true);
    expect(matchesProcessIdentity(expected, { ...expected, executablePath: 'C:/Windows/not-node.exe' })).toBe(false);
    expect(matchesProcessIdentity(expected, { ...expected, startedAt: '2026-11-23T12:01:00.000Z' })).toBe(false);
  });

  it('reads the current Windows process identity when recovery runs on Windows', () => {
    if (process.platform !== 'win32') return;
    const identity = readProcessIdentity(process.pid);
    expect(identity?.executablePath.toLowerCase()).toBe(path.resolve(process.execPath).toLowerCase());
    expect(identity?.startedAt).toBeTruthy();
  }, 10000);
});
