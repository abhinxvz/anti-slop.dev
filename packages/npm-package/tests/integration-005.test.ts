import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runVerifiedRefactor } from '../src/refactor';
import { resetCliVscodeRuntime } from '../src/ai';

const TEMP_DIRS: string[] = [];
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTISLOP_HOME',
  'ANTISLOP_AUTH_FILE',
  'ANTISLOP_AI_CONSENT_FILE',
  'ANTISLOP_COMMAND_AUTH_FILE',
] as const;
let envSnapshot: Record<string, string | undefined> = {};

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function geminiResponse(payload: unknown): Response {
  return new Response(JSON.stringify({
    candidates: [{
      content: {
        role: 'model',
        parts: [{ text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
      },
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  envSnapshot = {};
  for (const key of ORIGINAL_KEYS) {
    envSnapshot[key] = process.env[key];
    delete process.env[key];
  }
  const home = tempDir('antislop-005-home-');
  process.env.ANTISLOP_HOME = home;
  process.env.ANTISLOP_AUTH_FILE = path.join(home, 'auth.json');
  process.env.ANTISLOP_AI_CONSENT_FILE = path.join(home, 'consent.json');
  process.env.ANTISLOP_COMMAND_AUTH_FILE = path.join(home, 'command-auth.json');
  process.env.GEMINI_API_KEY = 'AIzaIntegration005';
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  resetCliVscodeRuntime();
  for (const key of ORIGINAL_KEYS) {
    if (envSnapshot[key] === undefined) delete process.env[key];
    else process.env[key] = envSnapshot[key];
  }
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('INTEGRATION-005: verified AI refactoring', () => {
  it('shows the exact candidate and verification summary before approval', async () => {
    const dir = tempDir('antislop-005-output-order-');
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, 'export function choose(a: boolean) { console.log("debug"); return a ? 1 : 2; }\n');
    globalThis.fetch = (async () => geminiResponse({
      summary: 'Remove debug and simplify',
      refactoredCode: 'export function choose(a: boolean) {\n  if (a) return 1;\n  return 2;\n}\n',
    })) as typeof fetch;

    const events: string[] = [];
    let approvedDiff = '';
    const report = await runVerifiedRefactor(file, {
      consent: true,
      apply: true,
      beforeApproval: async (candidate) => {
        events.push('candidate');
        approvedDiff = candidate.diff;
      },
      approve: async () => {
        events.push('approval');
        expect(approvedDiff).toContain('+  if (a) return 1;');
        expect(approvedDiff).toContain('-export function');
        return true;
      },
    });

    expect(events).toEqual(['candidate', 'approval']);
    expect(report.applied).toBe(true);
    expect(fs.readFileSync(file, 'utf-8')).toContain('if (a)');
  });

  it('previews a valid refactor without writing', async () => {
    const dir = tempDir('antislop-005-preview-');
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, 'export function choose(a: boolean, b: boolean) { console.log("debug"); return a ? 1 : b ? 2 : 3; }\n');
    globalThis.fetch = (async () => geminiResponse({
      summary: 'Replace nested ternary',
      refactoredCode: 'export function choose(a: boolean, b: boolean) {\n  if (a) return 1;\n  if (b) return 2;\n  return 3;\n}\n',
    })) as typeof fetch;

    const report = await runVerifiedRefactor(file, { consent: true });
    expect(report.applied).toBe(false);
    expect(report.diff).toContain('--- a/sample.ts');
    expect(report.diff).toContain('+export function');
    expect(fs.readFileSync(file, 'utf-8')).toContain('a ? 1');
  });

  it('requires approval before applying and applies successfully', async () => {
    const dir = tempDir('antislop-005-apply-');
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, 'export function choose(a: boolean) { console.log("debug"); return a ? 1 : 2; }\n');
    globalThis.fetch = (async () => geminiResponse({
      summary: 'Simplify conditional',
      refactoredCode: 'export function choose(a: boolean) {\n  if (a) return 1;\n  return 2;\n}\n',
    })) as typeof fetch;

    const denied = await runVerifiedRefactor(file, {
      consent: true,
      apply: true,
      approve: async () => false,
    }).catch((err: unknown) => err as Error);
    expect(denied).toBeInstanceOf(Error);
    expect((denied as Error).message).toMatch(/cancelled/i);
    expect(fs.readFileSync(file, 'utf-8')).toContain('?');

    const applied = await runVerifiedRefactor(file, {
      consent: true,
      apply: true,
      approve: async () => true,
    });
    expect(applied.applied).toBe(true);
    expect(applied.rolledBack).toBe(false);
    expect(fs.readFileSync(file, 'utf-8')).toContain('if (a)');
  });

  it('rejects malformed JSON and invalid syntax', async () => {
    const dir = tempDir('antislop-005-invalid-');
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, 'export function choose(a: boolean) { console.log("debug"); return a ? 1 : 2; }\n');

    globalThis.fetch = (async () => geminiResponse('not-json')) as typeof fetch;
    await expect(runVerifiedRefactor(file, { consent: true })).rejects.toThrow(/malformed JSON/i);

    globalThis.fetch = (async () => geminiResponse({
      summary: 'Invalid output',
      refactoredCode: 'export function broken( {',
    })) as typeof fetch;
    await expect(runVerifiedRefactor(file, { consent: true })).rejects.toThrow(/invalid syntax/i);
  });

  it('rejects deterministic and export regressions', async () => {
    const dir = tempDir('antislop-005-regression-');
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, 'export function choose(a: boolean) { console.log("debug"); return a ? 1 : 2; }\n');
    globalThis.fetch = (async () => geminiResponse({
      summary: 'Worse nested ternary',
      refactoredCode: 'export function choose(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }',
    })) as typeof fetch;
    await expect(runVerifiedRefactor(file, { consent: true })).rejects.toThrow(/deterministic regression/i);

    globalThis.fetch = (async () => geminiResponse({
      summary: 'Changed exports',
      refactoredCode: 'export function replacement() { return 1; }',
    })) as typeof fetch;
    await expect(runVerifiedRefactor(file, { consent: true })).rejects.toThrow(/public exports changed/i);
  });

  it('rejects stale source changes before apply', async () => {
    const dir = tempDir('antislop-005-stale-');
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, 'export function choose(a: boolean) { console.log("debug"); return a ? 1 : 2; }\n');
    globalThis.fetch = (async () => geminiResponse({
      summary: 'Apply candidate',
      refactoredCode: 'export function choose(a: boolean) {\n  if (a) return 1;\n  return 2;\n}\n',
    })) as typeof fetch;

    await expect(runVerifiedRefactor(file, {
      consent: true,
      apply: true,
      approve: async () => {
        fs.writeFileSync(file, 'export function choose(a: boolean) { console.log("changed"); return false ? 1 : 2; }\n');
        return true;
      },
    })).rejects.toThrow(/source changed/i);
  });

  it('cancels a stalled mocked SDK request', async () => {
    const dir = tempDir('antislop-005-cancel-');
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, 'export function choose(a: boolean) { console.log("debug"); return a ? 1 : 2; }\n');
    let sawSignal = false;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        sawSignal = Boolean(signal);
        signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        }, { once: true });
      });
    }) as typeof fetch;

    await expect(runVerifiedRefactor(file, {
      consent: true,
      requestTimeoutMs: 1500,
      fileTimeoutMs: 5000,
    })).rejects.toThrow(/deadline|abort|timeout/i);
    expect(sawSignal).toBe(true);
  });

  it('rolls back an applied refactor when authorized verification fails', async () => {
    const dir = tempDir('antislop-005-rollback-');
    const file = path.join(dir, 'sample.ts');
    const original = 'export function choose(a: boolean) { console.log("debug"); return a ? 1 : 2; }\n';
    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(dir, '.antislop.json'), JSON.stringify({
      verifyCommands: [`"${process.execPath}" -e "process.exit(1)"`],
    }));
    globalThis.fetch = (async () => geminiResponse({
      summary: 'Conditional cleanup',
      refactoredCode: 'export function choose(a: boolean) {\n  if (a) return 1;\n  return 2;\n}\n',
    })) as typeof fetch;

    const report = await runVerifiedRefactor(file, {
      consent: true,
      apply: true,
      approve: async () => true,
      validate: true,
      authorizeValidation: true,
      validateTimeoutMs: 3000,
    });
    expect(report.applied).toBe(false);
    expect(report.rolledBack).toBe(true);
    expect(report.verificationPassed).toBe(false);
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
  });
});
