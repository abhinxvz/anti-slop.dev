import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscoveredFile, SlopIssue, WorkerBatchTask } from '@anti-slop/shared';
import { parseSource } from '../src/ast/parser';
import { buildLineMap } from '../src/ast/visitor';
import {
  compileRulePack,
  evaluateCompiledRulePack,
  loadRulePack,
  resolveDefaultShadowRulePackPath,
  resolveRuntimeBudgetLimits,
  type RulePack,
} from '../src/knowledge';
import { buildShadowScanReport, runScanPipeline } from '../src/orchestrator';
import {
  createShadowBatchAccumulator,
  WorkerPool,
  type LocalWorkerBatchResult,
} from '../src/workers';

const tempDirs: string[] = [];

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

function buildTestPackFromDefault(
  rules: RulePack['rules'],
  packId = 'engine-005-test-pack'
): RulePack {
  const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
  if (!loaded.ok || !loaded.pack) {
    throw new Error('Default shadow rule pack must load cleanly');
  }
  return {
    ...loaded.pack,
    packId,
    rules,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ENGINE-005 hardening and bounds', () => {
  it('bounds total AST traversal work for nonmatching typed nodes and untyped wrappers', async () => {
    expect(() =>
      resolveRuntimeBudgetLimits({ maxAstTraversalStepsPerFile: 5_000_000 })
    ).toThrow(RangeError);
    expect(() =>
      resolveRuntimeBudgetLimits({ maxAstTraversalStepsPerFile: 0 })
    ).toThrow(RangeError);

    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);
    const debuggerOnlyPack = compileRulePack(
      buildTestPackFromDefault([
        loaded.pack!.rules.find((r) => r.id === 'ARTIFACT-002')!,
      ])
    );

    // 1. Nonmatching AST nodes still hit maxAstTraversalStepsPerFile and discard prior findings
    const manyNonMatching = [
      'debugger;',
      ...Array.from({ length: 120 }, (_, i) => `const item_${i} = ${i};`),
    ].join('\n');
    const parsedNonMatching = parseSource(manyNonMatching, 'nonmatching.ts');
    expect(parsedNonMatching.ast).not.toBeNull();

    const nonMatchBounded = evaluateCompiledRulePack(
      debuggerOnlyPack,
      parsedNonMatching.ast!,
      manyNonMatching,
      'nonmatching.ts',
      buildLineMap(manyNonMatching),
      { runtimeLimits: { maxAstTraversalStepsPerFile: 120 } }
    );
    expect(nonMatchBounded.complete).toBe(false);
    expect(nonMatchBounded.incompleteReason).toBe('AST_TRAVERSAL_BUDGET_EXCEEDED');
    expect(nonMatchBounded.findings).toEqual([]);
    expect(nonMatchBounded.stats.traversalStepsCount).toBeLessThanOrEqual(121);
    expect(nonMatchBounded.diagnostics).toHaveLength(1);

    // 2. Wide/dense untyped wrapper objects and primitive arrays are bounded by maxAstTraversalStepsPerFile
    const wrapperHeavyAst: any = {
      type: 'Module',
      span: { start: 1, end: 10 },
      body: [
        { type: 'DebuggerStatement', span: { start: 1, end: 9 } },
        {
          untypedMeta: Object.fromEntries(
            Array.from({ length: 150 }, (_, i) => [`key_${i}`, i])
          ),
          primitiveArray: Array.from({ length: 150 }, (_, i) => i),
        },
      ],
    };
    const wrapperBounded = evaluateCompiledRulePack(
      debuggerOnlyPack,
      wrapperHeavyAst,
      'debugger;\n',
      'wrappers.ts',
      buildLineMap('debugger;\n'),
      { runtimeLimits: { maxAstTraversalStepsPerFile: 100 } }
    );
    expect(wrapperBounded.complete).toBe(false);
    expect(wrapperBounded.incompleteReason).toBe('AST_TRAVERSAL_BUDGET_EXCEEDED');
    expect(wrapperBounded.findings).toEqual([]);

    // 3. Deeply nested untyped wrappers are bounded by maxAstTraversalDepth
    let deepWrapper: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 120; i++) {
      deepWrapper = { nestedWrapper: deepWrapper };
    }
    const deepWrapperAst: any = {
      type: 'Module',
      span: { start: 1, end: 10 },
      body: [
        { type: 'DebuggerStatement', span: { start: 1, end: 9 } },
        deepWrapper,
      ],
    };
    const deepWrapperBounded = evaluateCompiledRulePack(
      debuggerOnlyPack,
      deepWrapperAst,
      'debugger;\n',
      'deep-wrappers.ts',
      buildLineMap('debugger;\n'),
      { runtimeLimits: { maxAstTraversalDepth: 50 } }
    );
    expect(deepWrapperBounded.complete).toBe(false);
    expect(deepWrapperBounded.incompleteReason).toBe('AST_DEPTH_EXCEEDED');
    expect(deepWrapperBounded.findings).toEqual([]);

    // 4. End-to-end shadow scan surfaces AST_TRAVERSAL_BUDGET_EXCEEDED explicitly as incomplete
    const workspace = makeTempDir('antislop-engine005-traversal-');
    fs.writeFileSync(path.join(workspace, 'dense.ts'), manyNonMatching, 'utf-8');
    const pipelineRes = await runScanPipeline({
      targetPath: workspace,
      concurrency: 1,
      shadow: true,
      shadowRuntimeLimits: { maxAstTraversalStepsPerFile: 120 },
    });
    expect(pipelineRes.shadow).toBeDefined();
    expect(pipelineRes.shadow!.complete).toBe(false);
    expect(pipelineRes.shadow!.findings).toEqual([]);
    expect(pipelineRes.shadow!.incompleteFiles).toHaveLength(1);
    expect(pipelineRes.shadow!.incompleteFiles[0].reason).toBe('AST_TRAVERSAL_BUDGET_EXCEEDED');
  });

  it('handles large arrays, deeply nested input, and multiple matching rules deterministically', () => {
    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);
    const defaultPack = compileRulePack(loaded.pack!);

    // 1. Large array (2,000 items) succeeds within defaults and cleanly bounds when limit tightened
    const largeArrayPack = compileRulePack(
      buildTestPackFromDefault([
        {
          ...loaded.pack!.rules[0],
          id: 'LOGIC-095',
          name: 'large-array-test',
          category: 'logic',
          severity: 'warning',
          languages: ['ts'],
          entryKind: 'ArrayExpression',
          match: { op: 'count', path: ['elements'], compare: 'gte', value: 1000 },
          message: 'Large array literal detected.',
        },
      ])
    );
    const largeArraySrc = `export const items = [${Array.from({ length: 2000 }, (_, i) => i).join(',')}];\n`;
    const parsedLargeArray = parseSource(largeArraySrc, 'large-array.ts');
    expect(parsedLargeArray.ast).not.toBeNull();

    const largeArrayOk = evaluateCompiledRulePack(
      largeArrayPack,
      parsedLargeArray.ast!,
      largeArraySrc,
      'large-array.ts'
    );
    expect(largeArrayOk.complete).toBe(true);
    expect(largeArrayOk.findings).toHaveLength(1);
    expect(largeArrayOk.findings[0].ruleId).toBe('LOGIC-095');

    const largeArrayBounded = evaluateCompiledRulePack(
      largeArrayPack,
      parsedLargeArray.ast!,
      largeArraySrc,
      'large-array.ts',
      undefined,
      { runtimeLimits: { maxArrayEntries: 500 } }
    );
    expect(largeArrayBounded.complete).toBe(false);
    expect(largeArrayBounded.incompleteReason).toBe('ARRAY_LIMIT_EXCEEDED');
    expect(largeArrayBounded.findings).toEqual([]);

    // 2. Deeply nested AST (parentheses & nested ternaries) within default limits vs bounded limits
    const deepNestedSrc = [
      `export const wrapped = ${'('.repeat(200)}true${')'.repeat(200)};`,
      'export const nested = a ? (b ? c : d) : e;',
    ].join('\n');
    const parsedDeep = parseSource(deepNestedSrc, 'deep-input.ts');
    expect(parsedDeep.ast).not.toBeNull();

    const deepDefault = evaluateCompiledRulePack(
      defaultPack,
      parsedDeep.ast!,
      deepNestedSrc,
      'deep-input.ts'
    );
    expect(deepDefault.complete).toBe(true);
    expect(deepDefault.findings.some((f) => f.ruleId === 'LOGIC-001')).toBe(true);

    const deepDepthBounded = evaluateCompiledRulePack(
      defaultPack,
      parsedDeep.ast!,
      deepNestedSrc,
      'deep-input.ts',
      undefined,
      { runtimeLimits: { maxAstTraversalDepth: 50 } }
    );
    expect(deepDepthBounded.complete).toBe(false);
    expect(deepDepthBounded.incompleteReason).toBe('AST_DEPTH_EXCEEDED');
    expect(deepDepthBounded.findings).toEqual([]);

    // 3. Multiple matching rules on one file (and on overlapping AST constructs)
    const multiRuleSrc = [
      'export function multi(a: any, b: any) {',
      '  debugger;',
      '  if (a == null) {',
      '    return a ? (b ? 1 : 2) : 3;',
      '  }',
      '  try {',
      '    return b === -0 ? 0 : 1;',
      '  } catch (err) {}',
      '}',
      '',
    ].join('\n');
    const parsedMulti = parseSource(multiRuleSrc, 'multi.ts');
    expect(parsedMulti.ast).not.toBeNull();

    const multiRes = evaluateCompiledRulePack(
      defaultPack,
      parsedMulti.ast!,
      multiRuleSrc,
      'multi.ts'
    );
    expect(multiRes.complete).toBe(true);
    const matchedRuleIds = new Set(multiRes.findings.map((f) => f.ruleId));
    expect(matchedRuleIds.has('ARTIFACT-002')).toBe(true);
    expect(matchedRuleIds.has('TS-001')).toBe(true);
    expect(matchedRuleIds.has('LOGIC-001')).toBe(true);
    expect(matchedRuleIds.has('LOGIC-002')).toBe(true);
    expect(matchedRuleIds.size).toBeGreaterThanOrEqual(4);
  });

  it('maintains multi-file worker/inline parity and production-result isolation', async () => {
    const workspaceA = makeTempDir('antislop-engine005-multi-a-');
    const workspaceB = makeTempDir('antislop-engine005-multi-b-');

    const filesContent: Record<string, string> = {
      'src/clean.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
      'src/slop-one.ts': [
        '// @ts-ignore',
        'export function legacy(x: any) {',
        '  console.log(x);',
        '  debugger;',
        '  return x == null ? (x ? 1 : 2) : 3;',
        '}',
        '',
      ].join('\n'),
      'src/slop-two.tsx': [
        'import React from "react";',
        'export function Item({ data }: { data: any }) {',
        '  // antislop-ignore-next-line',
        '  const kept: any = data;',
        '  try { return <span>{kept}</span>; } catch (e) {}',
        '}',
        '',
      ].join('\n'),
      'src/slop-three.js': [
        'export function cmp(v) {',
        '  if (v == "1") return true;',
        '  return false;',
        '}',
        '',
      ].join('\n'),
      'src/broken.ts': 'export const invalid = ;\n',
    };

    for (const [rel, content] of Object.entries(filesContent)) {
      const fullA = path.join(workspaceA, rel);
      const fullB = path.join(workspaceB, rel);
      fs.mkdirSync(path.dirname(fullA), { recursive: true });
      fs.mkdirSync(path.dirname(fullB), { recursive: true });
      fs.writeFileSync(fullA, content, 'utf-8');
      fs.writeFileSync(fullB, content, 'utf-8');
    }

    // 1. Multi-file, multi-batch worker vs inline parity
    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);

    const discovered = Object.keys(filesContent)
      .sort()
      .map((rel) => makeDiscoveredFile(workspaceA, rel));
    const batches: WorkerBatchTask[] = [
      { batchId: 0, files: discovered.slice(0, 3), verbose: false },
      { batchId: 1, files: discovered.slice(3), verbose: false },
    ];

    const workerPool = new WorkerPool(2, undefined, { shadowPack: loaded.pack! });
    const inlinePool = new WorkerPool(
      2,
      path.join(os.tmpdir(), 'nonexistent-worker-engine005.js'),
      { shadowPack: loaded.pack! }
    );

    let workerBatches: LocalWorkerBatchResult[];
    let inlineBatches: LocalWorkerBatchResult[];

    try {
      await workerPool.initialize();
      workerBatches = (await workerPool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await workerPool.terminate();
    }

    try {
      await inlinePool.initialize();
      inlineBatches = (await inlinePool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await inlinePool.terminate();
    }

    expect(workerBatches).toHaveLength(2);
    expect(inlineBatches).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect(stripIssueIds(workerBatches[i].issues)).toEqual(
        stripIssueIds(inlineBatches[i].issues)
      );
      expect(normalizeBatchShadow(workerBatches[i])).toEqual(
        normalizeBatchShadow(inlineBatches[i])
      );
    }

    // 2. Production isolation (issues, score, metrics, gate, autofixes) across multiple files
    const prodOnly = await runScanPipeline({
      targetPath: workspaceA,
      concurrency: 2,
      fix: true,
    });
    const withShadow = await runScanPipeline({
      targetPath: workspaceB,
      concurrency: 2,
      fix: true,
      shadow: true,
    });

    expect(prodOnly.shadow).toBeUndefined();
    expect(withShadow.shadow).toBeDefined();
    expect(withShadow.shadow!.complete).toBe(false);
    expect(withShadow.shadow!.incompleteFiles.some((f) => f.file.endsWith('broken.ts'))).toBe(true);
    expect(withShadow.shadow!.findings.length).toBeGreaterThan(0);

    expect(stripIssueIds(withShadow.issues)).toEqual(stripIssueIds(prodOnly.issues));
    expect(withShadow.score).toEqual(prodOnly.score);
    expect(withShadow.metrics).toEqual(prodOnly.metrics);
    expect(withShadow.gateResult).toEqual(prodOnly.gateResult);
    expect({
      ...withShadow.fixResult,
      appliedIssues: stripIssueIds(withShadow.fixResult?.appliedIssues ?? []),
      skippedIssues: stripIssueIds(withShadow.fixResult?.skippedIssues ?? []),
    }).toEqual({
      ...prodOnly.fixResult,
      appliedIssues: stripIssueIds(prodOnly.fixResult?.appliedIssues ?? []),
      skippedIssues: stripIssueIds(prodOnly.fixResult?.skippedIssues ?? []),
    });

    for (const rel of Object.keys(filesContent)) {
      expect(fs.readFileSync(path.join(workspaceB, rel), 'utf-8')).toBe(
        fs.readFileSync(path.join(workspaceA, rel), 'utf-8')
      );
    }
  }, 15000);

  it('aggregates 135,000+ shadow findings safely in both shadow-contracts and orchestrator without RangeError', () => {
    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);
    const dbgRule = loaded.pack!.rules.find((r) => r.id === 'ARTIFACT-002')!;
    const compiled = compileRulePack(buildTestPackFromDefault([dbgRule]));

    // 46,000 matches * 3 files = 138,000 findings (> V8 spread argument limit)
    const manyDebuggers = Array.from({ length: 46_000 }, () => 'debugger;').join('\n');
    const parsed = parseSource(manyDebuggers, 'huge.ts');
    expect(parsed.ast).not.toBeNull();
    const lineMap = buildLineMap(manyDebuggers);

    const acc = createShadowBatchAccumulator(compiled);
    acc.recordEvaluatedAst(parsed.ast!, manyDebuggers, 'huge-1.ts', lineMap);
    acc.recordEvaluatedAst(parsed.ast!, manyDebuggers, 'huge-2.ts', lineMap);
    acc.recordEvaluatedAst(parsed.ast!, manyDebuggers, 'huge-3.ts', lineMap);

    const batchShadow = acc.finalize();
    expect(batchShadow.findings).toHaveLength(138_000);
    expect(batchShadow.evaluatedFilesCount).toBe(3);

    const report = buildShadowScanReport(compiled.pack, 'synthetic.json', [], [
      {
        batchId: 0,
        processedFiles: 3,
        durationMs: 1,
        issues: [],
        errors: [],
        shadowResult: batchShadow,
      },
    ]);

    expect(report.complete).toBe(true);
    expect(report.findings).toHaveLength(138_000);
  });

  it('settles active and queued batches without hanging and removes failed workers on error or exit', async () => {
    const scriptDir = makeTempDir('antislop-worker-crash-');

    const crashOnErrorWorker = path.join(scriptDir, 'crash-error-worker.cjs');
    fs.writeFileSync(
      crashOnErrorWorker,
      [
        "const { parentPort } = require('node:worker_threads');",
        "parentPort.postMessage({ type: 'WORKER_READY' });",
        "parentPort.on('message', (msg) => {",
        "  if (msg.type === 'SHUTDOWN') process.exit(0);",
        "  if (msg.type === 'PROCESS_BATCH') {",
        "    setImmediate(() => { throw new Error('simulated worker crash'); });",
        '  }',
        '});',
      ].join('\n'),
      'utf-8'
    );

    const exitOnBatchZeroWorker = path.join(scriptDir, 'exit-worker.cjs');
    fs.writeFileSync(
      exitOnBatchZeroWorker,
      [
        "const { parentPort } = require('node:worker_threads');",
        "parentPort.postMessage({ type: 'WORKER_READY' });",
        "parentPort.on('message', (msg) => {",
        "  if (msg.type === 'SHUTDOWN') process.exit(0);",
        "  if (msg.type === 'PROCESS_BATCH') {",
        '    if (msg.payload.batchId === 0) process.exit(1);',
        '    parentPort.postMessage({',
        "      type: 'BATCH_SUCCESS',",
        '      payload: { batchId: msg.payload.batchId, processedFiles: 0, durationMs: 0, issues: [], errors: [] },',
        '    });',
        '  }',
        '});',
      ].join('\n'),
      'utf-8'
    );

    const mkTask = (batchId: number): WorkerBatchTask => ({
      batchId,
      files: [],
      verbose: false,
    });

    const withTimeout = <T,>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 4000)
        ),
      ]);

    // 1. Worker throws uncaught 'error': both active batch 0 and queued batch 1 must reject promptly
    const errorPool = new WorkerPool(1, crashOnErrorWorker);
    try {
      await errorPool.initialize();
      expect((errorPool as unknown as { workers: unknown[] }).workers).toHaveLength(1);

      const p0 = errorPool.executeBatches([mkTask(0)]);
      const p1 = errorPool.executeBatches([mkTask(1)]);
      const settled = await withTimeout(Promise.allSettled([p0, p1]), 'errorPool');

      expect(settled[0].status).toBe('rejected');
      expect(settled[1].status).toBe('rejected');
      expect((errorPool as unknown as { workers: unknown[] }).workers).toHaveLength(0);
    } finally {
      await errorPool.terminate();
    }

    // 2. Size-1 worker calls process.exit(1) unexpectedly: active and queued batches must reject promptly
    const singleExitPool = new WorkerPool(1, exitOnBatchZeroWorker);
    try {
      await singleExitPool.initialize();
      const p0 = singleExitPool.executeBatches([mkTask(0)]);
      const p1 = singleExitPool.executeBatches([mkTask(1)]);
      const settled = await withTimeout(Promise.allSettled([p0, p1]), 'singleExitPool');

      expect(settled[0].status).toBe('rejected');
      expect(settled[1].status).toBe('rejected');
      expect((singleExitPool as unknown as { workers: unknown[] }).workers).toHaveLength(0);
    } finally {
      await singleExitPool.terminate();
    }

    // 3. Size-2 pool: crashing worker 1 is removed from dispatch while healthy worker 2 still serves batches
    const mixedPool = new WorkerPool(2, exitOnBatchZeroWorker);
    try {
      await mixedPool.initialize();
      expect((mixedPool as unknown as { workers: unknown[] }).workers).toHaveLength(2);

      const crashPromise = withTimeout(mixedPool.executeBatches([mkTask(0)]), 'batch0-crash');
      await expect(crashPromise).rejects.toThrow(/exited unexpectedly/i);
      expect((mixedPool as unknown as { workers: unknown[] }).workers).toHaveLength(1);

      const followUp = await withTimeout(
        mixedPool.executeBatches([mkTask(1), mkTask(2)]),
        'healthy-worker-followup'
      );
      expect(followUp.map((r) => r.batchId)).toEqual([1, 2]);
    } finally {
      await mixedPool.terminate();
    }
  });
});
