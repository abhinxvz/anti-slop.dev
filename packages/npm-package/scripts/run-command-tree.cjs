'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

function killProcessTree(pid) {
  if (!pid || pid <= 0) return;

  if (process.platform === 'win32') {
    try {
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2000,
      });
      if (!res.error && res.status === 0) {
        return;
      }
    } catch {
      // Fallback to direct kill below
    }
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // Process group may have exited
    }
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fallback to direct PID kill below
    }
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already dead
  }
}

let rawInput = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk) => {
  rawInput += chunk;
});

process.stdin.on('end', () => {
  let req;
  try {
    req = JSON.parse(rawInput);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: 0,
        stdout: '',
        stderr: '',
        spawnError: err instanceof Error ? err.message : String(err),
      })
    );
    return;
  }

  const command = String(req.command || '');
  const cwd = String(req.cwd || process.cwd());
  const timeoutMs = Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 120000;
  const maxBufferBytes = Number(req.maxBufferBytes) > 0 ? Number(req.maxBufferBytes) : 1024 * 1024;
  const cmdInput = typeof req.input === 'string' ? req.input : undefined;

  const start = performance.now();
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let settled = false;

  let child;
  try {
    child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: process.env,
      stdio: [cmdInput !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: Math.round(performance.now() - start),
        stdout: '',
        stderr: '',
        spawnError: err instanceof Error ? err.message : String(err),
      })
    );
    return;
  }

  if (cmdInput !== undefined && child.stdin) {
    child.stdin.end(cmdInput, 'utf-8');
  }

  const appendLimited = (current, chunk) => {
    if (Buffer.byteLength(current, 'utf-8') >= maxBufferBytes) return current;
    const text = chunk.toString('utf-8');
    const remaining = maxBufferBytes - Buffer.byteLength(current, 'utf-8');
    return current + Buffer.from(text, 'utf-8').subarray(0, remaining).toString('utf-8');
  };

  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      stdout = appendLimited(stdout, chunk);
    });
  }
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      stderr = appendLimited(stderr, chunk);
    });
  }

  const finish = (exitCode, signal, spawnError) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    // Destroy stdio pipes so exit happens cleanly after tree kill
    try {
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {
      // Ignore pipe cleanup errors
    }
    process.stdout.write(
      JSON.stringify({
        exitCode,
        signal,
        timedOut,
        durationMs: Math.round(performance.now() - start),
        stdout,
        stderr,
        ...(spawnError ? { spawnError } : {}),
      }),
      () => {
        process.exit(0);
      }
    );
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child.pid);
    // Guarantee finish even if detached pipes stay open in a grandchild handle briefly
    setTimeout(() => {
      finish(null, 'SIGTERM');
    }, 60).unref();
  }, timeoutMs);

  child.on('error', (err) => {
    finish(null, null, err.message || String(err));
  });

  child.on('close', (code, signal) => {
    finish(typeof code === 'number' ? code : null, signal ?? null);
  });
});
