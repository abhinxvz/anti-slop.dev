import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const DEFAULT_VALIDATION_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB per stream

export interface CommandExecutionOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly args?: readonly string[];
  readonly input?: string;
  readonly displayCommand?: string;
}

export interface CommandExecutionResult {
  readonly command: string;
  readonly cwd: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnError?: string;
}

function resolveTreeRunnerScriptPath(): string | null {
  const candidates = [
    path.resolve(__dirname, 'run-command-tree.cjs'),
    path.resolve(__dirname, '../../scripts/run-command-tree.cjs'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

/**
 * Execute a project-local command synchronously with captured stdout, stderr,
 * exit code, signal, timeout handling, and process-tree cleanup on timeout.
 * Never triggers automatic dependency installation.
 */
export function executeLocalCommand(
  command: string,
  options: CommandExecutionOptions
): CommandExecutionResult {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_VALIDATION_TIMEOUT_MS;
  const maxBuffer =
    typeof options.maxBufferBytes === 'number' && options.maxBufferBytes > 0
      ? options.maxBufferBytes
      : DEFAULT_MAX_OUTPUT_BYTES;

  // Direct argv invocation (shell: false) has no intermediate shell to orphan grandchildren.
  if (options.args !== undefined) {
    const start = performance.now();
    const res = spawnSync(command, [...options.args], {
      cwd: options.cwd,
      shell: false,
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer,
      killSignal: 'SIGKILL',
      windowsHide: true,
      env: process.env,
      ...(options.input !== undefined ? { input: options.input } : {}),
    });
    const durationMs = Math.round(performance.now() - start);
    const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
    const timedOut =
      errCode === 'ETIMEDOUT' ||
      (res.status === null && (res.signal === 'SIGTERM' || res.signal === 'SIGKILL'));
    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    const stderr = typeof res.stderr === 'string' ? res.stderr : '';
    const exitCode = typeof res.status === 'number' ? res.status : null;
    const signal = res.signal ?? null;
    const spawnError =
      res.error && !timedOut ? res.error.message || String(res.error) : undefined;
    const passed = exitCode === 0 && !timedOut && !res.error;

    return {
      command: options.displayCommand ?? command,
      cwd: options.cwd,
      passed,
      exitCode,
      signal,
      timedOut,
      durationMs,
      stdout,
      stderr,
      ...(spawnError ? { spawnError } : {}),
    };
  }

  // Shell commands use the process-tree supervisor so timed-out trees (cmd.exe / /bin/sh + children)
  // are terminated cleanly without orphaned grandchild processes.
  const supervisorScript = resolveTreeRunnerScriptPath();
  if (supervisorScript) {
    const start = performance.now();
    const payload = JSON.stringify({
      command,
      cwd: options.cwd,
      timeoutMs,
      maxBufferBytes: maxBuffer,
      ...(options.input !== undefined ? { input: options.input } : {}),
    });
    const supRes = spawnSync(process.execPath, [supervisorScript], {
      cwd: options.cwd,
      shell: false,
      encoding: 'utf-8',
      input: payload,
      timeout: timeoutMs + 5000,
      maxBuffer: maxBuffer * 2 + 4096,
      killSignal: 'SIGKILL',
      windowsHide: true,
      env: process.env,
    });

    if (typeof supRes.stdout === 'string' && supRes.stdout.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(supRes.stdout) as {
          exitCode: number | null;
          signal: string | null;
          timedOut: boolean;
          durationMs: number;
          stdout: string;
          stderr: string;
          spawnError?: string;
        };
        const passed =
          parsed.exitCode === 0 && !parsed.timedOut && !parsed.spawnError;
        return {
          command: options.displayCommand ?? command,
          cwd: options.cwd,
          passed,
          exitCode: parsed.exitCode,
          signal: parsed.signal,
          timedOut: parsed.timedOut,
          durationMs: parsed.durationMs,
          stdout: parsed.stdout,
          stderr: parsed.stderr,
          ...(parsed.spawnError ? { spawnError: parsed.spawnError } : {}),
        };
      } catch {
        // Fallback below
      }
    }

    const durationMs = Math.round(performance.now() - start);
    const errCode = (supRes.error as NodeJS.ErrnoException | undefined)?.code;
    const timedOut = errCode === 'ETIMEDOUT';
    return {
      command: options.displayCommand ?? command,
      cwd: options.cwd,
      passed: false,
      exitCode: typeof supRes.status === 'number' ? supRes.status : null,
      signal: supRes.signal ?? null,
      timedOut,
      durationMs,
      stdout: typeof supRes.stdout === 'string' ? supRes.stdout : '',
      stderr: typeof supRes.stderr === 'string' ? supRes.stderr : '',
      spawnError: supRes.error?.message || 'Supervisor execution failed',
    };
  }

  const start = performance.now();
  const res = spawnSync(command, {
    cwd: options.cwd,
    shell: true,
    encoding: 'utf-8',
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
    env: process.env,
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
  const durationMs = Math.round(performance.now() - start);
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT' || (res.status === null && res.signal === 'SIGTERM');
  const stdout = typeof res.stdout === 'string' ? res.stdout : '';
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  const exitCode = typeof res.status === 'number' ? res.status : null;
  const signal = res.signal ?? null;
  const spawnError =
    res.error && !timedOut ? res.error.message || String(res.error) : undefined;
  const passed = exitCode === 0 && !timedOut && !res.error;

  return {
    command: options.displayCommand ?? command,
    cwd: options.cwd,
    passed,
    exitCode,
    signal,
    timedOut,
    durationMs,
    stdout,
    stderr,
    ...(spawnError ? { spawnError } : {}),
  };
}
