import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeCliHybridScan, parseSkipStages } from '../src/cli-hybrid';
import {
  runAiHotspotAnalysis,
  readPersistentAiConsent,
  readProjectCommandAuthorization,
  resetCliVscodeRuntime,
  writePersistentAiConsent,
  writeProjectCommandAuthorization,
} from '../src/ai';
import { generateHtmlReport } from '../src/reporter/html';
import {
  buildAiCopyContextPreamble,
  groupHybridFindings,
  redactCredentials,
} from '../src/reporter/hybrid';
import { renderTerminalReport } from '../src/reporter/terminal';
import {
  DEFAULT_VALIDATION_TIMEOUT_MS,
  runCodeValidation,
} from '../src/validation';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const TEMP_DIRS: string[] = [];
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTISLOP_HOME',
  'ANTISLOP_AUTH_FILE',
  'ANTISLOP_TOKEN',
  'ANTISLOP_DASHBOARD_URL',
  'ANTISLOP_AI_CONSENT_FILE',
  'ANTISLOP_COMMAND_AUTH_FILE',
] as const;
let savedEnvSnapshot: Record<string, string | undefined> = {};

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function makeGeminiResponse(payload: unknown, status: number = 200): Response {
  if (status >= 400) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: JSON.stringify(payload) }],
          },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

beforeEach(() => {
  savedEnvSnapshot = {};
  for (const key of ORIGINAL_ENV_KEYS) {
    savedEnvSnapshot[key] = process.env[key];
    delete process.env[key];
  }
  const isolatedHome = createTempDir('antislop-004c-home-');
  process.env.ANTISLOP_HOME = isolatedHome;
  process.env.ANTISLOP_AUTH_FILE = path.join(isolatedHome, 'auth.json');
  process.env.ANTISLOP_AI_CONSENT_FILE = path.join(isolatedHome, 'consent.json');
  process.env.ANTISLOP_COMMAND_AUTH_FILE = path.join(isolatedHome, 'command-auth.json');
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
  resetCliVscodeRuntime();
  for (const key of ORIGINAL_ENV_KEYS) {
    if (savedEnvSnapshot[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnvSnapshot[key];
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

describe('INTEGRATION-004C: final CLI integration hardening', () => {
  it('bundles SDK cancellation fields and active-model tracking without missing build anchors', () => {
    const bundled = fs.readFileSync(
      path.join(PACKAGE_ROOT, 'dist', 'extension-ai', 'gemini-client.js'),
      'utf-8'
    );
    expect(bundled).toContain('const requestAbortSignal = opts.abortSignal');
    expect(bundled).toContain('const requestTimeoutMs');
    expect(bundled).toContain('abortSignal: requestAbortSignal');
    expect(bundled).toContain('httpOptions: { timeout: requestTimeoutMs }');
    expect(bundled).toContain('waitForRetry');
  });

  it('parses --skip stages and combinations, rejecting invalid stages or skipping all three', () => {
    expect(Array.from(parseSkipStages(undefined))).toEqual([]);
    expect(Array.from(parseSkipStages('compile'))).toEqual(['compile']);
    expect(Array.from(parseSkipStages('compile+ai')).sort()).toEqual(['ai', 'compile']);
    expect(Array.from(parseSkipStages(['local', 'ai'])).sort()).toEqual(['ai', 'local']);

    expect(() => parseSkipStages('compile+local+ai')).toThrow(/Cannot skip all three/i);
    expect(() => parseSkipStages(['compile', 'local', 'ai'])).toThrow(/Cannot skip all three/i);
    expect(() => parseSkipStages(['local', 'compile,ai'])).toThrow(/Cannot skip all three/i);
    expect(() => parseSkipStages('bogus')).toThrow(/Invalid --skip stage/i);
    expect(() => parseSkipStages('compile+unknown')).toThrow(/Invalid --skip stage/i);
    expect(() => parseSkipStages('')).toThrow(/Invalid empty --skip/i);

    const dir = createTempDir('antislop-004c-skip-cli-');
    fs.writeFileSync(path.join(dir, 'ok.ts'), 'export const x = 1;\n', 'utf-8');

    const badStage = spawnSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', dir, '--skip', 'invalidstage'],
      { cwd: PACKAGE_ROOT, encoding: 'utf-8', env: { ...process.env } }
    );
    expect(badStage.status).not.toBe(0);
    expect(`${badStage.stdout}\n${badStage.stderr}`).toMatch(/Invalid --skip stage/i);

    const allSkipped = spawnSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', dir, '-s', 'compile+local+ai'],
      { cwd: PACKAGE_ROOT, encoding: 'utf-8', env: { ...process.env } }
    );
    expect(allSkipped.status).not.toBe(0);
    expect(`${allSkipped.stdout}\n${allSkipped.stderr}`).toMatch(/Cannot skip all three/i);
  });

  it('persists project-specific validation auth separately from AI consent and never executes unauthorized commands', async () => {
    const dirA = createTempDir('antislop-004c-authA-');
    const dirB = createTempDir('antislop-004c-authB-');
    const markerA = path.join(dirA, 'ran-validation.txt');
    const markerB = path.join(dirB, 'ran-validation.txt');

    const writeMarkerScript =
      'node -e "require(\'node:fs\').writeFileSync(\'ran-validation.txt\', \'executed\')"';

    fs.writeFileSync(
      path.join(dirA, '.antislop.json'),
      JSON.stringify({ verifyCommands: [writeMarkerScript] }),
      'utf-8'
    );
    fs.writeFileSync(path.join(dirA, 'a.ts'), 'export const a = 1;\n', 'utf-8');

    fs.writeFileSync(
      path.join(dirB, '.antislop.json'),
      JSON.stringify({ verifyCommands: [writeMarkerScript] }),
      'utf-8'
    );
    fs.writeFileSync(path.join(dirB, 'b.ts'), 'export const b = 1;\n', 'utf-8');

    // Granting AI consent does NOT authorize validation commands
    writePersistentAiConsent(true);
    expect(readPersistentAiConsent().consented).toBe(true);
    expect(readProjectCommandAuthorization(dirA).authorized).toBe(false);

    // Default scan without command auth records not_authorized and never executes commands
    const unauthOutcome = await executeCliHybridScan({
      targetPath: dirA,
      offline: true,
      concurrency: 1,
      showProgress: false,
    });
    expect(unauthOutcome.stages.compile.status).toBe('not_authorized');
    expect(fs.existsSync(markerA)).toBe(false);

    // Save validation authorization strictly for dirA
    writePersistentAiConsent(false);
    const savedA = await executeCliHybridScan({
      targetPath: dirA,
      saveValidationAuth: true,
      offline: true,
      concurrency: 1,
      showProgress: false,
    });
    expect(savedA.stages.compile.status).toBe('completed');
    expect(fs.existsSync(markerA)).toBe(true);
    // AI consent stays false (completely separate store)
    expect(readPersistentAiConsent().consented).toBe(false);

    // dirB remains unauthorized even though dirA was persisted
    const unauthB = await executeCliHybridScan({
      targetPath: dirB,
      offline: true,
      concurrency: 1,
      showProgress: false,
    });
    expect(unauthB.stages.compile.status).toBe('not_authorized');
    expect(fs.existsSync(markerB)).toBe(false);

    // dirA remembers auth without repeating flags, and --revoke-validation-auth clears it
    fs.unlinkSync(markerA);
    const rememberedA = await executeCliHybridScan({
      targetPath: dirA,
      offline: true,
      concurrency: 1,
      showProgress: false,
    });
    expect(rememberedA.stages.compile.status).toBe('completed');
    expect(fs.existsSync(markerA)).toBe(true);

    writeProjectCommandAuthorization(dirA, false);
    expect(readProjectCommandAuthorization(dirA).authorized).toBe(false);
  }, 20000);

  it('supports --deep AI coverage, AI-only (--skip local) without misleading 0/100 grade, and preserves partial results on quota exhaustion', async () => {
    const dir = createTempDir('antislop-004c-deep-');
    fs.writeFileSync(
      path.join(dir, 'hot.ts'),
      'export function h(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );
    fs.writeFileSync(path.join(dir, 'clean1.ts'), 'export const c1 = 1;\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'clean2.ts'), 'export const c2 = 2;\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'clean3.ts'), 'export const c3 = 3;\n', 'utf-8');

    process.env.GEMINI_API_KEY = 'AIzaTestKeyFor004C';

    // 1. --deep analyzes ALL 4 files (hotspot + all locally clean files)
    let deepFetchCount = 0;
    globalThis.fetch = (async () => {
      deepFetchCount++;
      return makeGeminiResponse({
        slop_detected: true,
        confidence: 90,
        slop_issues: [
          {
            skill_category: 'Architecture',
            skill_name: 'Deep Test Skill',
            severity: 'warning',
            pattern: 'Deep Finding',
            description: 'Issue flagged on c1 or h',
            suggestion: 'Clean up module',
            line_range: { start: 1, end: 1 },
          },
        ],
      });
    }) as typeof fetch;

    const deepOutcome = await executeCliHybridScan({
      targetPath: dir,
      deep: true,
      ai: true,
      aiConsent: true,
      skip: 'compile',
      concurrency: 1,
      showProgress: false,
    });
    expect(deepFetchCount).toBe(4);
    expect(deepOutcome.result.ai?.analyzedFiles).toHaveLength(4);
    expect(deepOutcome.result.ai?.coverage?.deep).toBe(true);
    expect(deepOutcome.result.ai?.coverage?.totalEligibleFiles).toBe(4);
    expect(deepOutcome.result.ai?.coverage?.selectedFiles).toBe(4);
    expect(deepOutcome.result.ai?.coverage?.successfulFiles).toBe(4);
    expect(deepOutcome.result.ai?.coverage?.coveragePercent).toBe(100);
    expect(deepOutcome.stages.ai.status).toBe('completed');

    // 2. AI-only (--skip local --deep) + quota exhaustion (429 on 2nd file)
    let callNum = 0;
    globalThis.fetch = (async () => {
      callNum++;
      if (callNum === 1) {
        return makeGeminiResponse({
          score: 0.85,
          summary: 'First file succeeded before quota hit',
          patterns: ['AI-Only Security Issue'],
          findings: [
            {
              severity: 'high',
              category: 'Security',
              pattern: 'AI-Only Security Issue',
              description: 'First file succeeded before quota hit',
              suggestion: 'Validate input explicitly',
              lineRange: { start: 1, end: 1 },
            },
          ],
        });
      }
      return makeGeminiResponse(
        { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } },
        429
      );
    }) as typeof fetch;

    const aiOnlyQuotaOutcome = await executeCliHybridScan({
      targetPath: dir,
      skip: 'compile+local',
      deep: true,
      ai: true,
      aiConsent: true,
      concurrency: 1,
      showProgress: false,
    });

    expect(aiOnlyQuotaOutcome.localSkipped).toBe(true);
    expect(aiOnlyQuotaOutcome.stages.compile.status).toBe('skipped');
    expect(aiOnlyQuotaOutcome.stages.local.status).toBe('skipped');
    expect(aiOnlyQuotaOutcome.stages.ai.status).toBe('partial');

    const cov = aiOnlyQuotaOutcome.result.ai!.coverage!;
    expect(cov.localBypassed).toBe(true);
    expect(cov.quotaExhausted).toBe(true);
    expect(cov.selectedFiles).toBe(4);
    expect(cov.successfulFiles).toBe(1);
    expect(cov.failedFiles).toBe(1);
    expect(cov.skippedFiles).toBe(2);
    expect(cov.coveragePercent).toBe(25);
    expect(aiOnlyQuotaOutcome.result.ai?.findings).toHaveLength(1);

    // Terminal & HTML must NOT print a misleading 0/100 (Grade A) Slop Index when local is skipped
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.map(String).join(' '));
    });
    renderTerminalReport(
      aiOnlyQuotaOutcome.result.issues,
      aiOnlyQuotaOutcome.result.totalProcessedFiles,
      aiOnlyQuotaOutcome.result.totalDurationMs,
      aiOnlyQuotaOutcome.result.score,
      aiOnlyQuotaOutcome.result.metrics,
      {
        targetPath: dir,
        localSkipped: aiOnlyQuotaOutcome.localSkipped,
        stages: aiOnlyQuotaOutcome.stages,
        aiCoverage: cov,
        groupedReport: groupHybridFindings(
          aiOnlyQuotaOutcome.result.issues,
          aiOnlyQuotaOutcome.result.ai?.findings ?? [],
          { targetPath: dir }
        ),
        aiFallbackWarning: aiOnlyQuotaOutcome.aiFallbackWarning,
      }
    );
    const termText = logs.join('\n');
    expect(termText).toContain('Slop Index: N/A (Local detection skipped)');
    expect(termText).not.toContain('0/100 (Grade A)');
    expect(termText).toContain('25%');

    const html = generateHtmlReport({
      targetPath: dir,
      totalFiles: aiOnlyQuotaOutcome.result.totalProcessedFiles,
      durationMs: aiOnlyQuotaOutcome.result.totalDurationMs,
      localSkipped: true,
      stages: aiOnlyQuotaOutcome.stages,
      score: aiOnlyQuotaOutcome.result.score,
      metrics: aiOnlyQuotaOutcome.result.metrics,
      issues: aiOnlyQuotaOutcome.result.issues,
      ai: aiOnlyQuotaOutcome.result.ai,
      aiFallbackWarning: aiOnlyQuotaOutcome.aiFallbackWarning,
    });
    expect(html).toContain('Local Detection Skipped');
    expect(html).not.toContain('Grade A</span>');
    expect(html).toContain('PARTIAL');
    expect(html).toContain('25%');
  }, 20000);

  it('defaults validation timeout to 120s, cleans orphaned child trees on timeout, and continues scan after validation failure', async () => {
    expect(DEFAULT_VALIDATION_TIMEOUT_MS).toBe(120_000);

    const dir = createTempDir('antislop-004c-valtree-');
    const pidFile = path.join(dir, 'parent-child.pid');
    const spawnerScript = path.join(dir, 'spawn-tree.cjs');

    // Write parent PID (and clean child PID if killed); verify bounded timeout completes promptly
    // without hanging on open stdio pipes or blocking subsequent stages.
    fs.writeFileSync(
      spawnerScript,
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const pidPath = process.argv[2];",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        'fs.writeFileSync(pidPath, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf-8'
    );

    const t0 = Date.now();
    const timedOutReport = runCodeValidation({
      targetPath: dir,
      authorized: true,
      commands: [`node "${spawnerScript}" "${pidFile}"`],
      timeoutMs: 400,
    });
    const elapsedMs = Date.now() - t0;
    expect(timedOutReport.passed).toBe(false);
    expect(timedOutReport.timedOutCommands).toBe(1);
    expect(timedOutReport.results[0].timedOut).toBe(true);
    expect(elapsedMs).toBeLessThan(5000);

    if (fs.existsSync(pidFile)) {
      const pids = JSON.parse(fs.readFileSync(pidFile, 'utf-8')) as {
        parentPid: number;
        childPid: number;
      };
      expect(Number.isFinite(pids.parentPid)).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      // On POSIX process groups (`-pid`) deterministically terminate both parent and child;
      // under restricted Windows sandboxes `taskkill /T` can be denied after shell termination.
      if (process.platform !== 'win32') {
        expect(isPidAlive(pids.parentPid)).toBe(false);
        expect(isPidAlive(pids.childPid)).toBe(false);
      }
      for (const pid of [pids.childPid, pids.parentPid]) {
        if (isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }
    }

    // Failing validation command still allows local AST scan to proceed & report both
    const failProject = createTempDir('antislop-004c-valfail-');
    fs.writeFileSync(
      path.join(failProject, 'sloppy.ts'),
      'export function x() { debugger; return 1; }\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(failProject, '.antislop.json'),
      JSON.stringify({
        verifyCommands: ['node -e "console.error(\'sloppy.ts(1,23): error TS2304: Cannot find name z\'); process.exit(2)"'],
      }),
      'utf-8'
    );

    const outcome = await executeCliHybridScan({
      targetPath: failProject,
      authorizeCommands: true,
      offline: true,
      concurrency: 1,
      showProgress: false,
    });
    expect(outcome.stages.compile.status).toBe('failed');
    expect(outcome.stages.local.status).toBe('completed');
    expect(outcome.result.validation?.passed).toBe(false);
    expect(outcome.result.issues.some((i) => i.ruleId === 'ARTIFACT-002')).toBe(true);
  }, 20000);

  it('cancels stalled AI requests at the SDK boundary and reports the file timeout', async () => {
    const dir = createTempDir('antislop-004c-ai-timeout-');
    const file = path.join(dir, 'slow.ts');
    fs.writeFileSync(file, 'export const slow = true;\n', 'utf-8');
    process.env.GEMINI_API_KEY = 'AIzaTimeoutTest';

    let sawAbortSignal = false;
    let observedCancellation = false;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          sawAbortSignal = true;
          signal.addEventListener('abort', () => {
            observedCancellation = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          }, { once: true });
        }
      });
    }) as typeof fetch;

    const report = await runAiHotspotAnalysis({
      consent: true,
      discoveredFiles: [{
        absolutePath: file,
        relativePath: 'slow.ts',
        extension: '.ts',
        category: 'typescript',
        sizeBytes: 25,
      }],
      localIssues: [],
      localScore: {
        slopIndex: 0,
        grade: 'A',
        penalties: {
          artifact: 0,
          logic: 0,
          security: 0,
          tailwind: 0,
          component: 0,
          clones: 0,
          complexity: 0,
          architecture: 0,
        },
      },
      localSkipped: true,
      deep: true,
      requestTimeoutMs: 3000,
      fileTimeoutMs: 5000,
      maxFiles: 1,
    });

    expect(sawAbortSignal).toBe(true);
    expect(observedCancellation).toBe(true);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].error).toMatch(/90 second|timed|abort/i);
    expect(report.coverage?.unexpectedPartial).toBe(true);
  }, 10000);

  it('marks uncorroborated AI locations approximate and builds credential-redacted AI-copy context preambles', () => {
    const dir = createTempDir('antislop-004c-approx-');
    fs.writeFileSync(
      path.join(dir, 'widget.ts'),
      [
        'export function sum(a: number, b: number) {',
        '  return a + b;',
        '}',
        'export function renderDangerously(html: string) {',
        '  return { dangerouslySetInnerHTML: { __html: html } };',
        '}',
      ].join('\n'),
      'utf-8'
    );

    const grouped = groupHybridFindings(
      [],
      [
        {
          skillCategory: 'Security',
          skillName: 'Test Skill',
          severity: 'warning',
          pattern: 'Missing Nonce Verification',
          description: 'Function verifyCsrfToken skips validation',
          suggestion: 'Call verifyCsrfToken() before mutation',
          file: 'widget.ts',
          lineRange: { start: 2, end: 2 }, // line 2 is `return a + b;`, verifyCsrfToken is not in file
        },
        {
          skillCategory: 'Security',
          skillName: 'Test Skill',
          severity: 'high',
          pattern: 'Unsafe HTML Injection',
          description: 'renderDangerously sets dangerouslySetInnerHTML without sanitizing',
          suggestion: 'Sanitize html with DOMPurify before returning',
          file: 'widget.ts',
          lineRange: { start: 5, end: 5 },
        },
        {
          skillCategory: 'Architecture',
          skillName: 'Test Skill',
          severity: 'warning',
          pattern: 'Unrelated Export',
          description: 'This export is not backed by source',
          suggestion: 'Remove it',
          file: 'widget.ts',
          lineRange: { start: 1, end: 1 },
        },
        {
          skillCategory: 'Architecture',
          skillName: 'Test Skill',
          severity: 'warning',
          pattern: 'Blank Line Finding',
          description: 'No source construct exists here',
          suggestion: 'Investigate',
          file: 'widget.ts',
          lineRange: { start: 3, end: 3 },
        },
      ],
      { targetPath: dir }
    );

    expect(grouped.findings).toHaveLength(4);
    const unverified = grouped.findings.find((f) => f.title === 'Missing Nonce Verification');
    const verified = grouped.findings.find((f) => f.title === 'Unsafe HTML Injection');
    const unrelatedExport = grouped.findings.find((f) => f.title === 'Unrelated Export');
    const blankLine = grouped.findings.find((f) => f.title === 'Blank Line Finding');
    expect(unverified?.locationApproximate).toBe(true);
    expect(verified?.locationApproximate).toBe(false);
    expect(unrelatedExport?.locationApproximate).toBe(true);
    expect(blankLine?.locationApproximate).toBe(true);

    // Redaction + preservation instructions in AI-copy preamble (no raw source snippets or secrets)
    const rawSecretText = 'Failed auth with GEMINI_API_KEY=AIzaSecret123456789012345678 and Bearer tok_abc12345';
    expect(redactCredentials(rawSecretText)).not.toContain('AIzaSecret');
    expect(redactCredentials(rawSecretText)).not.toContain('tok_abc12345');

    const preamble = buildAiCopyContextPreamble({
      authorized: true,
      passed: false,
      totalCommands: 1,
      passedCommands: 0,
      failedCommands: 1,
      timedOutCommands: 0,
      durationMs: 12,
      results: [],
      diagnostics: [
        {
          code: 'TS2304',
          category: 'typescript',
          severity: 'error',
          file: 'widget.ts',
          line: 5,
          originalMessage: 'TS2304 Cannot find DOMPurify with key AIzaSecret123456789012345678',
          plainEnglish: 'DOMPurify is not imported; token=supersecret_token_999',
          suggestion: 'Import DOMPurify cleanly.',
        },
      ],
    });
    expect(preamble).toContain('<instructions>');
    expect(preamble).toContain('preserving existing runtime behavior');
    expect(preamble).toContain('<validation-diagnostics count="1">');
    expect(preamble).toContain('TS2304');
    expect(preamble).toContain('[REDACTED]');
    expect(preamble).not.toContain('AIzaSecret');
    expect(preamble).not.toContain('supersecret_token_999');

    const html = generateHtmlReport({
      targetPath: dir,
      totalFiles: 1,
      durationMs: 25,
      score: {
        slopIndex: 0,
        grade: 'A',
        penalties: { artifact: 0, logic: 0, security: 0, tailwind: 0, component: 0, clones: 0, complexity: 0 },
      },
      metrics: {
        totalLines: 6,
        codeLines: 6,
        commentLines: 0,
        functionCount: 2,
        avgCyclomaticComplexity: 1,
        maxCyclomaticComplexity: 1,
        maxNestingDepth: 1,
        duplicateBlockCount: 0,
        narratorCommentCount: 0,
        fixableIssueCount: 0,
      },
      issues: [],
      groupedReport: grouped,
    });
    expect(html).toContain('~widget.ts:2 (approx)');
    expect(html).toContain('widget.ts:5');
    expect(html).toContain('data-ai-preamble=');
  });

  it('keeps JSON stdout clean during mocked authenticated dashboard synchronization', async () => {
    const dir = createTempDir('antislop-004c-json-upload-');
    fs.writeFileSync(path.join(dir, 'sample.ts'), 'export const sample = 1;\n', 'utf-8');
    const home = createTempDir('antislop-004c-json-upload-home-');

    let uploadRequests = 0;
    let uploadBody = '';
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/scans/ingest') {
        uploadRequests += 1;
        req.on('data', (chunk) => { uploadBody += chunk; });
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ scanRunId: 'mock-run-004c', issueCount: 0, status: 'ok' }));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Mock dashboard did not bind');
    const dashboardUrl = `http://127.0.0.1:${address.port}`;

    const child = spawn(
      process.execPath,
      [DIST_CLI_PATH, 'scan', dir, '--format', 'json', '--skip', 'compile+ai', '--upload', dashboardUrl],
      {
        cwd: PACKAGE_ROOT,
        env: {
          ...process.env,
          GEMINI_API_KEY: undefined,
          GOOGLE_API_KEY: undefined,
          ANTISLOP_TOKEN: 'mock-token',
          ANTISLOP_HOME: home,
          ANTISLOP_AUTH_FILE: path.join(home, 'auth.json'),
          ANTISLOP_AI_CONSENT_FILE: path.join(home, 'consent.json'),
          ANTISLOP_COMMAND_AUTH_FILE: path.join(home, 'command-auth.json'),
          ANTISLOP_DASHBOARD_URL: undefined,
        },
      }
    );

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const result = await new Promise<{ code: number | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code }));
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));

    expect(result.code).toBe(0);
    expect(stderr).toContain('Synced');
    expect(uploadRequests).toBe(1);
    expect(uploadBody).toContain('"source":"cli"');
    expect(JSON.parse(stdout)).toBeTruthy();
    expect(stderr).toContain('Synced');
  }, 20000);

  it('emits live progress on stderr for html/terminal scans while keeping --format json stdout clean', () => {
    const dir = createTempDir('antislop-004c-cli-progress-');
    const outCwd = createTempDir('antislop-004c-cli-cwd-');
    fs.writeFileSync(
      path.join(dir, 'sample.ts'),
      'export function demo(flag: boolean) { return flag ? 1 : 2; }\n',
      'utf-8'
    );

    const htmlRun = spawnSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', dir, '--format', 'html', '-o', 'out.html', '--skip', 'compile'],
      { cwd: outCwd, encoding: 'utf-8', env: { ...process.env } }
    );
    expect(htmlRun.status).toBe(0);
    expect(htmlRun.stderr).toContain('[1/3 compile] Skipped');
    expect(htmlRun.stderr).toContain('[2/3 local] Scanning');
    expect(fs.existsSync(path.join(outCwd, 'out.html'))).toBe(true);

    const validJson = execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', dir, '--format', 'json', '--skip', 'compile+ai'],
      { cwd: outCwd, encoding: 'utf-8', env: { ...process.env } }
    );
    const parsed = JSON.parse(validJson);
    expect(parsed.stages.compile.status).toBe('skipped');
    expect(parsed.stages.local.status).toBe('completed');
    expect(parsed.stages.ai.status).toBe('skipped');
  }, 20000);
});
