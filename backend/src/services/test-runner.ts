import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

export interface TestCommand {
  executable: string;
  args: string[];
  descriptor: string;
  reason?: string;
}

export interface TestRunResult {
  command: string;
  passed: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  skipped: boolean;
  noTests: boolean;
}

const SAFE_EXECUTABLES = new Set(['npm', 'npm.cmd', 'python', 'python.exe', 'python3', 'py', 'pytest', 'pytest.exe']);
const SAFE_ARGS = new Set(['test', '-m', '-q', 'pytest', 'unittest', 'discover', '-s', 'tests', 'run']);
const SCRIPT_INJECTION = /[;&|`><$()\r\n]/;
const MAX_OUTPUT = 20000;
const NO_TESTS_PATTERN = /no tests ran|collected 0 items|no test files found|no tests found|TOTAL:\s*0/i;

export function testRunFoundNoTests(output: string): boolean {
  return NO_TESTS_PATTERN.test(output);
}

function hasLocalPythonTestFiles(projectDirectory: string): boolean {
  for (const directory of [projectDirectory, path.join(projectDirectory, 'tests'), path.join(projectDirectory, 'test')]) {
    try {
      if (readdirSync(directory, { withFileTypes: true }).some((entry) => entry.isFile() && (/^test_.*\.py$/.test(entry.name) || /_test\.py$/.test(entry.name)))) return true;
    } catch { /* Directory is absent or unreadable. */ }
  }
  return false;
}

export function validateTestCommand(command: TestCommand): boolean {
  if (command.reason) return false;
  if (!SAFE_EXECUTABLES.has(command.executable.toLowerCase())) return false;
  if (!Array.isArray(command.args) || command.args.length > 12) return false;
  if (command.descriptor.length > 200) return false;
  return command.args.every((arg) => typeof arg === 'string' && arg.length <= 64 && SAFE_ARGS.has(arg));
}

export function detectTestCommand(projectDirectory: string): TestCommand {
  const npmExecutable = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packageJsonPath = path.join(projectDirectory, 'package.json');
  let script: string | undefined;
  let packageText = '';
  try {
    packageText = readFileSync(packageJsonPath, 'utf8');
    const parsed = JSON.parse(packageText) as { scripts?: Record<string, unknown> };
    if (typeof parsed.scripts?.test === 'string') script = parsed.scripts.test;
  } catch { /* No usable package manifest. */ }
  if (script && script.trim()) {
    if (SCRIPT_INJECTION.test(script)) {
      return { executable: npmExecutable, args: [], descriptor: 'npm test', reason: 'The repository test script contains shell control characters and was not executed.' };
    }
    const command: TestCommand = { executable: npmExecutable, args: ['test'], descriptor: 'npm test' };
    return validateTestCommand(command) ? command : { executable: npmExecutable, args: [], descriptor: 'npm test', reason: 'Test command failed validation.' };
  }
  const pythonExecutable = process.platform === 'win32' ? 'python' : 'python3';
  const pythonCommand: TestCommand = { executable: pythonExecutable, args: ['-m', 'pytest', '-q'], descriptor: `${pythonExecutable} -m pytest -q` };
  if (packageText.includes('vitest') || packageText.includes('jest')) {
    return { executable: npmExecutable, args: [], descriptor: 'npm test', reason: 'No test script is declared in package.json.' };
  }
  if (!hasLocalPythonTestFiles(projectDirectory)) return { executable: pythonExecutable, args: [], descriptor: 'python -m pytest -q', reason: 'No Python test files were found in the project root; no tests were fabricated.' };
  return validateTestCommand(pythonCommand) ? pythonCommand : { executable: pythonExecutable, args: [], descriptor: '', reason: 'No trusted test command could be derived.' };
}

export interface TestRunOptions {
  projectDirectory: string;
  command: TestCommand;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function runTests(options: TestRunOptions): Promise<TestRunResult> {
  const { projectDirectory, command } = options;
  const skipped = !validateTestCommand(command);
  if (skipped) {
    return { command: command.descriptor, passed: false, exitCode: null, output: command.reason ?? 'Test command was rejected.', durationMs: 0, timedOut: false, cancelled: false, skipped: true, noTests: false };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1000, Math.trunc(options.timeoutMs!)) : 120000;
  const started = Date.now();
  let output = '';
  let timedOut = false;
  let cancelled = false;
  let settled = false;
  const child: ChildProcess = spawn(command.executable, command.args, { cwd: projectDirectory, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const append = (chunk: Buffer | string) => { output = (output + chunk.toString()).slice(-MAX_OUTPUT); };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  const abort = () => { cancelled = true; terminate(child); };
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; terminate(child); }, timeoutMs);
  timer.unref?.();
  const exitCode = await new Promise<number | null>((resolve) => {
    child.once('error', (error) => { append(`\n${error.message}`); resolve(null); });
    child.once('close', (code) => resolve(code));
  });
  if (!settled) { settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
  const passed = !timedOut && !cancelled && exitCode === 0;
  const cleanOutput = output.trim();
  const noTests = !passed && testRunFoundNoTests(cleanOutput);
  return { command: command.descriptor, passed, exitCode, output: cleanOutput, durationMs: Date.now() - started, timedOut, cancelled, skipped: false, noTests };
}

function terminate(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => undefined);
  } else child.kill('SIGKILL');
}
