import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlopIssue } from '@anti-slop/shared';
import { executeCliHybridScan } from '../src/cli-hybrid';
import {
  clearStoredAuthSession,
  getAuthFilePath,
  loadStoredAuthSession,
  saveStoredAuthSession,
} from '../src/auth/store';
import {
  readPersistentAiConsent,
  readProjectCommandAuthorization,
} from '../src/ai';
import { groupHybridFindings } from '../src/reporter/hybrid';
import {
  uploadPipelineResult,
  uploadScanToDashboard,
} from '../src/reporter/uploader';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const TEMP_DIRS: string[] = [];
const ORIGINAL_FETCH = globalThis.fetch;
const ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTISLOP_HOME',
  'ANTISLOP_AUTH_FILE',
  'ANTISLOP_AI_CONSENT_FILE',
  'ANTISLOP_COMMAND_AUTH_FILE',
  'ANTISLOP_TOKEN',
  'ANTISLOP_DASHBOARD_URL',
  'CI',
] as const;
const mockCredential = (...parts: string[]): string => parts.join('');

let savedEnv: Record<string, string | undefined> = {};

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  const home = createTempDir('antislop-sync001-home-');
  process.env.ANTISLOP_HOME = home;
  process.env.ANTISLOP_AUTH_FILE = path.join(home, 'auth.json');
  process.env.ANTISLOP_AI_CONSENT_FILE = path.join(home, 'consent.json');
  process.env.ANTISLOP_COMMAND_AUTH_FILE = path.join(home, 'command-auth.json');
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = savedEnv[k];
    }
  }
  for (const dir of TEMP_DIRS.splice(0, TEMP_DIRS.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe('SYNC-001: merged CLI, Supabase auth, upload guards, and permission separation', () => {
  it('isolates auth storage and keeps Supabase session, Gemini consent, and command auth separate', () => {
    const repoDir = createTempDir('antislop-sync001-sep-');
    expect(getAuthFilePath()).toBe(process.env.ANTISLOP_AUTH_FILE);

    saveStoredAuthSession({
      dashboardUrl: 'https://anti-slop-dev.vercel.app',
      supabaseUrl: 'https://example.supabase.co',
      supabaseAnonKey: 'sb_publishable_test_key_12345',
      syncToken: mockCredential('as_live_', 'test_sync_token_123456'),
      user: { id: 'u-1', email: 'dev@example.com' },
      updatedAt: new Date().toISOString(),
    });

    expect(loadStoredAuthSession()?.syncToken).toBe(
      mockCredential('as_live_', 'test_sync_token_123456')
    );
    expect(readPersistentAiConsent().consented).toBe(false);
    expect(readProjectCommandAuthorization(repoDir).authorized).toBe(false);

    clearStoredAuthSession();
    expect(loadStoredAuthSession()).toBeNull();
  });

  it('exposes upstream auth commands alongside hybrid scan flags and offline/--no-upload smoke CLI behavior', () => {
    const authHelp = spawnSync(process.execPath, [DIST_CLI_PATH, 'auth', '--help'], {
      cwd: PACKAGE_ROOT,
      encoding: 'utf-8',
      env: { ...process.env },
    });
    expect(authHelp.status).toBe(0);
    expect(authHelp.stdout).toContain('login');
    expect(authHelp.stdout).toContain('signup');
    expect(authHelp.stdout).toContain('status');
    expect(authHelp.stdout).toContain('logout');

    const scanHelp = spawnSync(process.execPath, [DIST_CLI_PATH, 'scan', '--help'], {
      cwd: PACKAGE_ROOT,
      encoding: 'utf-8',
      env: { ...process.env },
    });
    expect(scanHelp.status).toBe(0);
    expect(scanHelp.stdout).toContain('--no-upload');
    expect(scanHelp.stdout).toContain('--skip');
    expect(scanHelp.stdout).toContain('--deep');
    expect(scanHelp.stdout).toContain('--save-validation-auth');

    // Even with a saved dashboard session on disk, --no-upload & --offline perform zero network uploads
    saveStoredAuthSession({
      dashboardUrl: 'https://anti-slop-dev.vercel.app',
      supabaseUrl: 'https://example.supabase.co',
      supabaseAnonKey: 'sb_publishable_test_key_12345',
      syncToken: mockCredential('as_live_', 'valid_sync_token_99999'),
      user: { id: 'u-1', email: 'dev@example.com' },
      updatedAt: new Date().toISOString(),
    });

    const repoDir = createTempDir('antislop-sync001-cli-smoke-');
    const outCwd = createTempDir('antislop-sync001-cli-cwd-');
    fs.writeFileSync(
      path.join(repoDir, 'sloppy.ts'),
      'export function bad(flag: boolean) { debugger; return flag ? 1 : 2; }\n',
      'utf-8'
    );

    const noUploadRes = spawnSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', repoDir, '--skip', 'compile+ai', '--no-upload', '--no-html'],
      { cwd: outCwd, encoding: 'utf-8', env: { ...process.env } }
    );
    expect(noUploadRes.status).toBe(0);
    expect(noUploadRes.stdout).toContain('ARTIFACT-002');
    expect(noUploadRes.stdout).not.toContain('Synced');

    const offlineRes = spawnSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', repoDir, '--skip', 'compile', '--offline', '--no-html'],
      { cwd: outCwd, encoding: 'utf-8', env: { ...process.env } }
    );
    expect(offlineRes.status).toBe(0);
    expect(offlineRes.stdout).not.toContain('Synced');
  }, 20000);

  it('redacts leaked credentials in uploaded payloads', async () => {
    const repoDir = createTempDir('antislop-sync001-redact-');
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const a = 1;\n', 'utf-8');

    let capturedBody = '';
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? init.body : '';
      return new Response(
        JSON.stringify({
          scanRunId: 'run-redact',
          projectId: 'proj-1',
          issueCount: 1,
          status: 'ok',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const secretJwt = mockCredential(
      'eyJhbGciOiJIUzI1NiJ9',
      '.',
      'eyJzdWIiOiJ1c2VyMSJ9',
      '.',
      'signaturepart123'
    );
    const issues: SlopIssue[] = [
      {
        id: 'sec-1',
        ruleId: 'SEC-001',
        category: 'security',
        severity: 'error',
        message: 'Hardcoded token as_live_secret_token_value_999 detected',
        explanation: `Found key AIzaSecretKeyValue1234567890 and Bearer ${secretJwt}`,
        codeSnippet: 'const apiKey = "sk-live-secretvalue12345678";',
        remediationSuggestion: 'Use process.env instead of GEMINI_API_KEY=AIzaSecretKeyValue1234567890',
        location: { file: 'app.ts', line: 1, column: 1 },
      },
    ];

    await uploadScanToDashboard({
      targetPath: repoDir,
      dashboardUrl: 'https://anti-slop-dev.vercel.app',
      token: mockCredential('as_live_', 'upload_bearer_token_1234'),
      issues,
      totalFiles: 1,
      durationMs: 10,
      vibeScore: 0.2,
    });

    expect(capturedBody).not.toContain('as_live_secret_token_value_999');
    expect(capturedBody).not.toContain(mockCredential('AIza', 'SecretKeyValue1234567890'));
    expect(capturedBody).not.toContain(mockCredential('sk-', 'live-secretvalue12345678'));
    expect(capturedBody).not.toContain('signaturepart123');
    expect(capturedBody).toContain('[REDACTED');
  });

  it('uploads once, respects --no-upload and --offline, blocks mismatched origin credentials, and omits fake zero score when local is skipped', async () => {
    const repoDir = createTempDir('antislop-sync001-upload-');
    fs.writeFileSync(
      path.join(repoDir, 'sloppy.ts'),
      'export function bad(flag: boolean) { debugger; return flag ? 1 : 2; }\n',
      'utf-8'
    );

    const capturedRequests: Array<{
      url: string;
      authorization: string | undefined;
      body: Record<string, any>;
    }> = [];

    const mockUploadFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, any>) : {};
      capturedRequests.push({
        url: String(url),
        authorization: headers.get('authorization') ?? undefined,
        body,
      });
      return new Response(
        JSON.stringify({
          scanRunId: `run-${capturedRequests.length}`,
          projectId: 'proj-sync-001',
          issueCount: Array.isArray(body.issues) ? body.issues.length : 0,
          status: 'warning',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    saveStoredAuthSession({
      dashboardUrl: 'https://anti-slop-dev.vercel.app',
      supabaseUrl: 'https://example.supabase.co',
      supabaseAnonKey: 'sb_publishable_test_key_12345',
      syncToken: mockCredential('as_live_', 'valid_sync_token_99999'),
      user: { id: 'u-1', email: 'dev@example.com' },
      updatedAt: new Date().toISOString(),
    });

    const localOutcome = await executeCliHybridScan({
      targetPath: repoDir,
      skip: 'compile+ai',
      concurrency: 1,
      showProgress: false,
    });

    globalThis.fetch = mockUploadFetch;

    // 1. Authenticated upload sends once with accurate counts and non-zero score
    await uploadPipelineResult(repoDir, localOutcome.result, {
      localSkipped: localOutcome.localSkipped,
      stages: localOutcome.stages,
    });
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].url).toBe('https://anti-slop-dev.vercel.app/api/scans/ingest');
    expect(capturedRequests[0].authorization).toBe('Bearer as_live_valid_sync_token_99999');
    expect(capturedRequests[0].body.issueCount).toBeGreaterThanOrEqual(1);
    expect(capturedRequests[0].body.metadata.slopIndex).toBeGreaterThan(0);

    // 2. --no-upload (`upload: false`) makes zero network calls
    await uploadPipelineResult(repoDir, localOutcome.result, {
      upload: false,
      localSkipped: localOutcome.localSkipped,
      stages: localOutcome.stages,
    });
    expect(capturedRequests).toHaveLength(1);

    // 3. --offline makes zero network calls
    await uploadPipelineResult(repoDir, localOutcome.result, {
      offline: true,
      localSkipped: localOutcome.localSkipped,
      stages: localOutcome.stages,
    });
    expect(capturedRequests).toHaveLength(1);

    // 4. Mismatched origin MUST NOT receive stored session credentials
    const warnSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await uploadPipelineResult(repoDir, localOutcome.result, {
      upload: 'https://evil-dashboard.example.com',
      localSkipped: localOutcome.localSkipped,
      stages: localOutcome.stages,
    });
    expect(capturedRequests).toHaveLength(1);
    warnSpy.mockRestore();

    // 5. --skip local (AI-only) omits vibeScore and metadata.slopIndex/grade, while keeping AI issue counts accurate
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: JSON.stringify({
                      score: 0.7,
                      summary: 'AI finding in sloppy.ts',
                      patterns: ['AI Pattern'],
                      findings: [
                        {
                          severity: 'high',
                          category: 'Security',
                          pattern: 'AI Security Pattern',
                          description: 'AI-only issue when local skipped',
                          suggestion: 'Fix security issue',
                          lineRange: { start: 1, end: 1 },
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    process.env.GEMINI_API_KEY = 'AIzaTestKeyForSync001';
    const aiOnlyOutcome = await executeCliHybridScan({
      targetPath: repoDir,
      skip: 'compile+local',
      ai: true,
      aiConsent: true,
      concurrency: 1,
      showProgress: false,
    });

    globalThis.fetch = mockUploadFetch;
    const groupedAiOnly = groupHybridFindings(
      aiOnlyOutcome.result.issues,
      aiOnlyOutcome.result.ai?.findings ?? [],
      { targetPath: repoDir }
    );

    await uploadPipelineResult(
      repoDir,
      aiOnlyOutcome.result,
      {
        localSkipped: aiOnlyOutcome.localSkipped,
        stages: aiOnlyOutcome.stages,
      },
      groupedAiOnly
    );

    expect(capturedRequests).toHaveLength(2);
    const localSkippedPayload = capturedRequests[1].body;
    expect(localSkippedPayload.vibeScore).toBeUndefined();
    expect(localSkippedPayload.metadata.localSkipped).toBe(true);
    expect(localSkippedPayload.metadata.slopIndex).toBeUndefined();
    expect(localSkippedPayload.metadata.grade).toBeUndefined();
    expect(localSkippedPayload.issueCount).toBe(1);
    expect(localSkippedPayload.errorCount).toBe(1);
    expect(localSkippedPayload.issues).toHaveLength(1);
    expect(localSkippedPayload.issues[0].source).toBe('ai');
  }, 25000);
});
