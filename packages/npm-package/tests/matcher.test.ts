import { describe, it, expect } from 'vitest';
import { parseSource } from '../src/ast/parser.js';
import { buildLineMap } from '../src/ast/visitor.js';
import {
  BudgetExhaustedError,
  EvaluationBudgetTracker,
  compilePredicate,
  compileRulePack,
  createExperimentalMatcher,
  evaluateCompiledRulePack,
  isDeclarationFile,
  resolveRuleLanguage,
  resolveRuntimeBudgetLimits,
  validateRulePack,
  type RulePack,
} from '../src/knowledge/index.js';

function makeValidatedPack(
  rules: Array<Record<string, unknown>>,
  packId = 'operator-test-pack'
): RulePack {
  const res = validateRulePack({
    schemaVersion: '0.2.0',
    packId,
    packVersion: '0.2.0',
    astDialect: 'swc-core-1.x-raw',
    activation: 'shadow-only',
    rules: rules.map((r, i) => ({
      id: `LOGIC-${String(100 + i).padStart(3, '0')}`,
      name: `test-rule-${i}`,
      category: 'logic',
      severity: 'warning',
      languages: ['js', 'jsx', 'ts', 'tsx'],
      entryKind: 'Module',
      requires: ['ast'],
      status: 'experimental',
      defaultEnabled: false,
      migration: 'new-proposed',
      message: 'Matched',
      explanation: 'Explanation',
      remediationSuggestion: 'Fix',
      limitations: ['Test rule.'],
      references: ['TEST:op'],
      autofix: false,
      ...r,
    })),
  });
  if (!res.ok) {
    throw new Error(`Invalid test pack: ${res.diagnostics.map((d) => d.message).join('; ')}`);
  }
  return res.pack;
}

describe('ENGINE-003 Task B & H: Generic Operator Semantics', () => {
  it('evaluates kind, eq, neq with strict typed scalar semantics and missing vs null distinction', () => {
    const kindFn = compilePredicate({ op: 'kind', is: 'Identifier' });
    const budget = new EvaluationBudgetTracker();
    expect(kindFn({ type: 'Identifier', value: 'x' }, budget)).toBe(true);
    expect(kindFn(Object.create({ type: 'Identifier' }), budget)).toBe(false);
    expect(kindFn(null, budget)).toBe(false);

    const eqOne = compilePredicate({ op: 'eq', value: 1 });
    const neqOne = compilePredicate({ op: 'neq', value: 1 });
    const eqNull = compilePredicate({ op: 'eq', value: null });
    const neqNull = compilePredicate({ op: 'neq', value: null });

    expect(eqOne(1, budget)).toBe(true);
    expect(eqOne(1.0, budget)).toBe(true);
    expect(eqOne('1', budget)).toBe(false);
    expect(eqOne(true, budget)).toBe(false);
    expect(eqOne(Number.NaN, budget)).toBe(false);
    expect(eqOne(Number.POSITIVE_INFINITY, budget)).toBe(false);
    expect(eqOne({}, budget)).toBe(false);

    expect(neqOne(2, budget)).toBe(true);
    expect(neqOne('1', budget)).toBe(true);
    expect(neqOne(null, budget)).toBe(true);
    expect(neqOne({}, budget)).toBe(false);
    expect(neqOne(Number.NaN, budget)).toBe(false);

    expect(eqNull(null, budget)).toBe(true);
    expect(neqNull(null, budget)).toBe(false);

    // Missing property never matches eq OR neq, whereas explicit null matches eq(null) and neq(1)
    const atMissingNeq = compilePredicate({
      op: 'at',
      path: ['missingField'],
      match: { op: 'neq', value: 1 },
    });
    const atMissingEqNull = compilePredicate({
      op: 'at',
      path: ['missingField'],
      match: { op: 'eq', value: null },
    });
    expect(atMissingNeq({}, budget)).toBe(false);
    expect(atMissingEqNull({}, budget)).toBe(false);
    expect(atMissingNeq({ missingField: null }, budget)).toBe(true);
    expect(atMissingEqNull({ missingField: null }, budget)).toBe(true);
  });

  it('evaluates all and any with left-to-right short-circuiting', () => {
    const budgetAll = new EvaluationBudgetTracker();
    const allFn = compilePredicate({
      op: 'all',
      of: [
        { op: 'kind', is: 'Identifier' },
        { op: 'at', path: ['value'], match: { op: 'eq', value: 'x' } },
      ],
    });
    // Fails on first branch -> must NOT charge path step on second branch
    expect(allFn({ type: 'NumericLiteral', value: 1 }, budgetAll)).toBe(false);
    expect(budgetAll.getSnapshot().pathStepsCount).toBe(0);

    const budgetAny = new EvaluationBudgetTracker();
    const anyFn = compilePredicate({
      op: 'any',
      of: [
        { op: 'kind', is: 'Identifier' },
        { op: 'at', path: ['value'], match: { op: 'eq', value: 'x' } },
      ],
    });
    // Succeeds on first branch -> must NOT charge path step on second branch
    expect(anyFn({ type: 'Identifier', value: 'x' }, budgetAny)).toBe(true);
    expect(budgetAny.getSnapshot().pathStepsCount).toBe(0);
  });

  it('enforces own-property-only paths in at (rejecting inherited properties)', () => {
    const budget = new EvaluationBudgetTracker();
    const protoObj = Object.create({ inherited: 'secret' });
    const pred = compilePredicate({
      op: 'at',
      path: ['inherited'],
      match: { op: 'eq', value: 'secret' },
    });
    expect(pred(protoObj, budget)).toBe(false);
    expect(pred({ inherited: 'secret' }, budget)).toBe(true);
  });

  it('evaluates count on arrays (including null holes) and rejects missing/non-array even for count 0', () => {
    const budget = new EvaluationBudgetTracker();
    const countZero = compilePredicate({
      op: 'count',
      path: ['items'],
      compare: 'eq',
      value: 0,
    });
    expect(countZero({}, budget)).toBe(false);
    expect(countZero({ items: 'not-array' }, budget)).toBe(false);
    expect(countZero({ items: [] }, budget)).toBe(true);

    const countNullHoles = compilePredicate({
      op: 'count',
      path: ['elements'],
      where: { op: 'eq', value: null },
      compare: 'gte',
      value: 2,
    });
    expect(countNullHoles({ elements: [null, { v: 1 }, null] }, budget)).toBe(true);
    expect(countNullHoles({ elements: [null, { v: 1 }] }, budget)).toBe(false);
  });

  it('evaluates ordered duplicate projections, fallback alternatives, property-string, and collision resistance', () => {
    const budget = new EvaluationBudgetTracker();

    // Multiple projections: failed first projection falls back to second projection; item skipped if all fail
    const dupFallback = compilePredicate({
      op: 'duplicates',
      path: ['items'],
      projections: [
        {
          where: { op: 'kind', is: 'KeyValue' },
          parts: [{ path: ['key'], normalize: 'property-string' }],
        },
        {
          where: { op: 'kind', is: 'Shorthand' },
          parts: [{ path: ['id'], normalize: 'property-string' }],
        },
      ],
    });

    expect(
      dupFallback(
        {
          items: [
            { type: 'Spread' }, // all projections fail -> skipped
            { type: 'KeyValue', key: 100 }, // projection 0 -> "100"
            { type: 'Shorthand', id: 1e2 }, // projection 1 -> "100" -> duplicate!
          ],
        },
        budget
      )
    ).toBe(true);

    // Delimiter collision resistance & type preservation (`typed`)
    const dupMultiPart = compilePredicate({
      op: 'duplicates',
      path: ['items'],
      projections: [
        {
          parts: [
            { path: ['a'], normalize: 'typed' },
            { path: ['b'], normalize: 'typed' },
          ],
        },
      ],
    });
    expect(
      dupMultiPart(
        {
          items: [
            { a: 'x|y', b: 'z' },
            { a: 'x', b: 'y|z' }, // must NOT collide with "x|y" + "z"
            { a: 1, b: true },
            { a: '1', b: 'true' }, // must NOT collide across types
          ],
        },
        budget
      )
    ).toBe(false);

    // ECMAScript property-string numeric formatting: fractional, negative zero, exponential, and rejecting boolean/null
    const dupPropString = compilePredicate({
      op: 'duplicates',
      path: ['items'],
      projections: [{ parts: [{ path: ['k'], normalize: 'property-string' }] }],
    });
    expect(dupPropString({ items: [{ k: -0 }, { k: '0' }] }, budget)).toBe(true);
    expect(dupPropString({ items: [{ k: 1.5 }, { k: '1.5' }] }, budget)).toBe(true);
    expect(dupPropString({ items: [{ k: 1e-7 }, { k: '1e-7' }] }, budget)).toBe(true);
    expect(dupPropString({ items: [{ k: 1e21 }, { k: String(1e21) }] }, budget)).toBe(true);
    expect(dupPropString({ items: [{ k: true }, { k: true }] }, budget)).toBe(false);
    expect(dupPropString({ items: [{ k: null }, { k: null }] }, budget)).toBe(false);
  });

  it('enforces 32-wrapper parenthesis limit in at and per projection part', () => {
    const wrapParens = (inner: unknown, depth: number): unknown => {
      let curr = inner;
      for (let i = 0; i < depth; i++) {
        curr = { type: 'ParenthesisExpression', expression: curr };
      }
      return curr;
    };

    const atPred = compilePredicate({
      op: 'at',
      path: ['arg'],
      unwrapParens: true,
      match: { op: 'kind', is: 'Identifier' },
    });

    // 32 wrappers passes, 33 throws PAREN_UNWRAP_LIMIT_EXCEEDED
    expect(atPred({ arg: wrapParens({ type: 'Identifier' }, 32) }, new EvaluationBudgetTracker())).toBe(true);
    expect(() =>
      atPred({ arg: wrapParens({ type: 'Identifier' }, 33) }, new EvaluationBudgetTracker())
    ).toThrow(BudgetExhaustedError);

    // Projection part: 32 total wrappers across before-segment + after-segment passes; 33 fails
    const projPred = compilePredicate({
      op: 'duplicates',
      path: ['cases'],
      projections: [
        {
          parts: [{ path: ['test', 'value'], unwrapParens: true, normalize: 'typed' }],
        },
      ],
    });

    // 16 wrappers around SwitchCase + 16 wrappers around NumericLiteral = 32 total
    const case32 = wrapParens(
      { type: 'SwitchCase', test: wrapParens({ type: 'NumericLiteral', value: 1 }, 16) },
      16
    );
    expect(
      projPred({ cases: [case32, { type: 'SwitchCase', test: { type: 'NumericLiteral', value: 1 } }] }, new EvaluationBudgetTracker())
    ).toBe(true);

    // 16 wrappers around SwitchCase + 17 wrappers around NumericLiteral = 33 total -> fails!
    const case33 = wrapParens(
      { type: 'SwitchCase', test: wrapParens({ type: 'NumericLiteral', value: 1 }, 17) },
      16
    );
    expect(() =>
      projPred({ cases: [case33] }, new EvaluationBudgetTracker())
    ).toThrow(BudgetExhaustedError);
  });
});

describe('ENGINE-003 Task C, D, E, F, H: Budgets, Eligibility, Cycles, and Incomplete Analysis', () => {
  it('maps extensions case-insensitively and handles declaration files properly', () => {
    expect(resolveRuleLanguage('file.js')).toBe('js');
    expect(resolveRuleLanguage('file.MJS')).toBe('js');
    expect(resolveRuleLanguage('file.cjs')).toBe('js');
    expect(resolveRuleLanguage('comp.JSX')).toBe('jsx');
    expect(resolveRuleLanguage('mod.ts')).toBe('ts');
    expect(resolveRuleLanguage('mod.MTS')).toBe('ts');
    expect(resolveRuleLanguage('mod.cts')).toBe('ts');
    expect(resolveRuleLanguage('view.TSX')).toBe('tsx');
    expect(resolveRuleLanguage('style.css')).toBeNull();
    expect(resolveRuleLanguage('script.py')).toBeNull();
    expect(resolveRuleLanguage('Makefile')).toBeNull();

    expect(isDeclarationFile('global.d.ts')).toBe(true);
    expect(isDeclarationFile('mod.D.MTS')).toBe(true);
    expect(isDeclarationFile('mod.d.cts')).toBe(true);
    expect(isDeclarationFile('app.ts')).toBe(false);
  });

  it('rejects weakening runtime budget overrides', () => {
    expect(() => resolveRuntimeBudgetLimits({ maxRuleOperationsPerFile: 200_000 })).toThrow(RangeError);
    expect(() => resolveRuntimeBudgetLimits({ maxPackOperationsPerFile: 5_000_000 })).toThrow(RangeError);
    expect(() => resolveRuntimeBudgetLimits({ maxArrayEntries: 200_000 })).toThrow(RangeError);
    expect(() => resolveRuntimeBudgetLimits({ maxParenUnwrapDepth: 64 })).toThrow(RangeError);
    expect(() => resolveRuntimeBudgetLimits({ maxRuleOperationsPerFile: 0 })).toThrow(RangeError);
  });

  it('returns explicit incomplete-analysis status and discards findings on budget/array/span/cycle/depth failures', () => {
    // 1. Array limit exceeded
    const arrayPack = makeValidatedPack([
      {
        entryKind: 'ArrayExpression',
        match: { op: 'count', path: ['elements'], compare: 'gte', value: 1 },
      },
    ]);
    const bigArraySource = `debugger;\nconst arr = [${Array.from({ length: 15 }, (_, i) => i).join(',')}];`;
    const bigParsed = parseSource(bigArraySource, 'arr.js');
    const arrRes = evaluateCompiledRulePack(
      compileRulePack(arrayPack),
      bigParsed.ast!,
      bigArraySource,
      'arr.js',
      undefined,
      { runtimeLimits: { maxArrayEntries: 10 } }
    );
    expect(arrRes.complete).toBe(false);
    expect(arrRes.incompleteReason).toBe('ARRAY_LIMIT_EXCEEDED');
    expect(arrRes.findings).toEqual([]);
    expect(arrRes.diagnostics).toHaveLength(1);

    // 2. Per-rule operation budget exceeded (even after earlier rule matched!)
    const multiRulePack = makeValidatedPack([
      {
        id: 'ARTIFACT-091',
        entryKind: 'DebuggerStatement',
        match: { op: 'kind', is: 'DebuggerStatement' },
      },
      {
        id: 'LOGIC-091',
        entryKind: 'ArrayExpression',
        match: { op: 'count', path: ['elements'], compare: 'gte', value: 1 },
      },
    ]);
    const dbgAndArrSrc = 'debugger;\nconst x = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];';
    const dbgParsed = parseSource(dbgAndArrSrc, 'budget.js');
    const ruleBudgetRes = evaluateCompiledRulePack(
      compileRulePack(multiRulePack),
      dbgParsed.ast!,
      dbgAndArrSrc,
      'budget.js',
      undefined,
      { runtimeLimits: { maxRuleOperationsPerFile: 5 } }
    );
    expect(ruleBudgetRes.complete).toBe(false);
    expect(ruleBudgetRes.incompleteReason).toBe('RULE_OPERATION_BUDGET_EXCEEDED');
    expect(ruleBudgetRes.diagnostics[0].ruleId).toBe('LOGIC-091');
    // Partial findings from earlier ARTIFACT-091 MUST be discarded!
    expect(ruleBudgetRes.findings).toEqual([]);

    // 3. Per-pack operation budget exceeded across multiple rules
    const packBudgetRes = evaluateCompiledRulePack(
      compileRulePack(multiRulePack),
      dbgParsed.ast!,
      dbgAndArrSrc,
      'budget.js',
      undefined,
      { runtimeLimits: { maxRuleOperationsPerFile: 100, maxPackOperationsPerFile: 6 } }
    );
    expect(packBudgetRes.complete).toBe(false);
    expect(packBudgetRes.incompleteReason).toBe('PACK_OPERATION_BUDGET_EXCEEDED');
    expect(packBudgetRes.findings).toEqual([]);

    // 4. Missing/invalid anchor span must return incomplete analysis, never fabricate location
    const spanPack = makeValidatedPack([
      {
        id: 'ARTIFACT-092',
        entryKind: 'DebuggerStatement',
        match: { op: 'kind', is: 'DebuggerStatement' },
      },
    ]);
    const spanSrc = 'debugger;';
    const spanParsed = parseSource(spanSrc, 'badspan.js');
    delete (spanParsed.ast!.body[0] as any).span;
    const badSpanRes = evaluateCompiledRulePack(
      compileRulePack(spanPack),
      spanParsed.ast!,
      spanSrc,
      'badspan.js'
    );
    expect(badSpanRes.complete).toBe(false);
    expect(badSpanRes.incompleteReason).toBe('INVALID_ANCHOR_SPAN');
    expect(badSpanRes.findings).toEqual([]);

    // 5. Cyclic AST triggers explicit incomplete analysis
    const cyclicAst: any = {
      type: 'Module',
      span: { start: 1, end: 10 },
      body: [{ type: 'DebuggerStatement', span: { start: 1, end: 10 } }],
    };
    cyclicAst.body.push(cyclicAst);
    const cycleRes = evaluateCompiledRulePack(
      compileRulePack(spanPack),
      cyclicAst,
      spanSrc,
      'cycle.js'
    );
    expect(cycleRes.complete).toBe(false);
    expect(cycleRes.incompleteReason).toBe('AST_CYCLE_DETECTED');
    expect(cycleRes.findings).toEqual([]);

    // 6. Deeply nested AST (> maxAstTraversalDepth) triggers AST_DEPTH_EXCEEDED; within limit succeeds
    const deepExpr = `${'('.repeat(600)}1${')'.repeat(600)};`;
    const deepParsed = parseSource(deepExpr, 'deep.js');
    expect(deepParsed.ast).not.toBeNull();
    const deepExceeded = evaluateCompiledRulePack(
      compileRulePack(spanPack),
      deepParsed.ast!,
      deepExpr,
      'deep.js',
      buildLineMap(deepExpr),
      { runtimeLimits: { maxAstTraversalDepth: 100 } }
    );
    expect(deepExceeded.complete).toBe(false);
    expect(deepExceeded.incompleteReason).toBe('AST_DEPTH_EXCEEDED');
    expect(deepExceeded.findings).toEqual([]);

    const deepOk = evaluateCompiledRulePack(
      compileRulePack(spanPack),
      deepParsed.ast!,
      deepExpr,
      'deep.js'
    );
    expect(deepOk.complete).toBe(true);
    expect(deepOk.findings).toEqual([]);
  });

  it('produces deterministic results across repeated executions with no state leakage across files', () => {
    const pack = makeValidatedPack([
      {
        id: 'ARTIFACT-093',
        entryKind: 'DebuggerStatement',
        match: { op: 'kind', is: 'DebuggerStatement' },
      },
      {
        id: 'LOGIC-093',
        entryKind: 'ArrayExpression',
        match: { op: 'count', path: ['elements'], compare: 'gte', value: 1 },
      },
    ]);
    const matcher = createExperimentalMatcher(pack);

    // Run 1: incomplete due to budget exhaustion on file 1
    const src1 = 'const x = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];';
    const ast1 = parseSource(src1, 'f1.ts').ast!;
    const r1 = matcher.evaluate(ast1, src1, 'f1.ts', undefined, {
      runtimeLimits: { maxRuleOperationsPerFile: 4 },
    });
    expect(r1.complete).toBe(false);

    // Run 2 & Run 3: valid file 2 evaluated repeatedly by same matcher instance must succeed identically
    const src2 = 'debugger;\nconst y = [1];';
    const ast2 = parseSource(src2, 'f2.ts').ast!;
    const r2 = matcher.evaluate(ast2, src2, 'f2.ts');
    const r3 = matcher.evaluate(ast2, src2, 'f2.ts');

    expect(r2.complete).toBe(true);
    expect(r3.complete).toBe(true);
    expect(r2.findings.map((f) => ({ ruleId: f.ruleId, loc: f.location }))).toEqual([
      { ruleId: 'ARTIFACT-093', loc: { file: 'f2.ts', line: 1, column: 1, endLine: 1, endColumn: 10 } },
      { ruleId: 'LOGIC-093', loc: { file: 'f2.ts', line: 2, column: 11, endLine: 2, endColumn: 14 } },
    ]);
    expect(r3.findings.map((f) => ({ ruleId: f.ruleId, loc: f.location }))).toEqual(
      r2.findings.map((f) => ({ ruleId: f.ruleId, loc: f.location }))
    );
    expect(r3.stats).toEqual(r2.stats);
  });
});
