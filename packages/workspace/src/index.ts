import { access, constants, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export async function validateProjectDirectory(input: string): Promise<string> {
  if (!input.trim()) throw new Error('Project directory is required');
  const resolved = path.resolve(input.trim());
  const canonical = await realpath(resolved);
  await access(canonical, constants.R_OK);
  const stat = await import('node:fs/promises').then(({ stat: getStat }) => getStat(canonical));
  if (!stat.isDirectory()) throw new Error('Project path must be a directory');
  return canonical;
}

export async function createProjectDirectory(input: string): Promise<string> {
  if (!input.trim()) throw new Error('Project directory is required');
  const resolved = path.resolve(input.trim());
  await mkdir(resolved, { recursive: true });
  return validateProjectDirectory(resolved);
}
