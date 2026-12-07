import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAiHotspotAnalysis, resetCliVscodeRuntime } from '../src/ai';
import { createEmptySlopScore } from '../src/analysis/coverage';
import { parseSource } from '../src/ast/parser';
import { runScanPipeline } from '../src/orchestrator';
import { cliFileTypeRegistry, defaultFileTypeRegistry } from '../src/discovery/file-types';
import { discoverFiles } from '../src/discovery/discoverer';
import { generateHtmlReport } from '../src/reporter/html';
import { generateJsonReport } from '../src/reporter/json';
import { renderTerminalReport } from '../src/reporter/terminal';
import { uploadPipelineResult } from '../src/reporter/uploader';
import { runVerifiedRefactor } from '../src/refactor';

const TEMP_DIRS: string[] = [];
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV: Record<string, string | undefined> = {};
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
];
const mockGeminiKey = (suffix: string): string => `AIza${suffix}`;

function makeTempDir(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-002b-'));
  TEMP_DIRS.push(directory);
  return directory;
}

function writeSource(root: string, files: Record<string, string>): void {
  for (const [relativePath, source] of Object.entries(files)) {
    const absolutePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, source, 'utf-8');
  }
}

function geminiResponse(payload: unknown): Response {
  return new Response(
    JSON.stringify({
      candidates: [{
        content: {
          role: 'model',
          parts: [{ text: JSON.stringify(payload) }],
        },
      }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    ORIGINAL_ENV[key] = process.env[key];
    delete process.env[key];
  }
  process.env.ANTISLOP_HOME = makeTempDir();
  process.env.ANTISLOP_AUTH_FILE = path.join(process.env.ANTISLOP_HOME, 'auth.json');
  process.env.ANTISLOP_AI_CONSENT_FILE = path.join(process.env.ANTISLOP_HOME, 'consent.json');
  process.env.ANTISLOP_COMMAND_AUTH_FILE = path.join(process.env.ANTISLOP_HOME, 'command-auth.json');
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  resetCliVscodeRuntime();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
  for (const directory of TEMP_DIRS.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('RELEASE-002B multilingual AI coverage', () => {
  it('discovers requested AI languages without expanding the shared/default registry', async () => {
    const root = makeTempDir();
    writeSource(root, {
      'main.py': 'def main():\n    pass\n',
      'core.c': 'int main(void) { return 0; }\n',
      'core.h': '#pragma once\n',
      'core.cc': 'int run() { return 1; }\n',
      'core.cpp': 'int run() { return 1; }\n',
      'App.java': 'class App {}\n',
      'main.go': 'package main\n',
      'src/lib.rs': 'fn main() {}\n',
      'old.rb': 'puts "not supported"\n',
      'image.png': 'not source',
    });

    const result = await discoverFiles(
      { targetPath: root },
      cliFileTypeRegistry
    );
    const extensions = result.files.map((file) => file.extension).sort();

    expect(extensions).toEqual([
      '.c', '.cc', '.cpp', '.go', '.h', '.java', '.py', '.rb', '.rs',
    ]);
    expect(defaultFileTypeRegistry.isSupported('main.py')).toBe(false);
    expect(cliFileTypeRegistry.isSupported('main.py')).toBe(true);
    expect(cliFileTypeRegistry.getDefinition('old.rb')?.label).toContain('unsupported');
  });

  it('keeps deterministic AST analysis JS/TS-only and reports mixed-language coverage', async () => {
    const root = makeTempDir();
    writeSource(root, {
      'src/main.ts': 'export const value = 1;\n',
      'src/main.py': 'def value():\n    return 1\n',
      'src/legacy.rb': 'def value; 1; end\n',
    });

    const pythonParse = parseSource('def value():\n    return 1\n', 'main.py');
    expect(pythonParse.ast).toBeNull();
    expect(pythonParse.error).toMatch(/JavaScript\/TypeScript only/i);
    expect(parseSource('export const value = 1;', 'main.ts').ast).not.toBeNull();

    const result = await runScanPipeline({ targetPath: root, concurrency: 1 });
    expect(result.coverage).toMatchObject({
      discoveredFiles: 3,
      locallyAnalyzedFiles: 1,
      localUnsupportedFiles: 2,
      localFailedFiles: 0,
      aiEligibleFiles: 2,
      aiUnsupportedFiles: 1,
      deterministicAvailable: true,
    });
    expect(result.coverage.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'src/main.py', localStatus: 'unsupported', aiStatus: 'not_requested' }),
      expect.objectContaining({ file: 'src/legacy.rb', localStatus: 'unsupported', aiStatus: 'unsupported' }),
      expect.objectContaining({ file: 'src/main.ts', localStatus: 'analyzed' }),
    ]));
    expect(result.score).not.toBeNull();
    expect(result.gateResult).not.toBeNull();
  });

  it('marks no-AST projects unavailable in reports and omits invented dashboard scores', async () => {
    const root = makeTempDir();
    writeSource(root, {
      'service.py': 'def handler():\n    return None\n',
      'legacy.rb': 'def handler; nil; end\n',
    });
    const result = await runScanPipeline({ targetPath: root, concurrency: 1 });

    expect(result.score).toBeNull();
    expect(result.gateResult).toBeNull();
    expect(result.coverage.deterministicAvailable).toBe(false);
    const json = JSON.parse(generateJsonReport(
      result.issues,
      result.totalProcessedFiles,
      result.totalDurationMs,
      result.score,
      result.metrics,
      root,
      { gateResult: result.gateResult, coverage: result.coverage }
    ));
    expect(json.score).toBeNull();
    expect(json.gateResult).toBeNull();
    expect(json.coverage.files).toHaveLength(2);
    expect(json.coverage.files.every((file: { localStatus: string }) => file.localStatus === 'unsupported')).toBe(true);

    const html = generateHtmlReport({
      targetPath: root,
      totalFiles: result.totalProcessedFiles,
      durationMs: result.totalDurationMs,
      score: result.score,
      metrics: result.metrics,
      issues: result.issues,
      gateResult: result.gateResult,
      coverage: result.coverage,
    });
    expect(html).toContain('No Eligible AST Files');
    expect(html).toContain('Language Coverage');
    expect(html).not.toContain('Grade A');

    const terminalOutput: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
      terminalOutput.push(values.join(' '));
    });
    renderTerminalReport(
      result.issues,
      result.totalProcessedFiles,
      result.totalDurationMs,
      result.score ?? undefined,
      result.metrics,
      { coverage: result.coverage }
    );
    expect(terminalOutput.join('\n')).toMatch(/Slop Index: N\/A/i);
    expect(terminalOutput.join('\n')).toMatch(/unsupported/i);
    expect(terminalOutput.join('\n')).not.toMatch(/your code looks clean/i);

    let uploadedBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      uploadedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ scanRunId: 'run-test', projectId: 'project-test', issueCount: 0, status: 'ok' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;
    await uploadPipelineResult(root, result, {
      upload: 'https://dashboard.example.test',
      token: 'as_live_test_token',
    });
    expect(uploadedBody?.vibeScore).toBeUndefined();
    expect(uploadedBody?.metadata).toMatchObject({
      deterministicAnalysis: 'unavailable',
      coverage: { discoveredFiles: 2, localUnsupportedFiles: 2 },
    });
  });

  it('analyzes eligible Python with the existing unified Gemini skill and skips unsupported Ruby', async () => {
    const root = makeTempDir();
    writeSource(root, {
      'main.py': 'def handler():\n    print("debug")\n',
      'legacy.rb': 'def handler; puts "debug"; end\n',
    });
    const discovery = await discoverFiles({ targetPath: root }, cliFileTypeRegistry);
    const seenRequestBodies: string[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenRequestBodies.push(String(init?.body ?? ''));
      return geminiResponse({
        score: 0.1,
        summary: 'No significant issues.',
        patterns: [],
        findings: [],
      });
    }) as typeof fetch;

    const report = await runAiHotspotAnalysis({
      consent: true,
      apiKey: mockGeminiKey('MockedMultilingualKey'),
      discoveredFiles: discovery.files,
      localIssues: [],
      localScore: createEmptySlopScore(),
      maxFiles: 1,
      localAnalysisUnavailable: true,
      skills: ['unified'],
    });

    expect(report.coverage).toMatchObject({
      totalEligibleFiles: 1,
      selectedFiles: 1,
      successfulFiles: 1,
    });
    expect(report.hotspotFiles).toEqual([]);
    expect(report.cleanSampleFiles).toEqual(['main.py']);
    expect(report.analyzedFiles.map((file) => file.file)).toEqual(['main.py']);
    expect(seenRequestBodies.join('\n')).toContain('def handler()');
    expect(seenRequestBodies.join('\n')).not.toContain('legacy.rb');
  });

  it('rejects deterministic fixes and verified refactoring for non-JS/TS targets', async () => {
    const root = makeTempDir();
    const pythonFile = path.join(root, 'main.py');
    writeSource(root, { 'main.py': 'def handler():\n    return None\n' });

    await expect(
      runScanPipeline({ targetPath: pythonFile, fix: true, concurrency: 1 })
    ).rejects.toThrow(/--fix only supports JavaScript\/TypeScript/i);
    await expect(
      runVerifiedRefactor(pythonFile, { consent: true })
    ).rejects.toThrow(/currently requires a JavaScript\/TypeScript file/i);
  });
});
