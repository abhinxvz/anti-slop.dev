import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const TEMP_DIRS: string[] = [];
const mockGeminiKey = (suffix: string): string => `AIza${suffix}`;

interface CliSandbox {
  readonly root: string;
  readonly project: string;
  readonly file: string;
  readonly consentFile: string;
  readonly keyringCalls: string;
  readonly preload: string;
  readonly env: NodeJS.ProcessEnv;
}

function createSandbox(): CliSandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-release-001-hotfix-'));
  TEMP_DIRS.push(root);
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const file = path.join(project, 'hotspot.ts');
  fs.writeFileSync(
    file,
    'export function choose(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
    'utf-8'
  );

  const preload = path.join(root, 'unavailable-keyring.cjs');
  fs.writeFileSync(
    preload,
    [
      "const fs = require('node:fs');",
      "const Module = require('node:module');",
      'const originalLoad = Module._load;',
      'Module._load = function (request, parent, isMain) {',
      "  if (request === '@napi-rs/keyring') {",
      "    fs.appendFileSync(process.env.ANTISLOP_KEYRING_CALLS, 'called\\n');",
      '    return {',
      '      Entry: class {',
      "        getPassword() { throw new Error('mock Secret Service D-Bus unavailable'); }",
      "        setPassword() { throw new Error('mock Secret Service D-Bus unavailable'); }",
      "        deletePassword() { throw new Error('mock Secret Service D-Bus unavailable'); }",
      '      },',
      '    };',
      '  }',
      '  return originalLoad.apply(this, arguments);',
      '};',
    ].join('\n'),
    'utf-8'
  );

  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  env.ANTISLOP_HOME = home;
  env.ANTISLOP_AI_CONSENT_FILE = path.join(home, 'consent.json');
  env.ANTISLOP_COMMAND_AUTH_FILE = path.join(home, 'command-auth.json');
  env.ANTISLOP_KEYRING_CALLS = path.join(root, 'keyring-calls.txt');

  return {
    root,
    project,
    file,
    consentFile: env.ANTISLOP_AI_CONSENT_FILE,
    keyringCalls: env.ANTISLOP_KEYRING_CALLS,
    preload,
    env,
  };
}

function runCli(sandbox: CliSandbox, args: readonly string[]) {
  const result = spawnSync(
    process.execPath,
    ['--require', sandbox.preload, DIST_CLI_PATH, ...args],
    {
      cwd: PACKAGE_ROOT,
      encoding: 'utf-8',
      env: sandbox.env,
      timeout: 30_000,
    }
  );
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function scanArgs(sandbox: CliSandbox, extra: readonly string[] = []): string[] {
  return [
    'scan',
    sandbox.project,
    '--format',
    'json',
    '--no-upload',
    '--no-html',
    ...extra,
  ];
}

function keyringWasCalled(sandbox: CliSandbox): boolean {
  return fs.existsSync(sandbox.keyringCalls);
}

function expectLocalFinding(stdout: string): void {
  const report: unknown = JSON.parse(stdout);
  expect(JSON.stringify(report)).toContain('LOGIC-001');
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('RELEASE-001-HOTFIX headless credential handling', () => {
  it('rejects explicit AI without effective consent before touching the unavailable keyring', () => {
    const sandbox = createSandbox();
    const result = runCli(sandbox, scanArgs(sandbox, ['--ai']));

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/explicit consent/i);
    expect(result.stderr).not.toMatch(/D-Bus|Secret Service/i);
    expect(keyringWasCalled(sandbox)).toBe(false);
  });

  it('allows ordinary headless scans to keep local findings without an OS keyring', () => {
    const sandbox = createSandbox();
    const result = runCli(sandbox, scanArgs(sandbox));

    expect(result.status).toBe(0);
    expectLocalFinding(result.stdout);
    expect(keyringWasCalled(sandbox)).toBe(false);
  });

  it('honors persisted consent and preserves local findings when credential storage fails', () => {
    const sandbox = createSandbox();
    fs.writeFileSync(sandbox.consentFile, JSON.stringify({ aiConsent: true }));
    const result = runCli(sandbox, scanArgs(sandbox));

    expect(result.status).toBe(0);
    expectLocalFinding(result.stdout);
    expect(result.stderr).toMatch(/continuing with local analysis/i);
    expect(keyringWasCalled(sandbox)).toBe(true);
  });

  it('revokes persisted consent without attempting unavailable credential storage', () => {
    const sandbox = createSandbox();
    fs.writeFileSync(sandbox.consentFile, JSON.stringify({ aiConsent: true }));
    const result = runCli(sandbox, scanArgs(sandbox, ['--revoke-ai-consent']));

    expect(result.status).toBe(0);
    expectLocalFinding(result.stdout);
    expect(JSON.parse(fs.readFileSync(sandbox.consentFile, 'utf-8')).aiConsent).toBe(false);
    expect(keyringWasCalled(sandbox)).toBe(false);
  });

  it.each([
    ['offline', ['--ai', '--offline']],
    ['dry-run', ['--ai', '--dry-run']],
    ['skipped AI stage', ['--ai', '--skip', 'ai']],
  ])('does not require consent or credentials when AI is disabled by %s', (_name, flags) => {
    const sandbox = createSandbox();
    const result = runCli(sandbox, scanArgs(sandbox, flags));

    expect(result.status).toBe(0);
    expect(keyringWasCalled(sandbox)).toBe(false);
    expect(result.stderr).not.toMatch(/explicit consent|D-Bus|Secret Service/i);
  });

  it('gives actionable guidance for an authorized explicit scan when keyring storage fails', () => {
    const sandbox = createSandbox();
    const result = runCli(sandbox, scanArgs(sandbox, ['--ai', '--ai-consent']));

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Secret Service D-Bus unavailable/i);
    expect(result.stderr).toMatch(/antislop config set-key/);
    expect(keyringWasCalled(sandbox)).toBe(true);
  });

  it('checks refactor consent and target eligibility before credential lookup', () => {
    const sandbox = createSandbox();
    const noConsent = runCli(sandbox, ['refactor', sandbox.file]);
    expect(noConsent.status).toBe(1);
    expect(noConsent.stderr).toMatch(/explicit AI consent/i);
    expect(keyringWasCalled(sandbox)).toBe(false);

    const unsupportedFile = path.join(sandbox.project, 'unsupported.py');
    fs.writeFileSync(unsupportedFile, 'print("not a supported refactor target")\n', 'utf-8');
    const unsupported = runCli(sandbox, ['refactor', unsupportedFile, '--ai-consent']);
    expect(unsupported.status).toBe(1);
    expect(unsupported.stderr).toMatch(/JavaScript\/TypeScript file/i);
    expect(keyringWasCalled(sandbox)).toBe(false);

    const invalidFile = path.join(sandbox.project, 'invalid.ts');
    fs.writeFileSync(invalidFile, 'export function broken( {', 'utf-8');
    const invalid = runCli(sandbox, ['refactor', invalidFile, '--ai-consent']);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toMatch(/Original file is not valid syntax/i);
    expect(keyringWasCalled(sandbox)).toBe(false);

    const cleanFile = path.join(sandbox.project, 'clean.ts');
    fs.writeFileSync(
      cleanFile,
      'export function add(a: number, b: number): number { return a + b; }\n',
      'utf-8'
    );
    const clean = runCli(sandbox, ['refactor', cleanFile, '--ai-consent']);
    expect(clean.status).toBe(1);
    expect(clean.stderr).toMatch(/no deterministic findings/i);
    expect(keyringWasCalled(sandbox)).toBe(false);
  });

  it('uses an environment key before the unavailable keyring', () => {
    const sandbox = createSandbox();
    sandbox.env.GEMINI_API_KEY = mockGeminiKey('MockEnvironmentCredential123');
    const result = runCli(sandbox, ['config', 'status']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/environment/i);
    expect(result.stdout).not.toContain(mockGeminiKey('MockEnvironmentCredential123'));
    expect(keyringWasCalled(sandbox)).toBe(false);
  });
});
