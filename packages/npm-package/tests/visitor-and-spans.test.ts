import { describe, it, expect } from 'vitest';
import { parseSource } from '../src/ast/parser.js';
import {
  buildLineMap,
  swcOffsetToCharIndex,
  swcSpanToCharRange,
  trySwcSpanToCharRange,
  getStatementRemovalRange,
  tryGetStatementRemovalRange,
  offsetToLineColumn,
  trySpanToSourceLocation,
  validateSwcSpan,
  visitAst,
  visitAstWithContext,
} from '../src/ast/visitor.js';
import { analyzeSource, applyEditsToSource } from '../src/index.js';
import { executeRules } from '../src/rules/index.js';

describe('Task B: BOM and Unicode source-location handling', () => {
  it('maps plain ASCII spans and columns accurately', () => {
    const source = 'debugger;\nconst x = 1;';
    const { ast } = parseSource(source, 'ascii.ts');
    expect(ast).not.toBeNull();
    const lineMap = buildLineMap(source);

    const dbg = ast!.body[0];
    expect(dbg.type).toBe('DebuggerStatement');
    const range = swcSpanToCharRange(lineMap, dbg.span);
    expect(source.slice(range.start, range.end)).toBe('debugger;');
    expect(offsetToLineColumn(lineMap, dbg.span.start)).toEqual({ line: 1, column: 1 });
    expect(offsetToLineColumn(lineMap, dbg.span.end)).toEqual({ line: 1, column: 10 });
  });

  it('compensates for a single leading UTF-8 BOM without modifying original source', () => {
    const source = '\uFEFFdebugger;';
    const { ast } = parseSource(source, 'bom.ts');
    expect(ast).not.toBeNull();

    const lineMap = buildLineMap(source);
    expect(lineMap.source).toBe(source);
    expect(lineMap.source.startsWith('\uFEFF')).toBe(true);

    const dbg = ast!.body[0];
    const range = swcSpanToCharRange(lineMap, dbg.span);
    expect(range).toEqual({ start: 1, end: 10 });
    expect(source.slice(range.start, range.end)).toBe('debugger;');

    // Autofix must remove only `debugger;` and preserve the leading BOM
    const analysis = analyzeSource(source, 'bom.ts');
    const dbgIssue = analysis.issues.find((i) => i.ruleId === 'ARTIFACT-002');
    expect(dbgIssue).toBeDefined();
    expect(dbgIssue!.fix).toBeDefined();
    const { updatedSource, appliedCount } = applyEditsToSource(source, [dbgIssue!.fix!]);
    expect(appliedCount).toBe(1);
    expect(updatedSource).toBe('\uFEFF');
  });

  it('handles leading BOM followed by multibyte Unicode, emoji surrogate pairs, and CRLF', () => {
    const source = '\uFEFF// 🚀🔥 café\r\nconst a = "👨‍👩‍👧‍👦";\r\ndebugger;\r\nconst b = 1;';
    const { ast } = parseSource(source, 'bom-unicode.ts');
    expect(ast).not.toBeNull();

    const lineMap = buildLineMap(source);
    const dbg = ast!.body.find((n: any) => n.type === 'DebuggerStatement')!;
    expect(dbg).toBeDefined();

    const range = swcSpanToCharRange(lineMap, dbg.span);
    expect(source.slice(range.start, range.end)).toBe('debugger;');

    const startLoc = offsetToLineColumn(lineMap, dbg.span.start);
    expect(startLoc).toEqual({ line: 3, column: 1 });

    const analysis = analyzeSource(source, 'bom-unicode.ts');
    const dbgIssue = analysis.issues.find((i) => i.ruleId === 'ARTIFACT-002');
    expect(dbgIssue).toBeDefined();
    expect(dbgIssue!.location.line).toBe(3);
    expect(dbgIssue!.location.column).toBe(1);
    expect(dbgIssue!.fix).toBeDefined();

    const { updatedSource } = applyEditsToSource(source, [dbgIssue!.fix!]);
    expect(updatedSource).toBe('\uFEFF// 🚀🔥 café\r\nconst a = "👨‍👩‍👧‍👦";\r\nconst b = 1;');
  });

  it('does not apply BOM compensation twice across repeated conversions or manual LineMaps', () => {
    const source = '\uFEFFconst msg = "héllo"; debugger;';
    const { ast } = parseSource(source, 'double-comp.ts');
    expect(ast).not.toBeNull();

    const lineMap = buildLineMap(source);
    const dbg = ast!.body[1];
    const r1 = swcSpanToCharRange(lineMap, dbg.span);
    const r2 = swcSpanToCharRange(lineMap, dbg.span);
    expect(r1).toEqual(r2);
    expect(source.slice(r1.start, r1.end)).toBe('debugger;');

    // Manual LineMap omitting optional bomByteOffset should derive BOM offset once
    const manualMap = {
      lineStarts: lineMap.lineStarts,
      source: lineMap.source,
      buffer: lineMap.buffer,
      byteToChar: lineMap.byteToChar,
    };
    const r3 = swcSpanToCharRange(manualMap, dbg.span);
    expect(r3).toEqual(r1);
    expect(source.slice(r3.start, r3.end)).toBe('debugger;');
  });

  it('handles non-BOM emoji, surrogate pairs, CRLF, and mid-file BOM characters accurately', () => {
    const source = '// 🎉 café\r\nconst label = "🚀\uFEFFok";\r\ndebugger;\r\n';
    const analysis = analyzeSource(source, 'emoji-crlf.ts');
    const dbgIssue = analysis.issues.find((i) => i.ruleId === 'ARTIFACT-002');
    expect(dbgIssue).toBeDefined();
    expect(dbgIssue!.location.line).toBe(3);
    expect(dbgIssue!.location.column).toBe(1);
    expect(dbgIssue!.fix).toBeDefined();

    const { updatedSource } = applyEditsToSource(source, [dbgIssue!.fix!]);
    expect(updatedSource).toBe('// 🎉 café\r\nconst label = "🚀\uFEFFok";\r\n');
  });

  it('handles multiple sequential parseSource calls in the same process accurately', () => {
    const sources = [
      '\uFEFFdebugger;',
      '// 🚀\ndebugger;',
      '\uFEFF// café\r\nconst x = 1;\r\ndebugger;',
      'const y = 2;\ndebugger;',
    ];

    for (const src of sources) {
      const { ast } = parseSource(src, 'multi.ts');
      expect(ast).not.toBeNull();
      const lineMap = buildLineMap(src);
      const dbg = ast!.body.find((n: any) => n.type === 'DebuggerStatement')!;
      const range = swcSpanToCharRange(lineMap, dbg.span);
      expect(src.slice(range.start, range.end)).toBe('debugger;');
    }
  });

  it('throws RangeError instead of silently clamping out-of-bounds or non-finite offsets', () => {
    const lineMap = buildLineMap('debugger;');
    expect(() => swcOffsetToCharIndex(lineMap, 0)).toThrow(RangeError);
    expect(() => swcOffsetToCharIndex(lineMap, -5)).toThrow(RangeError);
    expect(() => swcOffsetToCharIndex(lineMap, Number.NaN)).toThrow(RangeError);
    expect(() => swcOffsetToCharIndex(lineMap, 999)).toThrow(RangeError);
    expect(() => swcSpanToCharRange(lineMap, { start: 5, end: 2 })).toThrow(RangeError);
    expect(() => getStatementRemovalRange(lineMap, { start: 1, end: 999 })).toThrow(RangeError);
    expect(() => offsetToLineColumn(lineMap, 0)).toThrow(RangeError);

    const bomMap = buildLineMap('\uFEFFdebugger;');
    // Max valid SWC offset after 3-byte BOM removal is 9 + 1 = 10
    expect(swcOffsetToCharIndex(bomMap, 10)).toBe(10);
    expect(() => swcOffsetToCharIndex(bomMap, 11)).toThrow(RangeError);
  });
});

describe('Task C: Hardened AST traversal and backward-compatible API', () => {
  it('traverses untyped wrapper objects while preserving legacy parent vs contextual nearestTypedParent', () => {
    const source = [
      'const arr = [1, , a ? (b ? 1 : 2) : 3, ...rest];',
      'foo(bar!);',
      'const jsx = <Comp prop={val!} />;',
      'const obj = { get x(): any { debugger; return 1; }, set x(v: any) { debugger; } };',
      'function fn(p: any): any { return p; }',
    ].join('\n');

    const { ast } = parseSource(source, 'wrappers.tsx');
    expect(ast).not.toBeNull();

    const legacyVisits: Array<{ type: string; parentType: string | undefined }> = [];
    visitAst(ast!, (node, parent) => {
      legacyVisits.push({ type: node.type, parentType: parent?.type });
    });

    // Legacy visitAst passes untyped wrappers as `parent` (parent.type === undefined)
    const legacyArrCond = legacyVisits.find(
      (v) => v.type === 'ConditionalExpression' && v.parentType === undefined
    );
    expect(legacyArrCond).toBeDefined();
    expect(legacyVisits.filter((v) => v.type === 'DebuggerStatement')).toHaveLength(2);
    expect(legacyVisits.filter((v) => v.type === 'TsKeywordType')).toHaveLength(4);
    expect(legacyVisits.filter((v) => v.type === 'TsNonNullExpression')).toHaveLength(2);

    // Contextual traversal provides both rawParent and nearestTypedParent
    const ctxVisits: Array<{
      type: string;
      rawParentType: string | undefined;
      nearestTypedParentType: string | null;
    }> = [];
    visitAstWithContext(ast!, (node, ctx) => {
      ctxVisits.push({
        type: node.type,
        rawParentType: ctx.rawParent?.type,
        nearestTypedParentType: ctx.nearestTypedParent?.type ?? null,
      });
    });

    const ctxArrCond = ctxVisits.find(
      (v) => v.type === 'ConditionalExpression' && v.rawParentType === undefined
    );
    expect(ctxArrCond?.nearestTypedParentType).toBe('ArrayExpression');

    const ctxCallArg = ctxVisits.find(
      (v) => v.type === 'TsNonNullExpression' && v.nearestTypedParentType === 'CallExpression'
    );
    expect(ctxCallArg).toBeDefined();
    expect(ctxCallArg?.rawParentType).toBeUndefined();

    const ctxJsxContainer = ctxVisits.find(
      (v) =>
        v.type === 'TsNonNullExpression' &&
        v.nearestTypedParentType === 'JSXExpressionContainer'
    );
    expect(ctxJsxContainer).toBeDefined();

    const getterBody = ctxVisits.find(
      (v) => v.type === 'FunctionBody' && v.nearestTypedParentType === 'GetterProperty'
    );
    const setterBody = ctxVisits.find(
      (v) => v.type === 'FunctionBody' && v.nearestTypedParentType === 'SetterProperty'
    );
    expect(getterBody).toBeDefined();
    expect(setterBody).toBeDefined();
  });

  it('recognizes only own non-empty string `type` properties and skips span/ctxt metadata', () => {
    const inherited = Object.create({ type: 'FakeInheritedNode' });
    inherited.child = { type: 'Identifier', value: 'fromInherited' };

    const syntheticAst: any = {
      type: 'Module',
      span: { start: 1, end: 10, hidden: { type: 'ShouldNotVisitSpan' } },
      ctxt: { type: 'ShouldNotVisitCtxt' },
      body: [
        { type: 123, nested: { type: 'Identifier', value: 'underNumericType' } },
        { type: '', nested: { type: 'Identifier', value: 'underEmptyType' } },
        { type: null, nested: { type: 'Identifier', value: 'underNullType' } },
        inherited,
        {
          // Missing span on parent must not prevent visiting children
          type: 'KeyValueProperty',
          key: { type: 'Identifier', value: 'k' },
          value: { type: 'NumericLiteral', value: 42 },
        },
      ],
    };

    const visited: Array<{ type: string; value?: unknown; nearestTypedParent: string | null }> = [];
    visitAstWithContext(syntheticAst, (node, ctx) => {
      visited.push({
        type: node.type,
        value: node.value,
        nearestTypedParent: ctx.nearestTypedParent?.type ?? null,
      });
    });

    expect(visited.map((v) => v.type)).toEqual([
      'Module',
      'Identifier',
      'Identifier',
      'Identifier',
      'Identifier',
      'KeyValueProperty',
      'Identifier',
      'NumericLiteral',
    ]);
    expect(visited.some((v) => v.type.startsWith('ShouldNotVisit'))).toBe(false);
    expect(visited.some((v) => v.type === 'FakeInheritedNode')).toBe(false);
  });

  it('handles cyclic objects/arrays safely without infinite loops while visiting non-cyclic shared refs', () => {
    const sharedLeaf = { type: 'NumericLiteral', value: 7 };
    const cyclicNode: any = {
      type: 'Module',
      body: [sharedLeaf, sharedLeaf],
    };
    cyclicNode.self = cyclicNode;
    cyclicNode.body.push(cyclicNode.body);

    const visitedTypes: string[] = [];
    visitAst(cyclicNode, (node) => {
      visitedTypes.push(node.type);
    });

    expect(visitedTypes).toEqual(['Module', 'NumericLiteral', 'NumericLiteral']);
  });

  it('traverses deeply nested AST structures iteratively without stack overflow and preserves deterministic order', () => {
    const depth = 15000;
    let current: any = { type: 'Identifier', value: 'leaf' };
    for (let i = 0; i < depth; i++) {
      current = { type: 'ParenthesisExpression', expression: current };
    }
    const root: any = { type: 'Module', body: [current] };

    let count = 0;
    let lastNode: any = null;
    visitAst(root, (node) => {
      count++;
      lastNode = node;
    });

    expect(count).toBe(depth + 2);
    expect(lastNode?.type).toBe('Identifier');
    expect(lastNode?.value).toBe('leaf');

    // Optional maxDepth prunes safely
    let prunedCount = 0;
    let exceededAt: number | null = null;
    visitAstWithContext(
      root,
      () => {
        prunedCount++;
      },
      {
        maxDepth: 5,
        onMaxDepthExceeded: (_node, d) => {
          exceededAt = d;
        },
      }
    );
    expect(prunedCount).toBe(6); // depths 0..5
    expect(exceededAt).toBe(6);
  });
});

describe('Task D: Safe AST span handling', () => {
  it('distinguishes missing spans from invalid spans', () => {
    const lineMap = buildLineMap('const x = 1;');

    expect(validateSwcSpan(undefined, lineMap)).toEqual({ status: 'missing' });
    expect(validateSwcSpan(null, lineMap)).toEqual({ status: 'missing' });

    expect(validateSwcSpan('1..2', lineMap).status).toBe('invalid');
    expect(validateSwcSpan([], lineMap).status).toBe('invalid');
    expect(validateSwcSpan({}, lineMap).status).toBe('invalid');
    expect(validateSwcSpan({ start: 0, end: 5 }, lineMap).status).toBe('invalid');
    expect(validateSwcSpan({ start: 5, end: 2 }, lineMap).status).toBe('invalid');
    expect(validateSwcSpan({ start: 1.5, end: 5 }, lineMap).status).toBe('invalid');
    expect(validateSwcSpan({ start: 1, end: Number.NaN }, lineMap).status).toBe('invalid');
    expect(validateSwcSpan({ start: 1, end: 999 }, lineMap).status).toBe('invalid');

    expect(validateSwcSpan({ start: 1, end: 13 }, lineMap)).toEqual({
      status: 'valid',
      span: { start: 1, end: 13 },
    });
  });

  it('returns null from safe helpers instead of fabricating locations or unsafe edits', () => {
    const source = 'debugger;';
    const lineMap = buildLineMap(source);

    expect(trySwcSpanToCharRange(lineMap, undefined)).toBeNull();
    expect(trySwcSpanToCharRange(lineMap, { start: 0, end: 5 })).toBeNull();
    expect(tryGetStatementRemovalRange(lineMap, { start: 1, end: 999 })).toBeNull();
    expect(trySpanToSourceLocation(lineMap, null, 'a.ts')).toBeNull();
    expect(trySpanToSourceLocation(lineMap, { start: 5, end: 2 }, 'a.ts')).toBeNull();

    expect(trySpanToSourceLocation(lineMap, { start: 1, end: 10 }, 'a.ts')).toEqual({
      file: 'a.ts',
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 10,
    });
  });

  it('handles SWC nodes without span (KeyValueProperty, SpreadElement) without discarding valid children', () => {
    const source = 'const obj = { a: 1, ...other };';
    const { ast } = parseSource(source, 'obj.ts');
    expect(ast).not.toBeNull();
    const lineMap = buildLineMap(source);

    const nodes: Array<{ type: string; spanStatus: string }> = [];
    visitAst(ast!, (node) => {
      nodes.push({
        type: node.type,
        spanStatus: validateSwcSpan(node.span, lineMap).status,
      });
    });

    expect(nodes).toContainEqual({ type: 'KeyValueProperty', spanStatus: 'missing' });
    expect(nodes).toContainEqual({ type: 'SpreadElement', spanStatus: 'missing' });
    expect(nodes).toContainEqual({ type: 'NumericLiteral', spanStatus: 'valid' });
  });

  it('never generates or applies autofixes from invalid span ranges', () => {
    const source = 'function f() {\nreturn 1;\ndebugger;\n}';
    const lineMap = buildLineMap(source);
    const { ast } = parseSource(source, 'tampered.ts');
    expect(ast).not.toBeNull();

    const fnBody = (ast!.body[0] as any).body;
    const unreachableStmt = fnBody.stmts[1];
    const originalSpan = { ...unreachableStmt.span };
    expect(tryGetStatementRemovalRange(lineMap, originalSpan)).not.toBeNull();

    unreachableStmt.span = { start: 1, end: 9999 };
    expect(tryGetStatementRemovalRange(lineMap, unreachableStmt.span)).toBeNull();

    // Even if ARTIFACT-002 sees an ExpressionStatement parent with an invalid span for console.log, no fix is emitted
    const consoleSrc = 'console.log("hi");';
    const consoleLineMap = buildLineMap(consoleSrc);
    const parsedConsole = parseSource(consoleSrc, 'c.ts');
    (parsedConsole.ast!.body[0] as any).span = { start: 5, end: 2 };
    const issues = executeRules(parsedConsole.ast!, consoleSrc, 'c.ts', consoleLineMap);
    const art1 = issues.find((i) => i.ruleId === 'ARTIFACT-001');
    expect(art1).toBeDefined();
    expect(art1!.fix).toBeUndefined();

    // applyEditsToSource ignores invalid numeric ranges
    const editRes = applyEditsToSource(source, [
      { start: Number.NaN, end: 5, replacement: '' },
      { start: 1.5, end: 5, replacement: '' },
      { start: -1, end: 5, replacement: '' },
      { start: 0, end: 999, replacement: '' },
    ]);
    expect(editRes.appliedCount).toBe(0);
    expect(editRes.updatedSource).toBe(source);
  });

  it('rejects SWC byte offsets pointing inside multibyte UTF-8 characters while preserving valid boundaries and EOF', () => {
    // "🚀" is 4 UTF-8 bytes (1..5), "é" is 2 UTF-8 bytes (5..7)
    const src = '🚀é';
    const lineMap = buildLineMap(src);

    // Valid character boundaries: 1 (start of 🚀), 5 (start of é / end of 🚀), 7 (EOF)
    expect(validateSwcSpan({ start: 1, end: 5 }, lineMap).status).toBe('valid');
    expect(validateSwcSpan({ start: 5, end: 7 }, lineMap).status).toBe('valid');
    expect(validateSwcSpan({ start: 7, end: 7 }, lineMap).status).toBe('valid');
    expect(trySwcSpanToCharRange(lineMap, { start: 1, end: 5 })).toEqual({ start: 0, end: 2 });
    expect(trySwcSpanToCharRange(lineMap, { start: 5, end: 7 })).toEqual({ start: 2, end: 3 });

    // Continuation bytes inside 🚀 (2, 3, 4) and inside é (6)
    for (const badOffset of [2, 3, 4, 6]) {
      expect(validateSwcSpan({ start: badOffset, end: 7 }, lineMap).status).toBe('invalid');
      expect(validateSwcSpan({ start: 1, end: badOffset }, lineMap).status).toBe('invalid');
      expect(trySwcSpanToCharRange(lineMap, { start: badOffset, end: 7 })).toBeNull();
      expect(tryGetStatementRemovalRange(lineMap, { start: 1, end: badOffset })).toBeNull();
      expect(trySpanToSourceLocation(lineMap, { start: badOffset, end: 7 }, 'u.ts')).toBeNull();
      expect(() => swcOffsetToCharIndex(lineMap, badOffset)).toThrow(RangeError);
      expect(() => offsetToLineColumn(lineMap, badOffset)).toThrow(RangeError);
    }

    // With leading BOM: "\uFEFF🚀" -> BOM is 3 bytes; SWC offset 1 = byte 3 (🚀 lead), 2..4 = continuation, 5 = EOF
    const bomSrc = '\uFEFF🚀';
    const bomMap = buildLineMap(bomSrc);
    expect(validateSwcSpan({ start: 1, end: 5 }, bomMap).status).toBe('valid');
    expect(trySwcSpanToCharRange(bomMap, { start: 1, end: 5 })).toEqual({ start: 1, end: 3 });
    expect(validateSwcSpan({ start: 2, end: 5 }, bomMap).status).toBe('invalid');
    expect(trySwcSpanToCharRange(bomMap, { start: 2, end: 5 })).toBeNull();
  });

  it('prevents applyEditsToSource from splitting UTF-16 surrogate pairs while preserving valid and zero-width edits', () => {
    const src = 'a🚀b'; // indices: 0='a', 1..2='🚀' (high=1, low=2), 3='b'
    expect(src.length).toBe(4);

    // Splitting surrogate pair at index 2 (between high surrogate 1 and low surrogate 2) must be rejected
    expect(applyEditsToSource(src, [{ start: 2, end: 4, replacement: 'X' }])).toEqual({
      updatedSource: src,
      appliedCount: 0,
    });
    expect(applyEditsToSource(src, [{ start: 0, end: 2, replacement: 'X' }])).toEqual({
      updatedSource: src,
      appliedCount: 0,
    });
    // Zero-width edit inside surrogate pair must also be rejected
    expect(applyEditsToSource(src, [{ start: 2, end: 2, replacement: 'X' }])).toEqual({
      updatedSource: src,
      appliedCount: 0,
    });

    // Valid zero-width insertion before (1) and after (3) surrogate pair, and full emoji replacement (1..3)
    expect(applyEditsToSource(src, [{ start: 1, end: 1, replacement: '_' }])).toEqual({
      updatedSource: 'a_🚀b',
      appliedCount: 1,
    });
    expect(applyEditsToSource(src, [{ start: 3, end: 3, replacement: '_' }])).toEqual({
      updatedSource: 'a🚀_b',
      appliedCount: 1,
    });
    expect(applyEditsToSource(src, [{ start: 1, end: 3, replacement: 'X' }])).toEqual({
      updatedSource: 'aXb',
      appliedCount: 1,
    });

    // Rejected surrogate-splitting edit must not block a valid overlapping edit
    expect(
      applyEditsToSource(src, [
        { start: 2, end: 4, replacement: 'BAD' },
        { start: 1, end: 3, replacement: 'OK' },
      ])
    ).toEqual({
      updatedSource: 'aOKb',
      appliedCount: 1,
    });
  });
});
