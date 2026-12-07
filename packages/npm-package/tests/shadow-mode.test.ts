import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveredFile, SlopIssue, WorkerBatchTask } from '@anti-slop/shared';
import * as parserModule from '../src/ast/parser';
import {
  compileRulePack,
  loadRulePack,
  resolveDefaultShadowRulePackPath,
  type RulePack,
} from '../src/knowledge';
import { runScanPipeline } from '../src/orchestrator';
import { generateJsonReport } from '../src/reporter/json';
import { WorkerPool, type LocalWorkerBatchResult } from '../src/workers';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const DIST_LOADER_PATH = path.join(PACKAGE_ROOT, 'dist', 'knowledge', 'loader.js');
const DIST_RULE_ASSET_PATH = path.join(PACKAGE_ROOT, 'dist', 'rules', 'structural-v0.2.json');
const SRC_RULE_ASSET_PATH = path.join(PACKAGE_ROOT, 'rules', 'structural-v0.2.json');
const KIT_RULE_ASSET_PATH = path.join(
  PACKAGE_ROOT,
  'research',
  'antislop-rule-kit-v0.2',
  'poc-10.json'
);

const tempDirs: string[] = [];

const CLI_SECRET_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTISLOP_TOKEN',
  'ANTISLOP_DASHBOARD_URL',
  'ANTISLOP_AUTH_FILE',
  'ANTISLOP_AI_CONSENT_FILE',
  'ANTISLOP_COMMAND_AUTH_FILE',
] as const;

function isolatedCliEnv(homeDir: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of CLI_SECRET_ENV_KEYS) delete env[key];
  env.ANTISLOP_HOME = homeDir;
  env.ANTISLOP_AUTH_FILE = path.join(homeDir, 'auth.json');
  env.ANTISLOP_AI_CONSENT_FILE = path.join(homeDir, 'consent.json');
  env.ANTISLOP_COMMAND_AUTH_FILE = path.join(homeDir, 'command-auth.json');
  return env;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDiscoveredFile(baseDir: string, relativePath: string): DiscoveredFile {
  const absolutePath = path.join(baseDir, relativePath);
  const stat = fs.statSync(absolutePath);
  return {
    absolutePath,
    relativePath,
    extension: path.extname(relativePath),
    sizeBytes: stat.size,
  };
}

function stripIssueIds(issues: readonly SlopIssue[]) {
  return issues.map(({ id: _id, ...rest }) => rest);
}

function normalizeBatchShadow(result: LocalWorkerBatchResult) {
  const sr = result.shadowResult;
  if (!sr) return undefined;
  return {
    ...sr,
    findings: stripIssueIds(
      [...sr.findings].sort(
        (a, b) =>
          a.location.file.localeCompare(b.location.file) ||
          a.location.line - b.location.line ||
          a.location.column - b.location.column ||
          a.ruleId.localeCompare(b.ruleId)
      )
    ),
    suppressedFindings: stripIssueIds(
      [...sr.suppressedFindings].sort(
        (a, b) =>
          a.location.file.localeCompare(b.location.file) ||
          a.location.line - b.location.line ||
          a.ruleId.localeCompare(b.ruleId)
      )
    ),
    incompleteFiles: [...sr.incompleteFiles].sort((a, b) => a.file.localeCompare(b.file)),
    skippedFiles: [...sr.skippedFiles].sort((a, b) => a.localeCompare(b)),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ENGINE-004 declarative shadow mode integration', () => {
  it('protects compiledPack.rulesByEntryKind against runtime mutation', () => {
    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);
    if (!loaded.ok || !loaded.pack) {
      throw new Error('Expected default rule pack to load');
    }

    const compiled = compileRulePack(loaded.pack);
    expect(Object.isFrozen(compiled.rulesByEntryKind)).toBe(true);
    expect(compiled.rulesByEntryKind instanceof Map).toBe(false);

    // Mutating map methods must not exist
    const maybeMutableMap = compiled.rulesByEntryKind as unknown as Record<string, unknown>;
    expect(maybeMutableMap.set).toBeUndefined();
    expect(maybeMutableMap.delete).toBeUndefined();
    expect(maybeMutableMap.clear).toBeUndefined();

    expect(() => {
      (compiled.rulesByEntryKind as unknown as Map<string, unknown>).set('Identifier', []);
    }).toThrow(TypeError);

    // Read APIs remain functional and returned rule buckets are frozen
    const firstKey = Array.from(compiled.rulesByEntryKind.keys())[0];
    expect(firstKey).toBeTruthy();
    const bucket = compiled.rulesByEntryKind.get(firstKey!);
    expect(bucket).toBeDefined();
    expect(Object.isFrozen(bucket)).toBe(true);
    expect(() => {
      (bucket as unknown[]).push({});
    }).toThrow(TypeError);
  });

  it('keeps default scan behavior, scoring, gates, and autofixes identical when --shadow is omitted', async () => {
    const workspace = makeTempDir('antislop-shadow-isolation-');
    const sourceContent = [
      '// @ts-ignore',
      'export function demo(input: any) {',
      '  console.log(input);',
      '  try {',
      '    return input == null ? 1 : 2;',
      '  } catch (e) {}',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(workspace, 'sample.ts'), sourceContent, 'utf-8');

    const baseline = await runScanPipeline({
      targetPath: workspace,
      concurrency: 1,
    });
    expect(baseline.shadow).toBeUndefined();

    const withShadow = await runScanPipeline({
      targetPath: workspace,
      concurrency: 1,
      shadow: true,
    });

    expect(stripIssueIds(withShadow.issues)).toEqual(stripIssueIds(baseline.issues));
    expect(withShadow.score).toEqual(baseline.score);
    expect(withShadow.metrics).toEqual(baseline.metrics);
    expect(withShadow.gateResult).toEqual(baseline.gateResult);

    expect(withShadow.shadow).toBeDefined();
    expect(withShadow.shadow!.complete).toBe(true);
    expect(withShadow.shadow!.findings.length).toBeGreaterThan(0);

    // Verify autofix does NOT apply shadow findings
    const fixWorkspaceA = makeTempDir('antislop-shadow-fix-a-');
    const fixWorkspaceB = makeTempDir('antislop-shadow-fix-b-');
    fs.writeFileSync(path.join(fixWorkspaceA, 'sample.ts'), sourceContent, 'utf-8');
    fs.writeFileSync(path.join(fixWorkspaceB, 'sample.ts'), sourceContent, 'utf-8');

    const fixBaseline = await runScanPipeline({
      targetPath: fixWorkspaceA,
      concurrency: 1,
      fix: true,
    });
    const fixWithShadow = await runScanPipeline({
      targetPath: fixWorkspaceB,
      concurrency: 1,
      fix: true,
      shadow: true,
    });

    expect({
      ...fixWithShadow.fixResult,
      appliedIssues: stripIssueIds(fixWithShadow.fixResult?.appliedIssues ?? []),
      skippedIssues: stripIssueIds(fixWithShadow.fixResult?.skippedIssues ?? []),
    }).toEqual({
      ...fixBaseline.fixResult,
      appliedIssues: stripIssueIds(fixBaseline.fixResult?.appliedIssues ?? []),
      skippedIssues: stripIssueIds(fixBaseline.fixResult?.skippedIssues ?? []),
    });
    expect(fs.readFileSync(path.join(fixWorkspaceB, 'sample.ts'), 'utf-8')).toBe(
      fs.readFileSync(path.join(fixWorkspaceA, 'sample.ts'), 'utf-8')
    );

    // JSON report omits shadow key unless provided
    const jsonDefault = JSON.parse(
      generateJsonReport(
        baseline.issues,
        baseline.totalProcessedFiles,
        baseline.totalDurationMs,
        baseline.score,
        baseline.metrics,
        workspace
      )
    );
    expect('shadow' in jsonDefault).toBe(false);

    const jsonShadow = JSON.parse(
      generateJsonReport(
        withShadow.issues,
        withShadow.totalProcessedFiles,
        withShadow.totalDurationMs,
        withShadow.score,
        withShadow.metrics,
        workspace,
        { shadow: withShadow.shadow }
      )
    );
    expect(jsonShadow.shadow).toBeDefined();
    expect(jsonShadow.shadow.packId).toBe(withShadow.shadow!.packId);
  }, 15000);

  it('parses each file once and reuses the parsed AST and LineMap in inline shadow execution', async () => {
    const workspace = makeTempDir('antislop-shadow-single-parse-');
    const fileA = path.join(workspace, 'a.ts');
    const fileB = path.join(workspace, 'b.ts');
    fs.writeFileSync(fileA, 'export const a: any = 1;\n', 'utf-8');
    fs.writeFileSync(fileB, 'export const b = (x: unknown) => x == null;\n', 'utf-8');

    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);
    const parseSpy = vi.spyOn(parserModule, 'parseSource');

    const inlinePool = new WorkerPool(
      1,
      path.join(os.tmpdir(), 'nonexistent-worker-script-for-inline.js'),
      { shadowPack: loaded.pack! }
    );
    const task: WorkerBatchTask = {
      batchId: 0,
      files: [makeDiscoveredFile(workspace, 'a.ts'), makeDiscoveredFile(workspace, 'b.ts')],
      verbose: false,
    };

    try {
      await inlinePool.initialize();
      const [res] = (await inlinePool.executeBatches([task])) as LocalWorkerBatchResult[];
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(res.shadowResult).toBeDefined();
      expect(res.shadowResult!.evaluatedFilesCount).toBe(2);
      expect(res.shadowResult!.findings.length).toBeGreaterThan(0);
    } finally {
      await inlinePool.terminate();
    }
  });

  it('maintains parity between compiled worker-thread execution and inline fallback', async () => {
    const workspace = makeTempDir('antislop-shadow-parity-');
    fs.writeFileSync(
      path.join(workspace, 'one.ts'),
      [
        '// @ts-ignore',
        'export function fn(x: any) {',
        '  // antislop-ignore-next-line',
        '  const ignored: any = 1;',
        '  return x == null ? ignored : x;',
        '}',
        '',
      ].join('\n'),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(workspace, 'two.tsx'),
      [
        'import React from "react";',
        'export function Card({ title }: { title: any }) {',
        '  return <div>{title}</div>;',
        '}',
        '',
      ].join('\n'),
      'utf-8'
    );

    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);
    const files = [
      makeDiscoveredFile(workspace, 'one.ts'),
      makeDiscoveredFile(workspace, 'two.tsx'),
    ];
    const batches: WorkerBatchTask[] = [{ batchId: 0, files, verbose: false }];

    const workerPool = new WorkerPool(1, undefined, { shadowPack: loaded.pack! });
    const inlinePool = new WorkerPool(
      1,
      path.join(os.tmpdir(), 'nonexistent-worker-force-inline.js'),
      { shadowPack: loaded.pack! }
    );

    let workerResults: LocalWorkerBatchResult[];
    let inlineResults: LocalWorkerBatchResult[];

    try {
      await workerPool.initialize();
      workerResults = (await workerPool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await workerPool.terminate();
    }

    try {
      await inlinePool.initialize();
      inlineResults = (await inlinePool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await inlinePool.terminate();
    }

    expect(workerResults).toHaveLength(1);
    expect(inlineResults).toHaveLength(1);
    expect(stripIssueIds(workerResults[0].issues)).toEqual(
      stripIssueIds(inlineResults[0].issues)
    );
    expect(normalizeBatchShadow(workerResults[0])).toEqual(
      normalizeBatchShadow(inlineResults[0])
    );
  });

  it('rejects invalid or missing shadow rule packs before starting workers', async () => {
    const workspace = makeTempDir('antislop-shadow-invalid-pack-');
    fs.writeFileSync(path.join(workspace, 'index.ts'), 'export const x = 1;\n', 'utf-8');

    const badPackPath = path.join(workspace, 'bad-pack.json');
    fs.writeFileSync(
      badPackPath,
      JSON.stringify({ packId: 'broken', schemaVersion: '0.2.0', rules: [{ ruleId: 'BAD' }] }),
      'utf-8'
    );

    const initSpy = vi.spyOn(WorkerPool.prototype, 'initialize');

    await expect(
      runScanPipeline({
        targetPath: workspace,
        shadow: true,
        shadowPackPath: badPackPath,
      })
    ).rejects.toThrow(/Invalid shadow rule pack/);

    await expect(
      runScanPipeline({
        targetPath: workspace,
        shadow: true,
        shadowPackPath: path.join(workspace, 'does-not-exist.json'),
      })
    ).rejects.toThrow(/Invalid shadow rule pack/);

    expect(initSpy).not.toHaveBeenCalled();
  });

  it('explicitly reports parse failures, budget-incomplete files, and skipped ineligible files', async () => {
    const workspace = makeTempDir('antislop-shadow-incomplete-');
    fs.writeFileSync(path.join(workspace, 'broken.ts'), 'export const = ;\n', 'utf-8');
    fs.writeFileSync(path.join(workspace, 'valid.ts'), 'export const v: any = 42;\n', 'utf-8');
    fs.writeFileSync(path.join(workspace, 'styles.css'), 'body { color: red; }\n', 'utf-8');

    const parseFailResult = await runScanPipeline({
      targetPath: workspace,
      concurrency: 1,
      shadow: true,
    });

    expect(parseFailResult.shadow).toBeDefined();
    expect(parseFailResult.shadow!.complete).toBe(false);
    expect(parseFailResult.shadow!.incompleteFiles.some((f) => f.file.endsWith('broken.ts') && f.reason === 'PARSE_ERROR')).toBe(true);
    expect(
      parseFailResult.shadow!.diagnostics.some(
        (d) => d.code === 'SHADOW_PARSE_ERROR' && d.file?.endsWith('broken.ts')
      )
    ).toBe(true);

    // Budget exhaustion discards partial findings for the incomplete file and sets complete = false
    const budgetWorkspace = makeTempDir('antislop-shadow-budget-');
    fs.writeFileSync(
      path.join(budgetWorkspace, 'dense.ts'),
      'export function f(a: any, b: any, c: any) { return a == null ? b : c; }\n',
      'utf-8'
    );

    const budgetResult = await runScanPipeline({
      targetPath: budgetWorkspace,
      concurrency: 1,
      shadow: true,
      shadowRuntimeLimits: { maxRuleOperationsPerFile: 4 },
    });

    expect(budgetResult.shadow).toBeDefined();
    expect(budgetResult.shadow!.complete).toBe(false);
    expect(budgetResult.shadow!.findings).toEqual([]);
    expect(budgetResult.shadow!.incompleteFiles).toHaveLength(1);
    expect(budgetResult.shadow!.diagnostics.some((d) => d.code === 'SHADOW_INCOMPLETE_EVALUATION')).toBe(
      true
    );

    // Files with zero eligible rules for the active pack are reported in skippedFiles
    const basePackLoaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(basePackLoaded.ok).toBe(true);
    const basePack = basePackLoaded.pack!;
    const tsxOnlyPack: RulePack = {
      ...basePack,
      packId: 'tsx-only-test-pack',
      rules: [
        {
          ...basePack.rules[0],
          languages: ['tsx'],
        },
      ],
    };
    const tsxOnlyPackPath = path.join(workspace, 'tsx-only-pack.json');
    fs.writeFileSync(tsxOnlyPackPath, JSON.stringify(tsxOnlyPack), 'utf-8');
    const validatedTsxPack = loadRulePack(tsxOnlyPackPath);
    expect(validatedTsxPack.ok).toBe(true);

    const skippedResult = await runScanPipeline({
      targetPath: path.join(workspace, 'valid.ts'),
      concurrency: 1,
      shadow: true,
      shadowPackPath: tsxOnlyPackPath,
    });
    expect(skippedResult.shadow).toBeDefined();
    expect(skippedResult.shadow!.complete).toBe(true);
    expect(skippedResult.shadow!.skippedFiles).toEqual(['valid.ts']);
    expect(skippedResult.shadow!.evaluatedFilesCount).toBe(0);
  }, 15000);

  it('ships and resolves the compiled dist rule asset cleanly and supports CLI --shadow JSON output', () => {
    expect(fs.existsSync(DIST_RULE_ASSET_PATH)).toBe(true);
    expect(fs.readFileSync(DIST_RULE_ASSET_PATH, 'utf-8')).toBe(
      fs.readFileSync(SRC_RULE_ASSET_PATH, 'utf-8')
    );
    expect(fs.readFileSync(DIST_RULE_ASSET_PATH, 'utf-8')).toBe(
      fs.readFileSync(KIT_RULE_ASSET_PATH, 'utf-8')
    );

    const requireFromHere = createRequire(__filename);
    const distLoader = requireFromHere(DIST_LOADER_PATH) as {
      resolveDefaultShadowRulePackPath: () => string;
      loadRulePack: (p: string) => { ok: boolean; pack?: { packId: string; rules: unknown[] } };
    };
    const resolvedFromDist = distLoader.resolveDefaultShadowRulePackPath();
    expect(path.resolve(resolvedFromDist)).toBe(path.resolve(DIST_RULE_ASSET_PATH));

    const loadedFromDist = distLoader.loadRulePack(resolvedFromDist);
    expect(loadedFromDist.ok).toBe(true);
    expect(loadedFromDist.pack?.packId).toBe('antislop-structural-poc');
    expect(loadedFromDist.pack?.rules).toHaveLength(10);

    const cliWorkspace = makeTempDir('antislop-shadow-cli-');
    fs.writeFileSync(
      path.join(cliWorkspace, 'app.ts'),
      'export function run(v: any) { return v == null; }\n',
      'utf-8'
    );

    const normalStdout = execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', cliWorkspace, '--format', 'json'],
      {
        encoding: 'utf-8',
        env: isolatedCliEnv(makeTempDir('antislop-shadow-normal-home-')),
      }
    );
    const normalJson = JSON.parse(normalStdout);
    expect('shadow' in normalJson).toBe(false);

    const shadowStdout = execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', cliWorkspace, '--shadow', '--format', 'json'],
      {
        encoding: 'utf-8',
        env: isolatedCliEnv(makeTempDir('antislop-shadow-shadow-home-')),
      }
    );
    const shadowJson = JSON.parse(shadowStdout);
    expect(stripIssueIds(shadowJson.issues)).toEqual(stripIssueIds(normalJson.issues));
    expect(shadowJson.shadow).toBeDefined();
    expect(shadowJson.shadow.complete).toBe(true);
    expect(shadowJson.shadow.packId).toBe('antislop-contextual-kb004-rc1');
    expect(shadowJson.shadow.findings.length).toBeGreaterThan(0);

    // Explicit --shadow-pack override continues to execute custom v0.2 packs
    const customShadowStdout = execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', cliWorkspace, '--shadow', '--shadow-pack', DIST_RULE_ASSET_PATH, '--format', 'json'],
      {
        encoding: 'utf-8',
        env: isolatedCliEnv(makeTempDir('antislop-shadow-custom-home-')),
      }
    );
    const customShadowJson = JSON.parse(customShadowStdout);
    expect(customShadowJson.shadow.complete).toBe(true);
    expect(customShadowJson.shadow.packId).toBe('antislop-structural-poc');
  });
});
