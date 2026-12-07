import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscoveredFile, SlopIssue, WorkerBatchTask } from '@anti-slop/shared';
import { parseSource } from '../src/ast/parser';
import { buildLineMap } from '../src/ast/visitor';
import { applyFixesToWorkspace } from '../src/fixer/autofix';
import {
  compileRulePack,
  evaluateCompiledRulePack,
  loadRulePack,
  resolveDefaultShadowRulePackPath,
  validateRulePack,
} from '../src/knowledge';
import { runScanPipeline } from '../src/orchestrator';
import { analyzeSource as analyzeSourceApi } from '../src/index';
import { WorkerPool, type LocalWorkerBatchResult } from '../src/workers';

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

function makeV03Pack(rules: any[], packId = 'engine-006b-test-pack', schemaVersion = '0.3.0') {
  return {
    schemaVersion,
    packId,
    packVersion: schemaVersion,
    astDialect: 'swc-core-1.x-raw',
    activation: 'shadow-only',
    rules: rules.map((r, idx) => ({
      id: r.id ?? `LOGIC-00${idx + 1}`,
      name: r.name ?? `context-rule-${idx + 1}`,
      category: r.category ?? 'logic',
      severity: r.severity ?? 'warning',
      languages: r.languages ?? ['js', 'jsx', 'ts', 'tsx'],
      entryKind: r.entryKind,
      requires: ['ast'],
      status: 'experimental',
      defaultEnabled: false,
      migration: 'new-proposed',
      match: r.match,
      message: r.message ?? `Matched rule ${idx + 1}`,
      explanation: 'Generic context-aware experimental test rule.',
      remediationSuggestion: 'Inspect highlighted construct.',
      limitations: ['Experimental shadow test rule.'],
      references: ['ANTISLOP:ENGINE-006B'],
      autofix: false,
    })),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ENGINE-006B generic context-aware detection', () => {
  it('versions schema 0.3.0, rejects v0.3 operators in v0.2 packs, and strictly validates all new operators', () => {
    // Existing v0.2 pack remains valid
    const v02Default = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(v02Default.ok).toBe(true);

    // Every v0.3 operator is rejected when schemaVersion is 0.2.0
    const v03OpsExamples = [
      { entryKind: 'Identifier', match: { op: 'not', of: { op: 'kind', is: 'NullLiteral' } } },
      { entryKind: 'Identifier', match: { op: 'parent', match: { op: 'kind', is: 'VariableDeclarator' } } },
      { entryKind: 'AwaitExpression', match: { op: 'ancestor', match: { op: 'kind', is: 'ForOfStatement' } } },
      { entryKind: 'CatchClause', match: { op: 'hasComment', position: 'inside' } },
      { entryKind: 'Identifier', match: { op: 'binding', state: 'unused' } },
      { entryKind: 'BinaryExpression', match: { op: 'capture', as: 'lhs' } },
      { entryKind: 'BinaryExpression', match: { op: 'matchesCapture', name: 'lhs' } },
    ];
    for (const example of v03OpsExamples) {
      const res = validateRulePack(makeV03Pack([example], 'v02-reject', '0.2.0'));
      expect(res.ok).toBe(false);
      expect(res.diagnostics.some((d) => d.code === 'KNOWLEDGE_UNSUPPORTED_VERSION')).toBe(true);
    }

    // Valid v0.3 pack passes
    const validV03 = validateRulePack(makeV03Pack(v03OpsExamples, 'valid-v03', '0.3.0'));
    expect(validV03.ok).toBe(true);

    // Adversarial validation failures
    const badMaxHopsZero = validateRulePack(
      makeV03Pack([{
        entryKind: 'AwaitExpression',
        match: { op: 'ancestor', match: { op: 'kind', is: 'ForOfStatement' }, maxHops: 0 },
      }])
    );
    expect(badMaxHopsZero.ok).toBe(false);
    expect(badMaxHopsZero.diagnostics.some((d) => d.code === 'KNOWLEDGE_INVALID_VALUE')).toBe(true);

    const badMaxHopsHuge = validateRulePack(
      makeV03Pack([{
        entryKind: 'AwaitExpression',
        match: { op: 'ancestor', match: { op: 'kind', is: 'ForOfStatement' }, maxHops: 999 },
      }])
    );
    expect(badMaxHopsHuge.ok).toBe(false);

    const badCommentPos = validateRulePack(
      makeV03Pack([{ entryKind: 'CatchClause', match: { op: 'hasComment', position: 'anywhere' } }])
    );
    expect(badCommentPos.ok).toBe(false);

    const badBindingState = validateRulePack(
      makeV03Pack([{ entryKind: 'Identifier', match: { op: 'binding', state: 'mutated' } }])
    );
    expect(badBindingState.ok).toBe(false);

    const forbiddenCaptureName = validateRulePack(
      makeV03Pack([{ entryKind: 'Identifier', match: { op: 'capture', as: '__proto__' } }])
    );
    expect(forbiddenCaptureName.ok).toBe(false);
    expect(
      forbiddenCaptureName.diagnostics.some((d) => d.code === 'KNOWLEDGE_FORBIDDEN_PATH')
    ).toBe(true);

    const tooManyCaptures = validateRulePack(
      makeV03Pack([{
        entryKind: 'BinaryExpression',
        match: {
          op: 'all',
          of: Array.from({ length: 17 }, (_, i) => ({ op: 'capture', as: `cap_${i}` })),
        },
      }])
    );
    expect(tooManyCaptures.ok).toBe(false);
    expect(
      tooManyCaptures.diagnostics.some(
        (d) => d.code === 'KNOWLEDGE_PREDICATE_COMPLEXITY_EXCEEDED'
      )
    ).toBe(true);
  });

  it('supports parent, bounded ancestor, and not predicates with positive, negative, and bounded cases', () => {
    const pack = compileRulePack(
      validateRulePack(
        makeV03Pack([
          {
            id: 'LOGIC-010',
            name: 'await-inside-for-of',
            entryKind: 'AwaitExpression',
            match: {
              op: 'all',
              of: [
                { op: 'ancestor', match: { op: 'kind', is: 'ForOfStatement' }, maxHops: 4 },
                { op: 'not', of: { op: 'parent', match: { op: 'kind', is: 'ReturnStatement' } } },
              ],
            },
          },
          {
            id: 'LOGIC-011',
            name: 'module-has-no-parent',
            entryKind: 'Module',
            match: { op: 'parent', match: { op: 'kind', is: 'Module' } },
          },
          {
            id: 'LOGIC-012',
            name: 'nested-parent-check',
            entryKind: 'CallExpression',
            match: {
              op: 'all',
              of: [
                {
                  op: 'parent',
                  match: {
                    op: 'all',
                    of: [
                      { op: 'kind', is: 'ExpressionStatement' },
                      {
                        op: 'parent',
                        match: { op: 'kind', is: 'FunctionBody' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ])
      ).pack!
    );

    const source = [
      'async function run(items: string[], work: (s: string) => Promise<number>) {',
      '  for (const item of items) {',
      '    await work(item);',
      '    return await work(item);',
      '  }',
      '  awaitLoopHelper();',
      '}',
      'function awaitLoopHelper() { return 1; }',
    ].join('\n');

    const ast = parseSource(source, 'ctx.ts').ast!;
    const res = evaluateCompiledRulePack(pack, ast, source, 'ctx.ts');
    expect(res.complete).toBe(true);
    // Line 3 await matches (in ForOf, parent is ExpressionStatement, not ReturnStatement)
    // Line 4 return await does NOT match (parent is ReturnStatement excluded by `not`)
    const awaitHits = res.findings.filter((f) => f.ruleId === 'LOGIC-010');
    expect(awaitHits).toHaveLength(1);
    expect(awaitHits[0].location.line).toBe(3);

    // Module root has no parent -> never matches LOGIC-011
    expect(res.findings.filter((f) => f.ruleId === 'LOGIC-011')).toHaveLength(0);

    // Nested parent traversal (`CallExpression -> ExpressionStatement -> BlockStatement`) works
    expect(res.findings.some((f) => f.ruleId === 'LOGIC-012')).toBe(true);

    // `maxHops: 1` misses ForOfStatement when AwaitExpression is inside VariableDeclarator > Expression
    const hopsTightPack = compileRulePack(
      validateRulePack(
        makeV03Pack([
          {
            id: 'LOGIC-013',
            entryKind: 'AwaitExpression',
            match: { op: 'ancestor', match: { op: 'kind', is: 'ForOfStatement' }, maxHops: 1 },
          },
        ])
      ).pack!
    );
    const hopSrc = 'async function f(xs: any[]) { for (const x of xs) { await x; } }';
    const hopRes = evaluateCompiledRulePack(
      hopsTightPack,
      parseSource(hopSrc, 'hops.ts').ast!,
      hopSrc,
      'hops.ts'
    );
    expect(hopRes.complete).toBe(true);
    expect(hopRes.findings).toHaveLength(0);

    // Adversarial budget exhaustion during ancestor walk yields explicit incomplete status
    const budgetFail = evaluateCompiledRulePack(
      pack,
      ast,
      source,
      'ctx.ts',
      buildLineMap(source),
      { runtimeLimits: { maxRuleOperationsPerFile: 4 } }
    );
    expect(budgetFail.complete).toBe(false);
    expect(budgetFail.incompleteReason).toBe('RULE_OPERATION_BUDGET_EXCEEDED');
    expect(budgetFail.findings).toEqual([]);
  });

  it('distinguishes empty catch blocks from documented intentional catches with accurate UTF-8/BOM ranges', () => {
    const undocumentedEmptyCatchPack = compileRulePack(
      validateRulePack(
        makeV03Pack([
          {
            id: 'LOGIC-020',
            name: 'undocumented-empty-catch',
            entryKind: 'CatchClause',
            match: {
              op: 'all',
              of: [
                {
                  op: 'at',
                  path: ['body'],
                  match: { op: 'count', path: ['stmts'], compare: 'eq', value: 0 },
                },
                {
                  op: 'not',
                  of: {
                    op: 'hasComment',
                    position: 'any',
                  },
                },
              ],
            },
          },
          {
            id: 'LOGIC-021',
            name: 'intentional-keyword-catch',
            entryKind: 'CatchClause',
            match: {
              op: 'hasComment',
              position: 'inside',
              kind: 'any',
              containsAny: ['intentional', 'ignore'],
            },
          },
        ])
      ).pack!
    );

    const src = [
      '\uFEFFconst emoji = "🚀";',
      'const regexSlash = /https?:\\/\\/not-a-comment/;',
      'const strNotComment = "// not a comment";',
      'const tpl = `prefix ${/* real */ 1} // not comment`;',
      'try { a(); } catch (e) {}', // undocumented -> flagged LOGIC-020
      'try { a(); } catch (e) { //   \n}', // whitespace-only comment -> still flagged LOGIC-020
      'try { a(); } catch (e) { // intentional no-op 🚀\n}', // documented inside -> NOT flagged LOGIC-020, flagged LOGIC-021
      'try { a(); } catch (e) { /* ignore expected failure */ }', // documented inside block -> NOT LOGIC-020, flagged LOGIC-021
      'try { a(); } /* documented before catch */ catch (e) {}', // leading -> NOT LOGIC-020
      'try { a(); } catch (e) {} // expected error', // trailing -> NOT LOGIC-020
      'export const jsx = <div>// jsx text is not a comment</div>;',
    ].join('\n');

    const ast = parseSource(src, 'catches.tsx').ast!;
    const res = evaluateCompiledRulePack(
      undocumentedEmptyCatchPack,
      ast,
      src,
      'catches.tsx',
      buildLineMap(src)
    );
    expect(res.complete).toBe(true);

    const emptyCatchLines = res.findings
      .filter((f) => f.ruleId === 'LOGIC-020')
      .map((f) => f.location.line);
    expect(emptyCatchLines).toEqual([5, 6]);

    const intentionalLines = res.findings
      .filter((f) => f.ruleId === 'LOGIC-021')
      .map((f) => f.location.line);
    expect(intentionalLines).toEqual([8, 10]);

    // Adversarial: tampered invalid span on CatchClause fails cleanly with INVALID_ANCHOR_SPAN
    const badSpanSrc = 'try { a(); } catch (e) {}';
    const badAst = parseSource(badSpanSrc, 'bad-catch.ts').ast!;
    delete (badAst.body[0] as any).handler.span;
    const badRes = evaluateCompiledRulePack(
      undocumentedEmptyCatchPack,
      badAst,
      badSpanSrc,
      'bad-catch.ts'
    );
    expect(badRes.complete).toBe(false);
    expect(badRes.incompleteReason).toBe('INVALID_ANCHOR_SPAN');
    expect(badRes.findings).toEqual([]);
  });

  it('analyzes unused local variables, unused imports, and shadowing across nested scopes, destructuring, and TS types conservatively', () => {
    const scopePack = compileRulePack(
      validateRulePack(
        makeV03Pack([
          {
            id: 'ARTIFACT-020',
            name: 'unused-local-variable',
            category: 'artifact',
            entryKind: 'Identifier',
            match: { op: 'binding', kind: 'variable', state: 'unused' },
          },
          {
            id: 'ARTIFACT-021',
            name: 'unused-import',
            category: 'artifact',
            entryKind: 'Identifier',
            match: { op: 'binding', kind: 'import', state: 'unused' },
          },
          {
            id: 'LOGIC-022',
            name: 'variable-shadowing',
            entryKind: 'Identifier',
            match: { op: 'binding', kind: 'any', state: 'shadowed' },
          },
        ])
      ).pack!
    );

    const tsxSrc = [
      "import React from 'react';",
      "import { usedFn, unusedFn } from './helpers';",
      "import type { UsedType, UnusedType } from './types';",
      '',
      'export const exportedUnused = 10;',
      'const runtimeTarget = { a: 1 };',
      'export type RefViaTypeof = typeof runtimeTarget;',
      'const unusedLocal = 42;',
      'const _ignoredUnused = 99;',
      '',
      'export interface CbHolder { onDone: (unusedSigParam: UsedType) => void; }',
      '',
      'export function process(param: UsedType) {',
      '  const { usedKey, unusedKey, nested: [unusedArrItem] } = { usedKey: 1, unusedKey: 2, nested: [3] };',
      '  const { omittedForRest, ...cleanCopy } = { omittedForRest: 1, keep: 2 };',
      '  const shadowBase = 1;',
      '  if (param) {',
      '    const shadowBase = 2;',
      '    const siblingVar = usedKey + usedFn(shadowBase);',
      '    return <Panel val={siblingVar + cleanCopy.keep} />;',
      '  } else {',
      '    const siblingVar = 3;', // sibling block: NOT shadowing
      '    return siblingVar + shadowBase;',
      '  }',
      '}',
      '',
      'function Panel({ val }: { val: number }) { return <span>{val}</span>; }',
      'export class Service { constructor(public readonly injectedProp: number) {} }',
    ].join('\n');

    const ast = parseSource(tsxSrc, 'scope-sample.tsx').ast!;
    const res = evaluateCompiledRulePack(scopePack, ast, tsxSrc, 'scope-sample.tsx');
    expect(res.complete).toBe(true);

    const snippetAt = (issue: SlopIssue) =>
      tsxSrc.split('\n')[issue.location.line - 1].slice(issue.location.column - 1, issue.location.endColumn - 1);

    const unusedVars = res.findings
      .filter((f) => f.ruleId === 'ARTIFACT-020')
      .map(snippetAt);
    expect(unusedVars).toContain('unusedLocal');
    expect(unusedVars).toContain('unusedKey');
    expect(unusedVars).toContain('unusedArrItem');
    expect(unusedVars).not.toContain('exportedUnused');
    expect(unusedVars).not.toContain('runtimeTarget');
    expect(unusedVars).not.toContain('_ignoredUnused');
    expect(unusedVars).not.toContain('omittedForRest');
    expect(unusedVars).not.toContain('unusedSigParam');
    expect(unusedVars).not.toContain('injectedProp');
    expect(unusedVars).not.toContain('shadowBase');

    // Direct eval conservatively suppresses unused bindings in enclosing scopes
    const evalSrc = [
      'export function withEval(code: string) {',
      '  const maybeEvalRead = 123;',
      '  return eval(code);',
      '}',
    ].join('\n');
    const evalRes = evaluateCompiledRulePack(
      scopePack,
      parseSource(evalSrc, 'eval.ts').ast!,
      evalSrc,
      'eval.ts'
    );
    expect(evalRes.complete).toBe(true);
    expect(evalRes.findings.filter((f) => f.ruleId === 'ARTIFACT-020')).toEqual([]);

    const unusedImports = res.findings
      .filter((f) => f.ruleId === 'ARTIFACT-021')
      .map(snippetAt);
    expect(unusedImports).toContain('unusedFn');
    expect(unusedImports).toContain('UnusedType');
    expect(unusedImports).not.toContain('React');
    expect(unusedImports).not.toContain('usedFn');
    expect(unusedImports).not.toContain('UsedType');

    const shadowed = res.findings
      .filter((f) => f.ruleId === 'LOGIC-022')
      .map(snippetAt);
    expect(shadowed).toEqual(['shadowBase']);
  });

  it('supports scoped captures and structural expression comparisons with clean branch rollback', () => {
    const capturePack = compileRulePack(
      validateRulePack(
        makeV03Pack([
          {
            id: 'LOGIC-030',
            name: 'self-comparison',
            entryKind: 'BinaryExpression',
            match: {
              op: 'all',
              of: [
                {
                  op: 'any',
                  of: [
                    { op: 'at', path: ['operator'], match: { op: 'eq', value: '===' } },
                    { op: 'at', path: ['operator'], match: { op: 'eq', value: '!==' } },
                  ],
                },
                {
                  op: 'at',
                  path: ['left'],
                  unwrapParens: true,
                  match: { op: 'capture', as: 'lhs' },
                },
                {
                  op: 'at',
                  path: ['right'],
                  unwrapParens: true,
                  match: { op: 'matchesCapture', name: 'lhs' },
                },
              ],
            },
          },
          {
            id: 'LOGIC-031',
            name: 'branch-capture-rollback-guard',
            entryKind: 'BinaryExpression',
            match: {
              op: 'all',
              of: [
                // Failed branch 1 captures 'temp', then branch 2 checks matchesCapture('temp')
                // Must be FALSE because branch 1 failed!
                {
                  op: 'any',
                  of: [
                    {
                      op: 'all',
                      of: [
                        { op: 'at', path: ['left'], match: { op: 'capture', as: 'temp' } },
                        { op: 'at', path: ['operator'], match: { op: 'eq', value: 'NEVER_MATCH' } },
                      ],
                    },
                    { op: 'at', path: ['left'], match: { op: 'matchesCapture', name: 'temp' } },
                  ],
                },
              ],
            },
          },
        ])
      ).pack!
    );

    const src = [
      'export function checks(a: any, b: any, obj: { getVal: (k: number) => number }) {',
      '  const sameIdent = a === a;', // matches LOGIC-030
      '  const sameWrappedExpr = (obj.getVal(1)) !== obj.getVal(1);', // matches LOGIC-030
      '  const diffIdent = a === b;', // does NOT match
      '  const diffCallArg = obj.getVal(1) === obj.getVal(2);', // does NOT match
      '  return [sameIdent, sameWrappedExpr, diffIdent, diffCallArg];',
      '}',
    ].join('\n');

    const res = evaluateCompiledRulePack(
      capturePack,
      parseSource(src, 'cap.ts').ast!,
      src,
      'cap.ts'
    );
    expect(res.complete).toBe(true);
    const hitLines = res.findings
      .filter((f) => f.ruleId === 'LOGIC-030')
      .map((f) => f.location.line);
    expect(hitLines).toEqual([2, 3]);

    // Capture rollback prevents stale capture from failed `any` branch from matching
    expect(res.findings.filter((f) => f.ruleId === 'LOGIC-031')).toHaveLength(0);
  });

  it('maintains worker/inline parity and shadow-only isolation for v0.3 packs and keeps console autofix disabled', async () => {
    const workspaceA = makeTempDir('antislop-006b-a-');
    const workspaceB = makeTempDir('antislop-006b-b-');

    const v03PackObj = makeV03Pack([
      {
        id: 'LOGIC-040',
        entryKind: 'CatchClause',
        match: {
          op: 'all',
          of: [
            { op: 'at', path: ['body'], match: { op: 'count', path: ['stmts'], compare: 'eq', value: 0 } },
            { op: 'not', of: { op: 'hasComment', position: 'any' } },
          ],
        },
      },
      {
        id: 'ARTIFACT-040',
        category: 'artifact',
        entryKind: 'Identifier',
        match: { op: 'binding', kind: 'variable', state: 'unused' },
      },
      {
        id: 'LOGIC-041',
        entryKind: 'BinaryExpression',
        match: {
          op: 'all',
          of: [
            { op: 'at', path: ['left'], unwrapParens: true, match: { op: 'capture', as: 'lhs' } },
            { op: 'at', path: ['right'], unwrapParens: true, match: { op: 'matchesCapture', name: 'lhs' } },
          ],
        },
      },
    ]);

    const packPath = path.join(workspaceA, 'v03-shadow.json');
    fs.writeFileSync(packPath, JSON.stringify(v03PackObj), 'utf-8');

    const files: Record<string, string> = {
      'src/one.ts': [
        'export function fn(v: number, popNext: () => number) {',
        '  const unusedLocal = 1;',
        '  console.log("debug", popNext());',
        '  try { return v === v ? 1 : 0; } catch (e) {}',
        '}',
      ].join('\n'),
      'src/two.ts': [
        'export function ok() {',
        '  try { return 1; } catch (e) { /* intentional */ }',
        '}',
      ].join('\n'),
    };

    for (const [rel, content] of Object.entries(files)) {
      for (const root of [workspaceA, workspaceB]) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf-8');
      }
    }

    // 1. Console statement auto-removal is disabled even with debug marker & side-effecting call arg
    const singleAnalysis = analyzeSourceApi(files['src/one.ts'], 'src/one.ts');
    const consoleIssue = singleAnalysis.issues.find((i) => i.ruleId === 'ARTIFACT-001');
    expect(consoleIssue).toBeDefined();
    expect(consoleIssue!.fix).toBeUndefined();
    const fixAttempt = applyFixesToWorkspace(singleAnalysis.issues, workspaceA);
    expect(fixAttempt.fixesApplied).toBe(0);

    // 2. Normal vs v0.3 shadow isolation across pipeline
    const normalRes = await runScanPipeline({ targetPath: workspaceA, concurrency: 2 });
    const shadowRes = await runScanPipeline({
      targetPath: workspaceB,
      concurrency: 2,
      shadow: true,
      shadowPackPath: packPath,
    });

    expect(normalRes.shadow).toBeUndefined();
    expect(shadowRes.shadow).toBeDefined();
    expect(shadowRes.shadow!.complete).toBe(true);
    expect(new Set(shadowRes.shadow!.findings.map((f) => f.ruleId))).toEqual(
      new Set(['LOGIC-040', 'ARTIFACT-040', 'LOGIC-041'])
    );
    expect(stripIssueIds(shadowRes.issues)).toEqual(stripIssueIds(normalRes.issues));
    expect(shadowRes.score).toEqual(normalRes.score);
    expect(shadowRes.metrics).toEqual(normalRes.metrics);
    expect(shadowRes.gateResult).toEqual(normalRes.gateResult);

    // 3. Worker-thread vs inline parity for v0.3 pack
    const loadedV03 = loadRulePack(packPath);
    expect(loadedV03.ok).toBe(true);
    const batchFiles = Object.keys(files).map((rel) => makeDiscoveredFile(workspaceB, rel));
    const batches: WorkerBatchTask[] = [{ batchId: 0, files: batchFiles, verbose: false }];

    const workerPool = new WorkerPool(1, undefined, { shadowPack: loadedV03.pack! });
    const inlinePool = new WorkerPool(
      1,
      path.join(os.tmpdir(), 'nonexistent-worker-006b.js'),
      { shadowPack: loadedV03.pack! }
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

    expect(stripIssueIds(workerRes.shadowResult!.findings)).toEqual(
      stripIssueIds(inlineRes.shadowResult!.findings)
    );
    expect(workerRes.shadowResult!.stats).toEqual(inlineRes.shadowResult!.stats);
  }, 15000);
});
