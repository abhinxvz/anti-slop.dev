import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeSource,
  applyEditsToSource,
  runScanPipeline,
} from '../src/index';
import {
  DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS,
  DEFAULT_LIBRARY_REPLACED_LEGACY_RULE_IDS,
  DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
  loadBundledDefaultKnowledgeRulePack,
  loadBundledDefaultShadowRulePack,
} from '../src/knowledge';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const DIST_INDEX_PATH = path.join(PACKAGE_ROOT, 'dist', 'index.js');
const DIST_BUNDLED_ASSETS_PATH = path.join(
  PACKAGE_ROOT,
  'dist',
  'knowledge',
  'bundled-assets.js'
);
const VSCODE_DIST_BUNDLE_PATH = path.join(
  REPO_ROOT,
  'vscode-extension',
  'dist',
  'extension.js'
);
const VSCODE_ESBUILD_ENTRY = path.join(
  REPO_ROOT,
  'vscode-extension',
  'node_modules',
  'esbuild',
  'lib',
  'main.js'
);
const require = createRequire(import.meta.url);
const TEMP_DIRS: string[] = [];
const ORIGINAL_FETCH = globalThis.fetch;

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function countByRuleId(ruleIds: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ruleIds) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
  for (const dir of TEMP_DIRS.splice(0, TEMP_DIRS.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe('INTEGRATION-003: backward-compatible local engine parity via analyzeSource()', () => {
  it('achieves single-file parity across all 16 production declarative rules without duplicates and documents intentional profile differences', async () => {
    const workspace = createTempDir('antislop-int003-parity-');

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

    const singleLogic = analyzeSource(logicTs, 'logic.ts');
    const singleReact = analyzeSource(reactTsx, 'widget.tsx');
    const cliScan = await runScanPipeline({ targetPath: workspace, concurrency: 1 });

    // Response contract & synchronous return preserved
    expect(singleLogic).not.toBeInstanceOf(Promise);
    expect(singleLogic).toMatchObject({
      fileMetrics: expect.any(Object),
      metrics: expect.any(Object),
      score: expect.any(Object),
      fingerprints: expect.any(Array),
    });

    const singleRuleIds = [
      ...singleLogic.issues.map((i) => i.ruleId),
      ...singleReact.issues.map((i) => i.ruleId),
    ];
    const singleCounts = countByRuleId(singleRuleIds);
    const cliCounts = countByRuleId(cliScan.issues.map((i) => i.ruleId));

    // All 16 allowlisted declarative rules fire inside analyzeSource()
    for (const id of DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS) {
      expect(singleCounts.get(id)).toBeGreaterThanOrEqual(1);
    }

    // Replaced legacy rules (LOGIC-001, LOGIC-002) do NOT produce duplicates;
    // commented intentional catch is NOT flagged.
    expect(singleCounts.get('LOGIC-001')).toBe(1);
    expect(singleCounts.get('LOGIC-002')).toBe(1);
    expect(DEFAULT_LIBRARY_REPLACED_LEGACY_RULE_IDS.has('LOGIC-001')).toBe(true);
    expect(DEFAULT_LIBRARY_REPLACED_LEGACY_RULE_IDS.has('LOGIC-002')).toBe(true);

    // Documented profile difference: analyzeSource retains legacy REACT-001 for
    // backward compatibility, whereas CLI excludes REACT-001 via DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS.
    expect(DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS.has('REACT-001')).toBe(true);
    expect(singleCounts.has('REACT-001')).toBe(true);
    expect(cliCounts.has('REACT-001')).toBe(false);

    // Every rule other than REACT-001 matches CLI single-file detection 1:1
    const normalizedSingle = new Map(singleCounts);
    normalizedSingle.delete('REACT-001');
    expect(Object.fromEntries(normalizedSingle)).toEqual(Object.fromEntries(cliCounts));

    // Advisory/experimental rules stay excluded
    expect(singleCounts.has('TS-001')).toBe(false);
    expect(singleCounts.has('ARTIFACT-007')).toBe(false);
  }, 15000);

  it('stays synchronous, offline, AI-independent, handles suppressions/skips, and preserves applyEditsToSource deterministic fixes', () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    // Inline suppression disables declarative rules synchronously
    const suppressedCode = [
      'export function f(x: number) {',
      '  // antislop-ignore LOGIC-007',
      '  switch (x) { case 1: break; case 1: break; }',
      '}',
    ].join('\n');
    const suppressedRes = analyzeSource(suppressedCode, 'suppressed.ts');
    expect(suppressedRes.issues.some((i) => i.ruleId === 'LOGIC-007')).toBe(false);

    // Declaration files (.d.ts) skip declarative AST rules cleanly
    const dtsRes = analyzeSource(
      'export declare function f(a: boolean, b: boolean): number;\n',
      'types.d.ts'
    );
    expect(dtsRes.issues).toEqual([]);

    // Deterministic fix contract via analyzeSource + applyEditsToSource
    const fixableCode = [
      'export function demo() {',
      '  debugger;',
      '  return <div className="flex block p-4 flex" />;',
      '}',
    ].join('\n');
    const before = analyzeSource(fixableCode, 'Demo.tsx');
    const edits = before.issues
      .map((i) => i.fix)
      .filter((f): f is NonNullable<typeof f> => Boolean(f));
    expect(edits.length).toBeGreaterThanOrEqual(2);

    const applied = applyEditsToSource(fixableCode, edits);
    expect(applied.appliedCount).toBe(edits.length);
    expect(applied.updatedSource).not.toContain('debugger;');
    expect(applied.updatedSource).toContain('"flex block p-4"');

    const after = analyzeSource(applied.updatedSource, 'Demo.tsx');
    expect(after.score.slopIndex).toBeLessThan(before.score.slopIndex);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolves bundled rule assets without relying on repository paths and runs cleanly inside bundled esbuild output', async () => {
    expect(fs.existsSync(DIST_BUNDLED_ASSETS_PATH)).toBe(true);
    const bundledModuleCode = fs.readFileSync(DIST_BUNDLED_ASSETS_PATH, 'utf-8');
    expect(bundledModuleCode).toContain("require('../rules/contextual-kb004.json')");
    expect(bundledModuleCode).toContain("require('../rules/structural-v0.2.json')");

    // Simulate missing filesystem rules/*.json paths (such as an isolated VSIX bundle)
    const realExistsSync = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((target: fs.PathLike) => {
      const str = String(target);
      if (str.endsWith('contextual-kb004.json') || str.endsWith('structural-v0.2.json')) {
        return false;
      }
      return realExistsSync(target);
    });

    const ctxPack = loadBundledDefaultKnowledgeRulePack();
    expect(ctxPack.ok).toBe(false); // Source helper in Vitest uses fs.existsSync on rules/*.json

    // Compiled dist loader falls back to bundler-inlined static JSON requires even when
    // filesystem rules/*.json checks return false (esbuild / isolated VSIX behavior).
    const distLoader = require(path.join(PACKAGE_ROOT, 'dist', 'knowledge', 'loader.js')) as {
      loadBundledDefaultKnowledgeRulePack(): ReturnType<typeof loadBundledDefaultKnowledgeRulePack>;
      loadBundledDefaultShadowRulePack(): ReturnType<typeof loadBundledDefaultShadowRulePack>;
    };
    const distCtxPack = distLoader.loadBundledDefaultKnowledgeRulePack();
    expect(distCtxPack.ok).toBe(true);
    expect(distCtxPack.pack?.packId).toBe('antislop-contextual-kb004-rc1');

    const distStructPack = distLoader.loadBundledDefaultShadowRulePack();
    expect(distStructPack.ok).toBe(true);
    expect(distStructPack.pack?.packId).toBe('antislop-structural-poc');

    // Verify compiled vscode-extension esbuild bundle contains the inlined rule pack when present
    if (fs.existsSync(VSCODE_DIST_BUNDLE_PATH)) {
      const extBundle = fs.readFileSync(VSCODE_DIST_BUNDLE_PATH, 'utf-8');
      expect(extBundle).toContain('antislop-contextual-kb004-rc1');
      expect(extBundle).toContain('LOGIC-007');
    }

    // Build and run an isolated esbuild bundle in an empty temp directory outside the repository
    if (fs.existsSync(VSCODE_ESBUILD_ENTRY)) {
      const esbuild = require(VSCODE_ESBUILD_ENTRY) as {
        buildSync(opts: Record<string, unknown>): void;
      };
      const outDir = createTempDir('antislop-esbuild-iso-');
      const bundleOut = path.join(outDir, 'isolated-consumer.js');
      const entryFile = path.join(outDir, 'entry.js');

      fs.writeFileSync(
        entryFile,
        [
          `const { analyzeSource, applyEditsToSource } = require(${JSON.stringify(DIST_INDEX_PATH)});`,
          `const src = 'debugger;\\nexport function g(x) { switch (x) { case 1: break; case 1: break; } }\\n';`,
          `const res = analyzeSource(src, 'isolated.ts');`,
          `const dbgFix = res.issues.find((i) => i.ruleId === 'ARTIFACT-002')?.fix;`,
          `const edited = dbgFix ? applyEditsToSource(src, [dbgFix]).updatedSource : src;`,
          `console.log(JSON.stringify({ rules: res.issues.map((i) => i.ruleId), cleaned: !edited.includes('debugger;') }));`,
        ].join('\n'),
        'utf-8'
      );

      esbuild.buildSync({
        entryPoints: [entryFile],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile: bundleOut,
        external: ['@swc/core'],
      });

      const nodeModulesRoot = path.join(REPO_ROOT, 'node_modules');
      const raw = execFileSync(process.execPath, [bundleOut], {
        cwd: outDir,
        encoding: 'utf-8',
        env: {
          ...process.env,
          NODE_PATH: nodeModulesRoot,
        },
      });

      const parsed = JSON.parse(raw.trim()) as { rules: string[]; cleaned: boolean };
      expect(parsed.rules).toContain('LOGIC-007');
      expect(parsed.rules).toContain('ARTIFACT-002');
      expect(parsed.cleaned).toBe(true);
    }
  }, 20000);
});
