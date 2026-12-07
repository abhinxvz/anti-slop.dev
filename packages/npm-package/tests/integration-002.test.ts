import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureCliVscodeRuntime,
  createCliExtensionContext,
  loadExtensionAiModules,
  resetCliVscodeRuntime,
  selectAiHotspots,
} from '../src/ai';
import { runScanPipeline } from '../src/orchestrator';
import { executeCliHybridScan } from '../src/cli-hybrid';
import { generateJsonReport } from '../src/reporter/json';
import { renderAiTerminalReport } from '../src/reporter/terminal';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const DIST_EXTENSION_AI_DIR = path.join(PACKAGE_ROOT, 'dist', 'extension-ai');
const TEMP_DIRS: string[] = [];
const mockGeminiKey = (suffix: string): string => `AIza${suffix}`;
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTISLOP_HOME',
  'ANTISLOP_AI_CONSENT_FILE',
  'ANTISLOP_COMMAND_AUTH_FILE',
] as const;
let savedEnvSnapshot: Record<string, string | undefined> = {};

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

beforeEach(() => {
  savedEnvSnapshot = {};
  for (const key of ORIGINAL_ENV_KEYS) {
    savedEnvSnapshot[key] = process.env[key];
    delete process.env[key];
  }
  const isolatedHome = createTempDir('antislop-int002-home-');
  process.env.ANTISLOP_HOME = isolatedHome;
  process.env.ANTISLOP_AI_CONSENT_FILE = path.join(isolatedHome, 'consent.json');
  process.env.ANTISLOP_COMMAND_AUTH_FILE = path.join(isolatedHome, 'command-auth.json');
});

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
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }
  );
}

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
      // Best-effort temp cleanup
    }
  }
});

describe('INTEGRATION-002: build-time reuse of extension AI modules in CLI', () => {
  it('bundles compiled extension AI modules without requiring vscode at runtime and preserves all 7 skills & model chains', () => {
    const expectedFiles = [
      'models.js',
      'gemini-client.js',
      'skills/base-skill.js',
      'skills/unified-skill.js',
      'skills/chatgpt-slop-skill.js',
      'skills/claude-slop-skill.js',
      'skills/copilot-slop-skill.js',
      'skills/security-skill.js',
      'skills/architecture-skill.js',
      'skills/ui-skill.js',
      'skills/skill-manager.js',
      'skills/index.js',
    ];

    for (const rel of expectedFiles) {
      const fullPath = path.join(DIST_EXTENSION_AI_DIR, rel);
      expect(fs.existsSync(fullPath)).toBe(true);
      const compiled = fs.readFileSync(fullPath, 'utf-8');
      expect(compiled).not.toMatch(/\brequire\s*\(\s*['"]vscode['"]\s*\)/);
    }

    const { models, geminiClient, skills } = loadExtensionAiModules();
    expect(models.DEFAULT_GEMINI_MODEL).toBe('gemini-3.8-flash');
    expect(models.resolveSupportedModel('gemini-3.8-pro')).toBe('gemini-3.8-flash');
    expect(models.resolveSupportedModel('gemini-1.5-pro')).toBe('gemini-3.8-flash');
    expect(models.getFallbackModelChain('gemini-3.8-flash')).toEqual([
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-4-hydrogen',
    ]);
    expect(geminiClient.cleanApiKey('  Bearer AIzaTestKey  ')).toBe('AIzaTestKey');
    expect(geminiClient.cleanApiKey('"AIzaTestKey"')).toBe('AIzaTestKey');
    expect(geminiClient.cleanApiKey('GEMINI_API_KEY=AIzaTestKey')).toBe('AIzaTestKey');

    configureCliVscodeRuntime({});
    const sm = new skills.SkillManager('', models.DEFAULT_GEMINI_MODEL);
    const availableNames = sm.getAvailableSkills().map((s) => s.name);
    expect(availableNames).toEqual([
      'Unified AI Slop Detector',
      'ChatGPT Slop Detector',
      'Claude Slop Detector',
      'Copilot Slop Detector',
      'Security Vibe Detector',
      'Architecture Vibe Detector',
      'UI/UX Vibe Detector',
    ]);
  });

  it('keeps offline scanning default, requires explicit consent, and fails fast if API key is missing', async () => {
    const dir = createTempDir('antislop-ai-consent-');
    fs.writeFileSync(
      path.join(dir, 'hotspot.ts'),
      'export function h(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const offline = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
    });
    expect(offline.ai).toBeUndefined();
    expect(offline.issues.some((i) => i.ruleId === 'LOGIC-001')).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(
      runScanPipeline({
        targetPath: dir,
        concurrency: 1,
        ai: true,
      })
    ).rejects.toThrow(/explicit consent/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // CLI without --ai-consent must refuse with exit code 1 before any scan/network call
    const isolatedEnv = { ...process.env };
    delete isolatedEnv.GEMINI_API_KEY;
    delete isolatedEnv.GOOGLE_API_KEY;
    let cliFailed = false;
    let cliErrOutput = '';
    try {
      execFileSync(
        process.execPath,
        [DIST_CLI_PATH, 'scan', dir, '--ai'],
        { cwd: PACKAGE_ROOT, encoding: 'utf-8', stdio: 'pipe', env: isolatedEnv }
      );
    } catch (err: any) {
      cliFailed = true;
      cliErrOutput = `${err.stdout || ''}\n${err.stderr || ''}`;
    }
    expect(cliFailed).toBe(true);
    expect(cliErrOutput).toMatch(/consent/i);

    await expect(
      runScanPipeline({
        targetPath: dir,
        concurrency: 1,
        ai: true,
        aiConsent: true,
      })
    ).rejects.toThrow(/API key is not configured/i);
  }, 15000);

  it('connects AI unified scan to local hotspot selection, skips clean files, and preserves offline scores', async () => {
    const dir = createTempDir('antislop-ai-hotspots-');
    fs.writeFileSync(
      path.join(dir, 'clean.ts'),
      'export function add(a: number, b: number): number { return a + b; }\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'sloppy.ts'),
      'export function sloppy(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    const requestBodies: string[] = [];
    const requestUrls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requestUrls.push(String(url));
      requestBodies.push(typeof init?.body === 'string' ? init.body : '');
      return makeGeminiResponse({
        score: 0.65,
        summary: 'Overly nested ternary logic',
        patterns: ['AI Nested Conditional'],
        findings: [
          {
            severity: 'high',
            category: 'Logic',
            pattern: 'AI Nested Conditional',
            description: 'Nested ternary impairs readability.',
            suggestion: 'Use early returns.',
            lineRange: { start: 1, end: 1 },
          },
        ],
      });
    }) as typeof fetch;

    const baseline = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
    });
    const withAi = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
      ai: true,
      aiConsent: true,
      aiApiKey: 'Bearer "AIzaMockSecretKey"',
    });

    // Offline findings & Slop Index remain untouched
    expect(withAi.score.slopIndex).toBe(baseline.score.slopIndex);
    expect(withAi.score.grade).toBe(baseline.score.grade);
    expect(withAi.issues.map((i) => i.ruleId)).toEqual(
      baseline.issues.map((i) => i.ruleId)
    );

    // Only sloppy.ts was selected & sent to Gemini (clean.ts skipped)
    expect(withAi.ai).toBeDefined();
    expect(withAi.ai!.consented).toBe(true);
    expect(withAi.ai!.model).toBe('gemini-3.8-flash');
    expect(withAi.ai!.mode).toBe('unified');
    expect(withAi.ai!.selectedSkills).toEqual(['Unified AI Slop Detector']);
    expect(withAi.ai!.hotspotFiles).toEqual(['sloppy.ts']);
    expect(withAi.ai!.analyzedFiles).toHaveLength(1);
    expect(withAi.ai!.findings).toHaveLength(1);
    expect(withAi.ai!.findings[0]).toMatchObject({
      file: 'sloppy.ts',
      skillName: 'Unified AI Slop Detector',
      severity: 'high',
      pattern: 'AI Nested Conditional',
    });

    expect(requestUrls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
    ]);
    expect(requestBodies[0]).toContain('sloppy.ts');
    expect(requestBodies[0]).not.toContain('clean.ts');

    // Clean workspace -> 0 hotspots -> 0 Gemini calls made
    const cleanDir = createTempDir('antislop-ai-nohotspots-');
    fs.writeFileSync(
      path.join(cleanDir, 'ok.ts'),
      'export function ok(x: number): number { return x * 2; }\n',
      'utf-8'
    );
    const cleanScan = await runScanPipeline({
      targetPath: cleanDir,
      concurrency: 1,
      ai: true,
      aiConsent: true,
      aiApiKey: mockGeminiKey('MockSecretKey'),
    });
    expect(cleanScan.ai!.hotspotFiles).toEqual([]);
    expect(cleanScan.ai!.analyzedFiles).toEqual([]);
    expect(requestUrls).toHaveLength(1); // Still only 1 HTTP call total
  }, 15000);

  it('reuses GeminiService retry/503 model fallback and CLI output-channel logging adapter', async () => {
    const dir = createTempDir('antislop-ai-retry-');
    fs.writeFileSync(
      path.join(dir, 'hotspot.ts'),
      'export function bad(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'second.ts'),
      'export function second(a: boolean) { return a ? 1 : 2; }\n',
      'utf-8'
    );

    const { geminiClient, models } = loadExtensionAiModules();
    const seenUrls: string[] = [];
    const loggedMessages: string[] = [];

    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const target = String(url);
      seenUrls.push(target);
      if (target.includes('gemini-3.8-flash')) {
        return new Response(
          JSON.stringify({ error: { code: 503, message: '503 UNAVAILABLE' } }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        );
      }
      return makeGeminiResponse({
        score: 0.3,
        findings: [
          {
            severity: 'low',
            pattern: 'Fallback Success Pattern',
            description: 'Detected after fallback to 3.6 flash',
            suggestion: 'Simplify condition.',
          },
        ],
      });
    }) as typeof fetch;

    configureCliVscodeRuntime({
      geminiApiKey: 'AIzaRetryKey',
      model: models.resolveSupportedModel('gemini-3.8-pro'), // Upgrades legacy model -> gemini-3.8-flash
      logger: (msg) => loggedMessages.push(msg),
    });

    const gs = geminiClient.GeminiService.getInstance(createCliExtensionContext());
    expect(await gs.ensureInitialized()).toBe(true);
    const res = await executeCliHybridScan({
      targetPath: dir,
      concurrency: 1,
      ai: true,
      aiConsent: true,
      aiApiKey: 'AIzaRetryKey',
      deep: true,
      verbose: true,
      showProgress: false,
      skip: 'compile',
    });

    expect(seenUrls[0]).toContain('gemini-3.8-flash');
    expect(seenUrls[1]).toContain('gemini-3.6-flash');
    expect(seenUrls[2]).toContain('gemini-3.6-flash');
    expect(res.result.ai!.findings[0].pattern).toBe('Fallback Success Pattern');
    expect(res.result.ai!.configuredModel).toBe('gemini-3.8-flash');
    expect(res.result.ai!.actualModel).toBe('gemini-3.6-flash');
  }, 15000);

  it('supports skill and category selection flags and separates AI findings in JSON and terminal reports', async () => {
    const dir = createTempDir('antislop-ai-skills-');
    fs.writeFileSync(
      path.join(dir, 'risky.ts'),
      'export function risky(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    const sentPrompts: string[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      sentPrompts.push(body);
      return makeGeminiResponse({
        score: 0.5,
        findings: [
          {
            severity: 'medium',
            pattern: 'Selected Skill Pattern',
            description: 'Matched targeted skill prompt',
            suggestion: 'Apply engineering best practice.',
            lineRange: { start: 1, end: 1 },
          },
        ],
      });
    }) as typeof fetch;

    const multiSkill = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
      ai: true,
      aiConsent: true,
      aiApiKey: 'AIzaSkillKey',
      aiSkills: ['security', 'chatgpt'],
    });

    expect(multiSkill.ai!.mode).toBe('skills');
    expect(multiSkill.ai!.selectedSkills).toEqual([
      'Security Vibe Detector',
      'ChatGPT Slop Detector',
    ]);
    expect(multiSkill.ai!.findings).toHaveLength(2);
    expect(sentPrompts).toHaveLength(2);
    expect(sentPrompts[0]).toContain('VIBE-CODED SECURITY PATTERNS');
    expect(sentPrompts[1]).toContain('ChatGPT');

    // JSON report keeps deterministic issues & score unchanged and adds `ai` separately
    const jsonWithAi = JSON.parse(
      generateJsonReport(
        multiSkill.issues,
        multiSkill.totalProcessedFiles,
        multiSkill.totalDurationMs,
        multiSkill.score,
        multiSkill.metrics,
        dir,
        { ai: multiSkill.ai }
      )
    );
    expect(jsonWithAi.ai).toBeDefined();
    expect(jsonWithAi.ai.findings).toHaveLength(2);
    expect(jsonWithAi.score).toEqual(multiSkill.score);

    const jsonWithoutAi = JSON.parse(
      generateJsonReport(
        multiSkill.issues,
        multiSkill.totalProcessedFiles,
        multiSkill.totalDurationMs,
        multiSkill.score,
        multiSkill.metrics,
        dir
      )
    );
    expect(jsonWithoutAi.ai).toBeUndefined();

    // Terminal report renders AI section cleanly
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    renderAiTerminalReport(multiSkill.ai!);
    const printed = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(printed).toContain('AI Slop Audit');
    expect(printed).toContain('Selected Skill Pattern');
    expect(printed).toContain('Security Vibe Detector');
    expect(printed).toContain('→ Apply engineering best practice.');

    // Invalid skill rejects cleanly without touching Gemini
    await expect(
      runScanPipeline({
        targetPath: dir,
        concurrency: 1,
        ai: true,
        aiConsent: true,
        aiApiKey: 'AIzaSkillKey',
        aiSkills: ['nonexistent-skill'],
      })
    ).rejects.toThrow(/Unknown AI skill/i);

    // Hotspot selector helper respects slopIndex >= 20 fallback threshold
    const syntheticHotspots = selectAiHotspots(
      multiSkill.discovery.files,
      [],
      { ...multiSkill.score, slopIndex: 25 },
      5
    );
    expect(syntheticHotspots).toHaveLength(1);
    expect(syntheticHotspots[0].file.relativePath).toBe('risky.ts');
  }, 15000);
});
