import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface ProcessIdentity { executablePath: string; startedAt: string; }

export function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid < 1) return null;
  const command = `$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if($p){$d=([DateTime]$p.CreationDate).ToUniversalTime().ToString('o'); @{path=$p.ExecutablePath;startedAt=$d}|ConvertTo-Json -Compress}`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  try {
    const identity = JSON.parse(result.stdout) as { path?: unknown; startedAt?: unknown };
    if (typeof identity.path !== 'string' || typeof identity.startedAt !== 'string') return null;
    return { executablePath: path.resolve(identity.path), startedAt: identity.startedAt };
  } catch { return null; }
}

export function matchesProcessIdentity(expected: ProcessIdentity, actual: ProcessIdentity): boolean {
  if (path.resolve(expected.executablePath).toLowerCase() !== path.resolve(actual.executablePath).toLowerCase()) return false;
  const expectedStart = Date.parse(expected.startedAt);
  const actualStart = Date.parse(actual.startedAt);
  return Number.isFinite(expectedStart) && Number.isFinite(actualStart) && Math.abs(actualStart - expectedStart) <= 15000;
}
