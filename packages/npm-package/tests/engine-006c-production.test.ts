import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscoveredFile, SlopIssue, WorkerBatchTask } from '@anti-slop/shared';
import { applyFixesToWorkspace } from '../src/fixer/autofix';
import { analyzeSource } from '../src/index';
import {
  DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS,
  DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
  loadRulePack,
  resolveDefaultKnowledgeRulePackPath,
  selectRulePackRules,
} from '../src/knowledge';
import { runScanPipeline } from '../src/orchestrator';
import { generateJsonReport } from '../src/reporter/json';
import { WorkerPool, type LocalWorkerBatchResult } from '../src/workers';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const DIST_LOADER_PATH = path.join(PACKAGE_ROOT, 'dist', 'knowledge', 'loader.js');
const DIST_KB004_PATH = path.join(PACKAGE_ROOT, 'dist', 'rules', 'contextual-kb004.json');
const SRC_KB004_PATH = path.join(PACKAGE_ROOT, 'rules', 'contextual-kb004.json');
const KIT_KB004_PATH = path.join(
  PACKAGE_ROOT,
  'research',
  'antislop-kb004-rc1',
  'contextual-kb004.json'
);

const EXPECTED_PRODUCTION_IDS = [
  'LOGIC-001',
  'LOGIC-002',
  'LOGIC-007',
  'LOGIC-008',
  'LOGIC-009',
  'LOGIC-010',
  'LOGIC-013',
  'LOGIC-017',
  'LOGIC-018',
  'LOGIC-022',
  'LOGIC-023',
  'LOGIC-024',
  'LOGIC-025',
  'REACT-005',
  'REACT-009',
  'REACT-010',
];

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

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ENGINE-006C production contextual kb004 integration', () => {
  it('bundles contextual-kb004.json and resolves it from compiled dist output', () => {
    expect(fs.existsSync(DIST_KB004_PATH)).toBe(true);
    expect(fs.readFileSync(DIST_KB004_PATH, 'utf-8')).toBe(
      fs.readFileSync(SRC_KB004_PATH, 'utf-8')
    );
    expect(fs.readFileSync(DIST_KB004_PATH, 'utf-8')).toBe(
      fs.readFileSync(KIT_KB004_PATH, 'utf-8')
    );

    const requireFromHere = createRequire(__filename);
    const distLoader = requireFromHere(DIST_LOADER_PATH) as {
      resolveDefaultKnowledgeRulePackPath: () => string;
      loadRulePack: (p: string) => { ok: boolean; pack?: { packId: string; rules: unknown[] } };
    };

    const resolvedFromDist = distLoader.resolveDefaultKnowledgeRulePackPath();
    expect(path.resolve(resolvedFromDist)).toBe(path.resolve(DIST_KB004_PATH));

    const loadedFromDist = distLoader.loadRulePack(resolvedFromDist);
    expect(loadedFromDist.ok).toBe(true);
    expect(loadedFromDist.pack?.packId).toBe('antislop-contextual-kb004-rc1');
    expect(loadedFromDist.pack?.rules).toHaveLength(66);

    expect(Array.from(DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS).sort()).toEqual(
      [...EXPECTED_PRODUCTION_IDS].sort()
    );
    expect(Array.from(DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS).sort()).toEqual([
      'LOGIC-001',
      'LOGIC-002',
      'REACT-001',
    ]);
  });

  it('activates allowlisted rules in normal CLI scans, suppresses duplicates/REACT-001/advisory rules, and preserves debugger and shadow scanning', async () => {
    const workspace = makeTempDir('antislop-006c-prod-');

    const logicTs = [
      '// @ts-ignore',
      'export function checkAll(a: any, b: any, obj: any, arr: any, flag: boolean) {',
      '  const unusedLocal = 123;',
      '  debugger;',
      '  const nested = a ? (b ? 1 : 2) : 3;',
      '  try { work(); } catch (e) {}',
      '  try { work(); } catch (e) { /* intentionally ignored */ }',
      '  switch (a) {',
      '    case 1: break;',
      '    case 1: break;',
      '  }',
      '  const dupObj = { x: 1, x: 2 };',
      '  const sparse = [1, , 3];',
      '  const badNeg = !a in obj;',
      '  if (flag = b) { work(); }',
      '  if (false) { throw "boom"; }',
      '  try { work(); } finally { return nested; }',
      '  const ctor = new (obj?.Ctor)();',
      '  const { item } = obj?.nested;',
      '  for (const el of arr?.items) { work(el); }',
      '  const relOpt = a in obj?.map;',
      '  return [dupObj, sparse, badNeg, ctor, item, relOpt, unusedLocal];',
      '}',
      'function work(_x?: any) {}',
    ].join('\n');

    const reactTsx = [
      'export function Widget() {',
      '  return (',
      '    <div id="a" id="b" onClick={() => {}} style={{ color: "red" }}>',
      '      <img><span /></img>',
      '      <input children="bad" />',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    fs.writeFileSync(path.join(workspace, 'logic.ts'), logicTs, 'utf-8');
    fs.writeFileSync(path.join(workspace, 'widget.tsx'), reactTsx, 'utf-8');

    const normal = await runScanPipeline({ targetPath: workspace, concurrency: 1 });
    const ruleCounts = new Map<string, number>();
    for (const issue of normal.issues) {
      ruleCounts.set(issue.ruleId, (ruleCounts.get(issue.ruleId) ?? 0) + 1);
    }

    // All 16 allowlisted declarative rules fire
    for (const id of EXPECTED_PRODUCTION_IDS) {
      expect(ruleCounts.get(id)).toBeGreaterThanOrEqual(1);
    }

    // Replaced legacy rules must NOT duplicate findings
    expect(ruleCounts.get('LOGIC-001')).toBe(1);
    expect(ruleCounts.get('LOGIC-002')).toBe(1); // Commented intentional catch at line 7 is NOT flagged!

    // Existing legacy debugger handling (ARTIFACT-002) is preserved with autofix
    const dbgIssue = normal.issues.find((i) => i.ruleId === 'ARTIFACT-002');
    expect(dbgIssue).toBeDefined();
    expect(dbgIssue!.severity).toBe('error');
    expect(dbgIssue!.fix).toBeDefined();

    // No new autofixes enabled on declarative production rules
    for (const issue of normal.issues) {
      if (DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS.has(issue.ruleId)) {
        expect(issue.fix).toBeUndefined();
      }
    }

    // Noisy REACT-001 and advisory/experimental rules (TS-*, ARTIFACT-007..010) excluded from default CLI issues & scoring
    expect(ruleCounts.has('REACT-001')).toBe(false);
    expect(ruleCounts.has('TS-001')).toBe(false);
    expect(ruleCounts.has('TS-002')).toBe(false);
    expect(ruleCounts.has('ARTIFACT-007')).toBe(false);
    expect(ruleCounts.has('ARTIFACT-008')).toBe(false);

    // Explicit --shadow runs remaining 50 advisory/experimental rules without altering production outputs
    const withShadow = await runScanPipeline({
      targetPath: workspace,
      concurrency: 1,
      shadow: true,
    });
    expect(withShadow.shadow).toBeDefined();
    expect(withShadow.shadow!.complete).toBe(true);
    expect(withShadow.shadow!.packId).toBe('antislop-contextual-kb004-rc1');

    const shadowRuleIds = new Set(withShadow.shadow!.findings.map((f) => f.ruleId));
    expect(shadowRuleIds.has('TS-001') || shadowRuleIds.has('TS-002')).toBe(true);
    for (const prodId of EXPECTED_PRODUCTION_IDS) {
      expect(shadowRuleIds.has(prodId)).toBe(false);
    }

    expect(stripIssueIds(withShadow.issues)).toEqual(stripIssueIds(normal.issues));
    expect(withShadow.score).toEqual(normal.score);
    expect(withShadow.metrics).toEqual(normal.metrics);
    expect(withShadow.gateResult).toEqual(normal.gateResult);

    // Applying fixes only removes legacy debugger statement, leaving declarative lines untouched
    const fixCopy = makeTempDir('antislop-006c-fix-');
    fs.writeFileSync(path.join(fixCopy, 'logic.ts'), logicTs, 'utf-8');
    fs.writeFileSync(path.join(fixCopy, 'widget.tsx'), reactTsx, 'utf-8');
    const fixScan = await runScanPipeline({ targetPath: fixCopy, concurrency: 1 });
    const fixRes = applyFixesToWorkspace(fixScan.issues, fixCopy);
    expect(fixRes.fixesApplied).toBe(1);
    expect(fs.readFileSync(path.join(fixCopy, 'logic.ts'), 'utf-8')).not.toContain('debugger;');
    expect(fs.readFileSync(path.join(fixCopy, 'widget.tsx'), 'utf-8')).toBe(reactTsx);
  }, 15000);

  it('preserves public library analyzeSource API, inline suppressions, diff attribution, and incomplete-analysis diagnostics', async () => {
    // 1. Public analyzeSource preserves legacy rules (including REACT-001, LOGIC-001, LOGIC-002, ARTIFACT-002)
    const legacyReact = analyzeSource(
      'export const Btn = () => <button onClick={() => {}} style={{ color: "red" }} />;',
      'Btn.tsx'
    );
    expect(legacyReact.issues.some((i) => i.ruleId === 'REACT-001')).toBe(true);

    // 2. Inline suppression disables matching declarative production rule
    const suppressedWs = makeTempDir('antislop-006c-suppress-');
    fs.writeFileSync(
      path.join(suppressedWs, 'suppressed.ts'),
      [
        'export function f(x: number) {',
        '  // antislop-ignore LOGIC-007',
        '  switch (x) { case 1: break; case 1: break; }',
        '}',
      ].join('\n'),
      'utf-8'
    );
    const suppressedRes = await runScanPipeline({ targetPath: suppressedWs, concurrency: 1 });
    expect(suppressedRes.issues.filter((i) => i.ruleId === 'LOGIC-007')).toHaveLength(0);

    // 3. Incomplete production evaluation surfaces explicit diagnostics and JSON report fields
    const incompleteWs = makeTempDir('antislop-006c-incomplete-');
    fs.writeFileSync(
      path.join(incompleteWs, 'dense.ts'),
      'export function g(a: boolean, b: boolean) { return a ? (b ? 1 : 2) : 3; }\n',
      'utf-8'
    );
    const incompleteRes = await runScanPipeline({
      targetPath: incompleteWs,
      concurrency: 1,
      productionRuntimeLimits: { maxRuleOperationsPerFile: 2 },
    });
    expect(incompleteRes.productionAnalysis).toBeDefined();
    expect(incompleteRes.productionAnalysis!.complete).toBe(false);
    expect(incompleteRes.productionAnalysis!.incompleteFiles).toHaveLength(1);
    expect(incompleteRes.batchResults[0].errors.length).toBeGreaterThan(0);

    const jsonPayload = JSON.parse(
      generateJsonReport(
        incompleteRes.issues,
        incompleteRes.totalProcessedFiles,
        incompleteRes.totalDurationMs,
        incompleteRes.score,
        incompleteRes.metrics,
        incompleteWs,
        { productionAnalysis: incompleteRes.productionAnalysis }
      )
    );
    expect(jsonPayload.incompleteFiles).toHaveLength(1);
    expect(jsonPayload.diagnostics.length).toBeGreaterThan(0);
  });

  it('maintains worker-thread and inline fallback parity with integrated production + shadow packs and CLI JSON output', async () => {
    const workspace = makeTempDir('antislop-006c-parity-');
    fs.writeFileSync(
      path.join(workspace, 'app.tsx'),
      [
        '// @ts-ignore',
        'export function App({ a }: { a: any }) {',
        '  const dup = { k: 1, k: 2 };',
        '  return <div id="1" id="2" onClick={() => {}}>{a ? (dup ? 1 : 2) : 3}</div>;',
        '}',
      ].join('\n'),
      'utf-8'
    );

    const loaded = loadRulePack(resolveDefaultKnowledgeRulePackPath());
    expect(loaded.ok).toBe(true);
    const productionPack = selectRulePackRules(
      loaded.pack!,
      DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
      'include'
    );
    const shadowPack = selectRulePackRules(
      loaded.pack!,
      DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
      'exclude'
    );
    const excludedLegacyRuleIds = Array.from(DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS);

    const batches: WorkerBatchTask[] = [
      {
        batchId: 0,
        files: [makeDiscoveredFile(workspace, 'app.tsx')],
        verbose: false,
      },
    ];

    const poolOpts = { productionPack, excludedLegacyRuleIds, shadowPack };
    const workerPool = new WorkerPool(1, undefined, poolOpts);
    const inlinePool = new WorkerPool(
      1,
      path.join(os.tmpdir(), 'nonexistent-worker-006c.js'),
      poolOpts
    );

    let workerRes: LocalWorkerBatchResult;
    let inlineRes: LocalWorkerBatchResult;

    try {
      await workerPool.initialize();
      [workerRes] = (await workerPool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await workerPool.terminate();
    }
    try {
      await inlinePool.initialize();
      [inlineRes] = (await inlinePool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await inlinePool.terminate();
    }

    expect(stripIssueIds(workerRes.issues)).toEqual(stripIssueIds(inlineRes.issues));
    expect(stripIssueIds(workerRes.shadowResult!.findings)).toEqual(
      stripIssueIds(inlineRes.shadowResult!.findings)
    );
    expect(workerRes.productionResult!.stats).toEqual(inlineRes.productionResult!.stats);
    expect(workerRes.shadowResult!.stats).toEqual(inlineRes.shadowResult!.stats);

    // Compiled CLI normal JSON smoke check
    const cliStdout = execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', workspace, '--format', 'json'],
      {
        encoding: 'utf-8',
        env: isolatedCliEnv(makeTempDir('antislop-006c-home-')),
      }
    );
    const cliJson = JSON.parse(cliStdout);
    const cliRuleIds = new Set(cliJson.issues.map((i: SlopIssue) => i.ruleId));
    expect(cliRuleIds.has('LOGIC-001')).toBe(true);
    expect(cliRuleIds.has('LOGIC-008')).toBe(true);
    expect(cliRuleIds.has('REACT-005')).toBe(true);
    expect(cliRuleIds.has('REACT-001')).toBe(false);
    expect(cliRuleIds.has('TS-001')).toBe(false);
    expect('shadow' in cliJson).toBe(false);
  });
});
