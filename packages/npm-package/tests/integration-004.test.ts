import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlopIssue } from '@anti-slop/shared';
import { executeCliHybridScan } from '../src/cli-hybrid';
import {
  analyzeSource,
  readPersistentAiConsent,
  resetCliVscodeRuntime,
  type AiSkillFinding,
} from '../src/index';
import { generateHtmlReport } from '../src/reporter/html';
import { groupHybridFindings } from '../src/reporter/hybrid';
import { renderTerminalReport } from '../src/reporter/terminal';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const TEMP_DIRS: string[] = [];
const ORIGINAL_FETCH = globalThis.fetch;

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function makeGeminiResponse(payload: unknown): Response {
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

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
  resetCliVscodeRuntime();
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  delete process.env.ANTISLOP_AI_CONSENT_FILE;
  delete process.env.ANTISLOP_HOME;
  for (const dir of TEMP_DIRS.splice(0, TEMP_DIRS.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe('INTEGRATION-004: automatic hybrid scanning and visual reporting', () => {
  it('runs local first, auto-enables AI with key + persistent consent, covers bounded clean files & hotspots, and supports --offline + graceful fallback', async () => {
    const dir = createTempDir('antislop-int004-hybrid-');
    const consentFile = path.join(dir, '.antislop-test', 'consent.json');
    process.env.ANTISLOP_AI_CONSENT_FILE = consentFile;

    const ws = path.join(dir, 'repo');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'sloppy.ts'),
      [
        'export function risky(flag: boolean) {',
        '  try { work(); } catch (e) {}',
        '  return flag ? 1 : 2;',
        '}',
        'function work() {}',
      ].join('\n'),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(ws, 'clean-a.ts'),
      'export const add = (a: number, b: number) => a + b;\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(ws, 'clean-b.ts'),
      'export const sub = (a: number, b: number) => a - b;\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(ws, 'clean-c.ts'),
      'export const mul = (a: number, b: number) => a * b;\n',
      'utf-8'
    );

    const requestedFiles: string[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      requestedFiles.push(body);
      return makeGeminiResponse({
        score: 0.4,
        findings: [
          {
            severity: 'medium',
            pattern: 'Silent Error Swallowing',
            description: 'Empty catch hides runtime errors.',
            suggestion: 'Log or rethrow the caught error.',
            lineRange: { start: 2, end: 2 },
          },
        ],
      });
    }) as typeof fetch;

    process.env.GEMINI_API_KEY = 'AIzaHybridKey123';

    // 1. Persisting consent on an explicit consented run
    const first = await executeCliHybridScan({
      targetPath: ws,
      concurrency: 1,
      aiConsent: true,
      saveAiConsent: true,
      aiMaxFiles: 5,
    });
    expect(readPersistentAiConsent(consentFile).consented).toBe(true);
    expect(first.result.issues.some((i) => i.ruleId === 'LOGIC-002')).toBe(true);
    expect(first.result.ai).toBeDefined();
    expect(first.result.ai!.hotspotFiles).toEqual(['sloppy.ts']);
    // Bounded coverage: hotspot + max 2 clean files (clean-c.ts omitted)
    expect(first.result.ai!.cleanSampleFiles).toEqual(['clean-a.ts', 'clean-b.ts']);

    // 2. Subsequent scan auto-enables AI without needing --ai or --ai-consent
    const autoScan = await executeCliHybridScan({
      targetPath: ws,
      concurrency: 1,
      aiMaxFiles: 5,
    });
    expect(autoScan.result.ai).toBeDefined();
    expect(autoScan.result.score).toEqual(first.result.score);

    // 3. --offline disables AI even when key + persistent consent exist
    const countBeforeOffline = requestedFiles.length;
    const offlineScan = await executeCliHybridScan({
      targetPath: ws,
      concurrency: 1,
      offline: true,
    });
    expect(offlineScan.result.ai).toBeUndefined();
    expect(offlineScan.result.issues.length).toBe(first.result.issues.length);
    expect(requestedFiles.length).toBe(countBeforeOffline);

    // 4. Graceful offline fallback when Gemini fails at runtime (e.g. non-retryable 401/API error)
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          error: { code: 400, message: 'API_KEY_INVALID for AIzaHybridKey123' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const fallbackScan = await executeCliHybridScan({
      targetPath: ws,
      concurrency: 1,
    });
    expect(fallbackScan.aiFallbackWarning).toMatch(/offline AST results/i);
    expect(fallbackScan.aiFallbackWarning).not.toContain('AIzaHybridKey123');
    expect(fallbackScan.result.ai?.errors.some((entry) => entry.error.includes('AIzaHybridKey123'))).toBe(false);
    expect(fallbackScan.result.issues.some((i) => i.ruleId === 'LOGIC-002')).toBe(true);
    expect(fallbackScan.result.score.slopIndex).toBe(first.result.score.slopIndex);

    // 5. Revoking persistent consent turns auto-AI off cleanly
    const revokedScan = await executeCliHybridScan({
      targetPath: ws,
      concurrency: 1,
      revokeAiConsent: true,
    });
    expect(readPersistentAiConsent(consentFile).consented).toBe(false);
    expect(revokedScan.result.ai).toBeUndefined();
  }, 25000);

  it('groups matching local and AI findings under local primary + AI label without hiding unrelated issues or double-counting', () => {
    const localIssues: SlopIssue[] = [
      {
        id: 'loc-catch',
        ruleId: 'LOGIC-002',
        category: 'logic',
        severity: 'warning',
        message: 'Empty catch block silently swallows exceptions.',
        explanation: 'Errors inside catch are ignored silently.',
        location: { file: 'src/app.ts', line: 5, column: 3, endLine: 5, endColumn: 25 },
        remediationSuggestion: 'Handle, log, or rethrow caught errors.',
      },
      {
        id: 'loc-dbg',
        ruleId: 'ARTIFACT-002',
        category: 'artifact',
        severity: 'error',
        message: 'Leftover debugger statement.',
        explanation: 'Remove debugger before shipping.',
        location: { file: 'src/app.ts', line: 12, column: 3 },
        remediationSuggestion: 'Delete debugger statement.',
      },
    ];

    const aiFindings: AiSkillFinding[] = [
      {
        file: 'src/app.ts',
        skillName: 'Unified AI Slop Detector',
        skillCategory: 'Comprehensive',
        severity: 'high',
        pattern: 'Silent Error Swallowing',
        description: 'Empty catch block discards failure telemetry.',
        suggestion: 'Forward exception context to error logger.',
        lineRange: { start: 5, end: 6 },
      },
      // Unrelated AI security issue on adjacent line 5 must NOT be merged/hidden under LOGIC-002
      {
        file: 'src/app.ts',
        skillName: 'Security Vibe Detector',
        skillCategory: 'Security',
        severity: 'critical',
        pattern: 'Hardcoded JWT Signing Secret',
        description: 'Static fallback secret key embedded in source.',
        suggestion: 'Load signing key from secret manager.',
        lineRange: { start: 5, end: 6 },
      },
    ];

    const grouped = groupHybridFindings(localIssues, aiFindings);

    expect(grouped.rawLocalCount).toBe(2);
    expect(grouped.rawAiCount).toBe(2);
    expect(grouped.mergedCount).toBe(1);
    expect(grouped.localOnlyCount).toBe(1);
    expect(grouped.aiOnlyCount).toBe(1);
    expect(grouped.totalUniqueCount).toBe(3);

    const mergedCatch = grouped.findings.find((f) => f.ruleId === 'LOGIC-002');
    expect(mergedCatch).toBeDefined();
    expect(mergedCatch!.kind).toBe('merged');
    expect(mergedCatch!.primarySource).toBe('local');
    expect(mergedCatch!.aiNotes).toHaveLength(1);
    expect(mergedCatch!.aiNotes[0].description).toContain('discards failure telemetry');
    expect(mergedCatch!.aiNotes[0].suggestion).toContain('error logger');

    const aiOnlySecret = grouped.findings.find(
      (f) => f.kind === 'ai-only' && f.title === 'Hardcoded JWT Signing Secret'
    );
    expect(aiOnlySecret).toBeDefined();
    expect(aiOnlySecret!.primarySource).toBe('ai');
  });

  it('renders terminal snippets, standalone XSS-safe HTML with validation + filters, and keeps analyzeSource untouched', () => {
    const dir = createTempDir('antislop-int004-html-');
    const maliciousName = 'bad"><script>alert(1)</script>.ts';
    const safeSubPath = 'src/xss-sample.ts';
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, safeSubPath),
      [
        'export function renderBanner() {',
        '  const payload = "<img src=x onerror=alert(1)>";',
        '  try { return payload; } catch (e) {}',
        '}',
      ].join('\n'),
      'utf-8'
    );

    const localIssues: SlopIssue[] = [
      {
        id: 'l-1',
        ruleId: 'LOGIC-002',
        category: 'logic',
        severity: 'warning',
        message: 'Empty catch block <escaped & safe>',
        explanation: 'Empty catch on line 3.',
        location: { file: safeSubPath, line: 3, column: 25, endLine: 3, endColumn: 37 },
        remediationSuggestion: 'Handle caught exception.',
      },
    ];
    const aiFindings: AiSkillFinding[] = [
      {
        file: safeSubPath,
        skillName: 'Unified AI Slop Detector',
        skillCategory: 'Comprehensive',
        severity: 'medium',
        pattern: 'Silent Error Swallowing </script><script>alert(9)</script>',
        description: 'Empty catch loses error <svg onload=alert(1)>',
        suggestion: 'Rethrow or log safely.',
        lineRange: { start: 3, end: 3 },
      },
      {
        file: maliciousName,
        skillName: 'Security Vibe Detector',
        skillCategory: 'Security',
        severity: 'high',
        pattern: 'Script Tag Pattern',
        description: 'Injected <script>alert("ai")</script> description',
        suggestion: 'Sanitize HTML output.',
        lineRange: { start: 1, end: 1 },
      },
    ];

    const grouped = groupHybridFindings(localIssues, aiFindings);

    // Terminal output includes file paths, line numbers, highlighted snippets, and AI: label
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    renderTerminalReport(
      localIssues,
      1,
      25,
      {
        slopIndex: 12,
        grade: 'B',
        penalties: {
          artifact: 0,
          logic: 12,
          security: 0,
          tailwind: 0,
          component: 0,
          clones: 0,
          complexity: 0,
        },
      },
      {
        totalLines: 4,
        codeLines: 4,
        commentLines: 0,
        functionCount: 1,
        avgCyclomaticComplexity: 1,
        maxCyclomaticComplexity: 1,
        maxNestingDepth: 1,
        duplicateBlockCount: 0,
        narratorCommentCount: 0,
        fixableIssueCount: 0,
      },
      {
        targetPath: dir,
        groupedReport: grouped,
      }
    );
    const termText = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(termText).toContain('src/xss-sample.ts:3:25');
    expect(termText).toContain('try { return payload; } catch (e) {}');
    expect(termText).toContain('AI:');
    expect(termText).toContain('AI Suggestion:');

    const html = generateHtmlReport({
      targetPath: dir,
      totalFiles: 1,
      durationMs: 25,
      score: {
        slopIndex: 12,
        grade: 'B',
        penalties: {
          artifact: 0,
          logic: 12,
          security: 0,
          tailwind: 0,
          component: 0,
          clones: 0,
          complexity: 0,
        },
      },
      metrics: {
        totalLines: 4,
        codeLines: 4,
        commentLines: 0,
        functionCount: 1,
        avgCyclomaticComplexity: 1,
        maxCyclomaticComplexity: 1,
        maxNestingDepth: 1,
        duplicateBlockCount: 0,
        narratorCommentCount: 0,
        fixableIssueCount: 0,
      },
      issues: localIssues,
      groupedReport: grouped,
      validation: {
        authorized: true,
        passed: false,
        totalCommands: 1,
        passedCommands: 0,
        failedCommands: 1,
        timedOutCommands: 0,
        durationMs: 10,
        results: [
          {
            command: 'tsc --noEmit <script>alert(3)</script>',
            cwd: dir,
            passed: false,
            exitCode: 2,
            signal: null,
            timedOut: false,
            durationMs: 10,
            stdout: '',
            stderr: '',
            diagnostics: [
              {
                code: 'TS2304',
                category: 'typescript',
                severity: 'error',
                file: 'src/xss-sample.ts',
                line: 2,
                originalMessage: 'Cannot find <script>alert(4)</script>',
                plainEnglish: 'Name is not declared.',
                suggestion: 'Declare the identifier.',
              },
            ],
          },
        ],
        diagnostics: [],
      },
    });

    // Visual structure checks
    expect(html).toContain('12/100');
    expect(html).toContain('Grade B');
    expect(html).toContain('Code Validation');
    expect(html).toContain('data-filter-sev');
    expect(html).toContain('data-filter-kind');
    expect(html).toContain('href="#file-');
    expect(html).toContain('<pre class="snippet mono">');
    expect(html).toContain('class="code-line is-hit"');
    expect(html).toContain('<mark class="code-hit">');
    expect(html).toContain('Local + AI');
    expect(html).toContain('AI:');

    // Strict XSS & standalone constraints
    expect(html).not.toContain('acquireVsCodeApi');
    expect(html).not.toMatch(/<script\s+src=/i);
    expect(html).not.toContain('alert(1)</script>');
    expect(html).not.toContain('alert(2)</script>');
    expect(html).not.toContain('<script>alert(3)</script>');
    expect(html).not.toContain('<script>alert(4)</script>');
    expect(html).not.toContain('<script>alert(9)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;script&gt;alert(3)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');

    // Public library analyzeSource must NEVER trigger AI/HTML/fetch
    const libFetchSpy = vi.fn();
    globalThis.fetch = libFetchSpy as unknown as typeof fetch;
    const libRes = analyzeSource(
      'export function demo() { try { return 1; } catch (e) {} }\n',
      'demo.ts'
    );
    expect(libRes.issues.some((i) => i.ruleId === 'LOGIC-002')).toBe(true);
    expect(libFetchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'antislop-report.html'))).toBe(false);
  });

  it('writes antislop-report.html by default on interactive CLI scans, supports --format html & custom paths, and preserves JSON & CI behavior', () => {
    const dir = createTempDir('antislop-int004-cli-');
    const ws = path.join(dir, 'project');
    const interactiveCwd = path.join(dir, 'cwd-interactive');
    const ciCwd = path.join(dir, 'cwd-ci');
    const customCwd = path.join(dir, 'cwd-custom');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(interactiveCwd, { recursive: true });
    fs.mkdirSync(ciCwd, { recursive: true });
    fs.mkdirSync(customCwd, { recursive: true });

    fs.writeFileSync(
      path.join(ws, 'sample.ts'),
      'export function bad(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    // Non-CI interactive default scan generates antislop-report.html cleanly
    const cleanEnv = { ...process.env };
    delete cleanEnv.CI;
    delete cleanEnv.GITHUB_ACTIONS;
    delete cleanEnv.CONTINUOUS_INTEGRATION;
    delete cleanEnv.GEMINI_API_KEY;
    delete cleanEnv.GOOGLE_API_KEY;
    const isolatedHome = path.join(dir, '.antislop-isolated');
    cleanEnv.ANTISLOP_HOME = isolatedHome;
    cleanEnv.ANTISLOP_AI_CONSENT_FILE = path.join(isolatedHome, 'consent.json');
    cleanEnv.ANTISLOP_COMMAND_AUTH_FILE = path.join(isolatedHome, 'command-auth.json');

    const interactiveStdout = execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', ws],
      { cwd: interactiveCwd, encoding: 'utf-8', env: cleanEnv }
    );
    const defaultHtmlPath = path.join(interactiveCwd, 'antislop-report.html');
    expect(fs.existsSync(defaultHtmlPath)).toBe(true);
    expect(interactiveStdout).toContain('sample.ts:1');
    expect(fs.readFileSync(defaultHtmlPath, 'utf-8')).toContain('LOGIC-001');

    // Explicit --format html with custom -o output path
    const customHtmlRel = path.join('nested', 'custom-out.html');
    execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', ws, '--format', 'html', '-o', customHtmlRel],
      { cwd: customCwd, encoding: 'utf-8', env: cleanEnv }
    );
    const customHtmlAbs = path.join(customCwd, customHtmlRel);
    expect(fs.existsSync(customHtmlAbs)).toBe(true);
    expect(fs.readFileSync(customHtmlAbs, 'utf-8')).toContain('Deterministic Slop Index');

    // Explicit machine-readable --format json preserves raw fields & does NOT write default HTML
    const jsonStdout = execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', ws, '--format', 'json'],
      { cwd: ciCwd, encoding: 'utf-8', env: cleanEnv }
    );
    const parsedJson = JSON.parse(jsonStdout);
    expect(parsedJson.score).toBeDefined();
    expect(parsedJson.gateResult).toBeDefined();
    expect(Array.isArray(parsedJson.issues)).toBe(true);
    expect(fs.existsSync(path.join(ciCwd, 'antislop-report.html'))).toBe(false);

    // CI=true default terminal scan does NOT write unexpected antislop-report.html
    execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', ws],
      {
        cwd: ciCwd,
        encoding: 'utf-8',
        env: { ...cleanEnv, CI: 'true' },
      }
    );
    expect(fs.existsSync(path.join(ciCwd, 'antislop-report.html'))).toBe(false);
  }, 25000);
});
