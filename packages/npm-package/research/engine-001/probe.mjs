/**
 * ENGINE-001 Diagnostic SWC AST Compatibility Probe
 * Uses the project's actual src/ast/parser.ts and src/ast/visitor.ts.
 * Writes detailed AST snapshots and compatibility findings to probe-results.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const { parseSource } = require('../../dist/ast/parser.js');
const {
  visitAst,
  buildLineMap,
  offsetToLineColumn,
  swcSpanToCharRange,
} = require('../../dist/ast/visitor.js');

const swcPkgPath = require.resolve('@swc/core/package.json', {
  paths: [path.resolve(__dirname, '../..')],
});
const swcPkg = JSON.parse(fs.readFileSync(swcPkgPath, 'utf-8'));
const swcCore = require(path.dirname(swcPkgPath));

const kitDir = path.resolve(__dirname, '../antislop-rule-kit-v0.1');
const poc10 = JSON.parse(fs.readFileSync(path.join(kitDir, 'poc-10.json'), 'utf-8'));
const fixturesData = JSON.parse(fs.readFileSync(path.join(kitDir, 'fixtures.json'), 'utf-8'));

// --- Probe-only reference evaluator matching OPERATOR-SPEC.md & validate.py ---
const MISSING = Symbol('MISSING');
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype', 'span', 'ctxt']);

function getPath(value, segments) {
  let curr = value;
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return MISSING;
    if (curr === null || curr === undefined || typeof curr !== 'object' || Array.isArray(curr)) {
      return MISSING;
    }
    if (!Object.prototype.hasOwnProperty.call(curr, seg)) {
      return MISSING;
    }
    curr = curr[seg];
  }
  return curr;
}

function scalarKey(v) {
  if (v === null) return ['null', null];
  if (typeof v === 'boolean') return ['boolean', v];
  if (typeof v === 'number' && Number.isFinite(v)) return ['number', v];
  if (typeof v === 'string') return ['string', v];
  return null;
}

function evalPredicate(value, pred) {
  if (value === MISSING) return false;
  switch (pred.op) {
    case 'kind':
      return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.prototype.hasOwnProperty.call(value, 'type') &&
        value.type === pred.is
      );
    case 'eq':
    case 'neq': {
      const a = scalarKey(value);
      const b = scalarKey(pred.value);
      if (!a || !b) return false;
      const same = a[0] === b[0] && a[1] === b[1];
      return pred.op === 'eq' ? same : !same;
    }
    case 'all':
      return pred.of.every((child) => evalPredicate(value, child));
    case 'any':
      return pred.of.some((child) => evalPredicate(value, child));
    case 'at': {
      let val = getPath(value, pred.path);
      if (pred.unwrapParens) {
        let steps = 0;
        while (
          val !== MISSING &&
          val !== null &&
          typeof val === 'object' &&
          !Array.isArray(val) &&
          Object.prototype.hasOwnProperty.call(val, 'type') &&
          val.type === 'ParenthesisExpression'
        ) {
          if (steps >= 32) throw new Error('parenthesis unwrap budget exceeded');
          val = getPath(val, ['expression']);
          steps++;
        }
      }
      return evalPredicate(val, pred.match);
    }
    case 'count': {
      const arr = getPath(value, pred.path);
      if (!Array.isArray(arr)) return false;
      let count = 0;
      for (const item of arr) {
        if (!pred.where || evalPredicate(item, pred.where)) {
          count++;
        }
      }
      if (pred.compare === 'eq') return count === pred.value;
      if (pred.compare === 'gte') return count >= pred.value;
      if (pred.compare === 'lte') return count <= pred.value;
      return false;
    }
    case 'duplicates': {
      const arr = getPath(value, pred.path);
      if (!Array.isArray(arr)) return false;
      const seen = new Set();
      for (const item of arr) {
        if (pred.where && !evalPredicate(item, pred.where)) continue;
        const tuple = [];
        let valid = true;
        for (const kp of pred.keyPaths) {
          const sk = scalarKey(getPath(item, kp));
          if (!sk) {
            valid = false;
            break;
          }
          tuple.push(`${sk[0]}:${JSON.stringify(sk[1])}`);
        }
        if (!valid) continue;
        const sig = tuple.join('|');
        if (seen.has(sig)) return true;
        seen.add(sig);
      }
      return false;
    }
    default:
      throw new Error(`Unsupported op: ${pred.op}`);
  }
}

function evalRuleOnSource(rule, source, filePath) {
  const { ast, error } = parseSource(source, filePath);
  if (!ast) {
    return { error, matches: [], visitedCount: 0, ast: null };
  }
  const lineMap = buildLineMap(source);
  const matches = [];
  let visitedCount = 0;
  visitAst(ast, (node, parent) => {
    visitedCount++;
    if (node.type === rule.entryKind) {
      let matched = false;
      try {
        matched = evalPredicate(node, rule.match);
      } catch (e) {
        matched = false;
      }
      if (matched) {
        const startLoc = node.span ? offsetToLineColumn(lineMap, node.span.start) : null;
        const endLoc = node.span ? offsetToLineColumn(lineMap, node.span.end) : null;
        const charRange = node.span ? swcSpanToCharRange(lineMap, node.span) : null;
        matches.push({
          nodeType: node.type,
          parentType: parent?.type ?? null,
          span: node.span ?? null,
          location: startLoc && endLoc ? { ...startLoc, endLine: endLoc.line, endColumn: endLoc.column } : null,
          charRange,
          slicedText: charRange ? source.slice(charRange.start, charRange.end) : null,
        });
      }
    }
  });
  return { error: null, matches, visitedCount, ast };
}

// 1. Run all fixtures from fixtures.json against real SWC AST
const rulesById = Object.fromEntries(poc10.rules.map((r) => [r.id, r]));
const fixtureProbeResults = [];

for (const fx of fixturesData.fixtures) {
  const rule = rulesById[fx.ruleId];
  const res = evalRuleOnSource(rule, fx.source, fx.filePath);
  const actualCount = res.matches.length;
  fixtureProbeResults.push({
    ruleId: fx.ruleId,
    caseId: fx.caseId,
    filePath: fx.filePath,
    source: fx.source,
    expectedSourceFindings: fx.expectedSourceFindings,
    actualSourceFindings: actualCount,
    parity: actualCount === fx.expectedSourceFindings,
    matches: res.matches,
    parseError: res.error,
    astBodyExcerpt: res.ast?.body ?? null,
  });
}

// 2. Extended edge-case probes for all 10 rules
const edgeCases = [
  // ARTIFACT-002
  { ruleId: 'ARTIFACT-002', caseId: 'in-function', filePath: 'a.ts', source: 'function f() { debugger; }' },
  { ruleId: 'ARTIFACT-002', caseId: 'without-semicolon', filePath: 'a.js', source: 'debugger\nconst a = 1' },

  // LOGIC-001
  { ruleId: 'LOGIC-001', caseId: 'double-parens', filePath: 'a.ts', source: 'const x = a ? ((b ? 1 : 2)) : 3;' },
  { ruleId: 'LOGIC-001', caseId: 'nested-in-test', filePath: 'a.ts', source: 'const x = (a ? b : c) ? 1 : 2;' },
  { ruleId: 'LOGIC-001', caseId: 'triple-chained', filePath: 'a.ts', source: 'const x = a ? 1 : b ? 2 : c ? 3 : 4;' },

  // LOGIC-002
  { ruleId: 'LOGIC-002', caseId: 'no-binding', filePath: 'a.ts', source: 'try { a(); } catch {}' },
  { ruleId: 'LOGIC-002', caseId: 'comment-only', filePath: 'a.ts', source: 'try { a(); } catch (e) { // ignore\n}' },
  { ruleId: 'LOGIC-002', caseId: 'empty-stmt-semicolon', filePath: 'a.ts', source: 'try { a(); } catch (e) { ; }' },

  // LOGIC-006
  { ruleId: 'LOGIC-006', caseId: 'parens-around-bools', filePath: 'a.ts', source: 'const x = a ? (true) : (false);' },
  { ruleId: 'LOGIC-006', caseId: 'both-true', filePath: 'a.ts', source: 'const x = a ? true : true;' },
  { ruleId: 'LOGIC-006', caseId: 'nested-boolean-ternary', filePath: 'a.ts', source: 'const x = a ? true : b ? false : true;' },

  // LOGIC-007
  { ruleId: 'LOGIC-007', caseId: 'paren-case', filePath: 'a.js', source: 'switch(x){case (1): break; case 1: break;}' },
  { ruleId: 'LOGIC-007', caseId: 'negative-num-case', filePath: 'a.js', source: 'switch(x){case -1: break; case -1: break;}' },
  { ruleId: 'LOGIC-007', caseId: 'bool-null-case', filePath: 'a.js', source: 'switch(x){case true: break; case true: break; case null: break; case null: break;}' },
  { ruleId: 'LOGIC-007', caseId: 'numeric-1-vs-1.0', filePath: 'a.js', source: 'switch(x){case 1: break; case 1.0: break;}' },
  { ruleId: 'LOGIC-007', caseId: 'numeric-1-vs-hex-0x1', filePath: 'a.js', source: 'switch(x){case 1: break; case 0x1: break;}' },
  { ruleId: 'LOGIC-007', caseId: 'numeric-100-vs-1e2', filePath: 'a.js', source: 'switch(x){case 100: break; case 1e2: break;}' },
  { ruleId: 'LOGIC-007', caseId: 'string-escape-equiv', filePath: 'a.js', source: 'switch(x){case "\\u0061": break; case "a": break;}' },
  { ruleId: 'LOGIC-007', caseId: 'bigint-case', filePath: 'a.js', source: 'switch(x){case 1n: break; case 1n: break;}' },
  { ruleId: 'LOGIC-007', caseId: 'template-no-sub-case', filePath: 'a.js', source: 'switch(x){case `a`: break; case "a": break;}' },
  { ruleId: 'LOGIC-007', caseId: 'ident-case', filePath: 'a.js', source: 'switch(x){case FOO: break; case FOO: break;}' },

  // LOGIC-008
  { ruleId: 'LOGIC-008', caseId: 'numeric-keys-dup', filePath: 'a.js', source: 'const x = {1: "a", 1: "b"};' },
  { ruleId: 'LOGIC-008', caseId: 'numeric-and-string-key', filePath: 'a.js', source: 'const x = {1: "a", "1": "b"};' },
  { ruleId: 'LOGIC-008', caseId: 'unicode-escape-ident-key', filePath: 'a.js', source: 'const x = {a: 1, \\u0061: 2};' },
  { ruleId: 'LOGIC-008', caseId: 'shorthand-dup', filePath: 'a.js', source: 'const x = {a, a};' },
  { ruleId: 'LOGIC-008', caseId: 'shorthand-and-kv', filePath: 'a.js', source: 'const x = {a, a: 2};' },
  { ruleId: 'LOGIC-008', caseId: 'method-dup', filePath: 'a.js', source: 'const x = {a(){}, a(){}};' },
  { ruleId: 'LOGIC-008', caseId: 'method-and-kv', filePath: 'a.js', source: 'const x = {a(){}, a: 1};' },
  { ruleId: 'LOGIC-008', caseId: 'getter-dup', filePath: 'a.js', source: 'const x = {get a(){return 1}, get a(){return 2}};' },
  { ruleId: 'LOGIC-008', caseId: 'getter-and-kv', filePath: 'a.js', source: 'const x = {get a(){return 1}, a: 2};' },
  { ruleId: 'LOGIC-008', caseId: 'computed-string', filePath: 'a.js', source: 'const x = {["a"]: 1, "a": 2};' },
  { ruleId: 'LOGIC-008', caseId: 'computed-ident', filePath: 'a.js', source: 'const x = {[k]: 1, [k]: 2};' },
  { ruleId: 'LOGIC-008', caseId: 'spread-between', filePath: 'a.js', source: 'const x = {a: 1, ...other, a: 2};' },
  { ruleId: 'LOGIC-008', caseId: 'proto-dup', filePath: 'a.js', source: 'const x = {__proto__: {}, __proto__: {}};' },
  { ruleId: 'LOGIC-008', caseId: 'proto-string-dup', filePath: 'a.js', source: 'const x = {["__proto__"]: 1, "__proto__": 2};' },
  { ruleId: 'LOGIC-008', caseId: 'destructuring-object-pattern', filePath: 'a.js', source: 'const {a, a: b} = obj;' },

  // LOGIC-009
  { ruleId: 'LOGIC-009', caseId: 'leading-hole', filePath: 'a.js', source: 'const x = [, 1];' },
  { ruleId: 'LOGIC-009', caseId: 'trailing-double-comma', filePath: 'a.js', source: 'const x = [1,,];' },
  { ruleId: 'LOGIC-009', caseId: 'only-comma', filePath: 'a.js', source: 'const x = [,];' },
  { ruleId: 'LOGIC-009', caseId: 'spread-and-hole', filePath: 'a.js', source: 'const x = [...a, , b];' },
  { ruleId: 'LOGIC-009', caseId: 'array-pattern-destructuring', filePath: 'a.js', source: 'const [a, , b] = arr;' },

  // REACT-005
  { ruleId: 'REACT-005', caseId: 'tsx-dup', filePath: 'a.tsx', source: 'const el = <Button disabled disabled={false} />;' },
  { ruleId: 'REACT-005', caseId: 'hyphenated-attr', filePath: 'a.jsx', source: 'const el = <div data-id="1" data-id="2" />;' },
  { ruleId: 'REACT-005', caseId: 'namespaced-attr', filePath: 'a.jsx', source: 'const el = <svg xmlns:xlink="a" xmlns:xlink="b" />;' },
  { ruleId: 'REACT-005', caseId: 'spread-attr-only', filePath: 'a.jsx', source: 'const el = <Button {...a} {...b} />;' },
  { ruleId: 'REACT-005', caseId: 'case-diff', filePath: 'a.jsx', source: 'const el = <div title="a" Title="b" />;' },
  { ruleId: 'REACT-005', caseId: 'fragment-nested', filePath: 'a.tsx', source: 'const el = <><A x="1" x="2" /></>;' },
  { ruleId: 'REACT-005', caseId: 'member-tag', filePath: 'a.tsx', source: 'const el = <Foo.Bar x="1" x="2" />;' },

  // TS-001
  { ruleId: 'TS-001', caseId: 'fn-param-return', filePath: 'a.ts', source: 'function f(a: any): any { return a; }' },
  { ruleId: 'TS-001', caseId: 'generic-array-cast', filePath: 'a.ts', source: 'type T = Array<any>; const x = (y as any);' },
  { ruleId: 'TS-001', caseId: 'angle-bracket-cast-ts', filePath: 'a.ts', source: 'const x = <any>y;' },
  { ruleId: 'TS-001', caseId: 'interface-field', filePath: 'a.ts', source: 'interface I { k: any; }' },
  { ruleId: 'TS-001', caseId: 'type-alias-union', filePath: 'a.ts', source: 'type U = string | any;' },
  { ruleId: 'TS-001', caseId: 'ambient-d-ts', filePath: 'a.d.ts', source: 'declare module "m" { export const v: any; }' },
  { ruleId: 'TS-001', caseId: 'other-keywords', filePath: 'a.ts', source: 'type K = unknown | never | void | object | string | number | boolean | undefined | null;' },

  // TS-002
  { ruleId: 'TS-002', caseId: 'paren-non-null', filePath: 'a.ts', source: 'const x = (value)!;' },
  { ruleId: 'TS-002', caseId: 'member-non-null', filePath: 'a.ts', source: 'const x = a!.b!.c;' },
  { ruleId: 'TS-002', caseId: 'optional-then-non-null', filePath: 'a.ts', source: 'const x = a?.b!;' },
  { ruleId: 'TS-002', caseId: 'call-non-null', filePath: 'a.ts', source: 'const x = fn()!;' },
  { ruleId: 'TS-002', caseId: 'jsx-non-null', filePath: 'a.tsx', source: 'const el = <div>{user!.name}</div>;' },
  { ruleId: 'TS-002', caseId: 'tsx-cast-non-null', filePath: 'a.tsx', source: 'const x = (y as Foo)!;' },
  { ruleId: 'TS-002', caseId: 'definite-assignment-class-var', filePath: 'a.ts', source: 'class A { prop!: string; } let y!: number;' },
  { ruleId: 'TS-002', caseId: 'inequality-negatives', filePath: 'a.ts', source: 'const b = a != null && a !== undefined;' },
];

const edgeCaseResults = edgeCases.map((ec) => {
  const rule = rulesById[ec.ruleId];
  const res = evalRuleOnSource(rule, ec.source, ec.filePath);
  return {
    ...ec,
    actualSourceFindings: res.matches.length,
    matches: res.matches,
    parseError: res.error,
    astBodyExcerpt: res.ast?.body ?? null,
  };
});

// 3. Specific Step 5 Compatibility Investigations
// 3a. Visitor traversal into untyped wrapper objects
function probeVisitorReachability() {
  const samples = [
    {
      name: 'ArrayExpression elements wrapper',
      filePath: 'a.js',
      source: 'const arr = [1, , a ? (b ? 1 : 2) : 3, ...rest];',
      targetType: 'ConditionalExpression',
    },
    {
      name: 'CallExpression arguments wrapper',
      filePath: 'a.js',
      source: 'foo(a ? (b ? 1 : 2) : 3);',
      targetType: 'ConditionalExpression',
    },
    {
      name: 'JSXAttribute expression container wrapper',
      filePath: 'a.tsx',
      source: 'const x = <Comp prop={val!} />;',
      targetType: 'TsNonNullExpression',
    },
    {
      name: 'TsTypeAnnotation wrapper inside VariableDeclarator / Param',
      filePath: 'a.ts',
      source: 'function f(x: any): any { let y: any = x; return y; }',
      targetType: 'TsKeywordType',
    },
    {
      name: 'SwitchCase inside SwitchStatement',
      filePath: 'a.js',
      source: 'switch (x) { case 1: debugger; break; }',
      targetType: 'DebuggerStatement',
    },
    {
      name: 'GetterProperty / SetterProperty inside ObjectExpression',
      filePath: 'a.ts',
      source: 'const o = { get x(): any { debugger; return 1; } };',
      targetType: 'DebuggerStatement',
    },
  ];

  return samples.map((s) => {
    const { ast, error } = parseSource(s.source, s.filePath);
    const found = [];
    if (ast) {
      visitAst(ast, (node, parent) => {
        if (node.type === s.targetType) {
          found.push({ type: node.type, parentType: parent?.type ?? null });
        }
      });
    }
    return {
      ...s,
      parseError: error ?? null,
      foundCount: found.length,
      found,
    };
  });
}

// 3b. Wrapper objects that ALSO have a `type` property (collision risk in visitAst)
function probeWrapperTypeCollisions() {
  const samples = [
    { name: 'TsTypeAnnotation', filePath: 'a.ts', source: 'let x: any;' },
    { name: 'JSXOpeningElement attributes & spread', filePath: 'a.tsx', source: 'const x = <Button {...props} a="1" ns:b={2} />;' },
    { name: 'ArrayExpression', filePath: 'a.js', source: 'const a = [1, , ...b];' },
    { name: 'ObjectExpression all property kinds', filePath: 'a.js', source: 'const o = { a: 1, b, c() {}, get d() { return 1; }, set d(v) {}, [k]: 2, ...s };' },
    { name: 'ImportDeclaration specifiers', filePath: 'a.ts', source: 'import def, { a as b, type c } from "mod";' },
  ];
  const results = [];
  for (const s of samples) {
    const { ast, error } = parseSource(s.source, s.filePath);
    const visitedTypes = [];
    if (ast) {
      visitAst(ast, (node, parent) => {
        visitedTypes.push({ type: node.type, parentType: parent?.type ?? null });
      });
    }
    results.push({ ...s, parseError: error ?? null, visitedTypes, astBody: ast?.body ?? null });
  }
  return results;
}

// 3c. Comments investigation: parser.ts uses comments: false; test comments: true directly on @swc/core
function probeComments() {
  const src = 'try { run(); } catch (e) { /* intentionally ignored */ }\n// line comment\ndebugger;';
  const parsedFalse = swcCore.parseSync(src, { syntax: 'typescript', comments: false, target: 'es2022' });
  const parsedTrue = swcCore.parseSync(src, { syntax: 'typescript', comments: true, target: 'es2022' });
  return {
    withCommentsFalseKeys: Object.keys(parsedFalse),
    withCommentsTrueKeys: Object.keys(parsedTrue),
    commentsFalseValue: parsedFalse.comments ?? null,
    commentsTrueValue: parsedTrue.comments ?? null,
    parsedTrueCatchClause: parsedTrue.body[0]?.handler ?? null,
  };
}

// 3d. Unicode & CRLF & Multi-parse span offset investigation
function probeUnicodeAndSpans() {
  const src1 = '// 🚀🔥 café\ndebugger;\r\nconst x = "🎉" ? (true ? 1 : 2) : 3;';
  const r1 = parseSource(src1, path.resolve(__dirname, 'u1.ts'));
  const lm1 = buildLineMap(src1);
  const nodes1 = [];
  if (r1.ast) {
    visitAst(r1.ast, (node) => {
      if (node.type === 'DebuggerStatement' || node.type === 'ConditionalExpression') {
        const range = swcSpanToCharRange(lm1, node.span);
        nodes1.push({
          type: node.type,
          span: node.span,
          locStart: offsetToLineColumn(lm1, node.span.start),
          locEnd: offsetToLineColumn(lm1, node.span.end),
          charRange: range,
          sliced: src1.slice(range.start, range.end),
        });
      }
    });
  }

  // Second parse in same process: check if span.start accumulates!
  const src2 = 'debugger;\nconst y = value!;';
  const r2 = parseSource(src2, path.resolve(__dirname, 'u2.ts'));
  const lm2 = buildLineMap(src2);
  const nodes2 = [];
  if (r2.ast) {
    visitAst(r2.ast, (node) => {
      if (node.type === 'DebuggerStatement' || node.type === 'TsNonNullExpression') {
        const range = swcSpanToCharRange(lm2, node.span);
        nodes2.push({
          type: node.type,
          span: node.span,
          locStart: offsetToLineColumn(lm2, node.span.start),
          locEnd: offsetToLineColumn(lm2, node.span.end),
          charRange: range,
          sliced: src2.slice(range.start, range.end),
        });
      }
    });
  }

  // BOM + emoji on same line before debugger
  const src3 = '\uFEFFconst a = "👨‍👩‍👧‍👦"; debugger;';
  const r3 = parseSource(src3, path.resolve(__dirname, 'u3.ts'));
  const lm3 = buildLineMap(src3);
  const nodes3 = [];
  if (r3.ast) {
    visitAst(r3.ast, (node) => {
      if (node.type === 'DebuggerStatement') {
        const range = swcSpanToCharRange(lm3, node.span);
        nodes3.push({
          type: node.type,
          span: node.span,
          locStart: offsetToLineColumn(lm3, node.span.start),
          locEnd: offsetToLineColumn(lm3, node.span.end),
          charRange: range,
          sliced: src3.slice(range.start, range.end),
        });
      }
    });
  }

  return {
    parse1Error: r1.error ?? null,
    parse1AstSpan: r1.ast?.span ?? null,
    parse1BufferLen: lm1.buffer.length,
    parse1Nodes: nodes1,
    parse2Error: r2.error ?? null,
    parse2AstSpan: r2.ast?.span ?? null,
    parse2BufferLen: lm2.buffer.length,
    parse2Nodes: nodes2,
    parse3Error: r3.error ?? null,
    parse3AstSpan: r3.ast?.span ?? null,
    parse3BufferLen: lm3.buffer.length,
    parse3Nodes: nodes3,
  };
}

const report = {
  environment: {
    nodeVersion: process.version,
    swcCoreVersion: swcPkg.version,
    swcCorePath: swcPkgPath,
  },
  fixtureSummary: {
    total: fixtureProbeResults.length,
    parityMatches: fixtureProbeResults.filter((f) => f.parity).length,
    parityMismatches: fixtureProbeResults.filter((f) => !f.parity).map((f) => ({
      ruleId: f.ruleId,
      caseId: f.caseId,
      expected: f.expectedSourceFindings,
      actual: f.actualSourceFindings,
      source: f.source,
    })),
  },
  fixtureProbeResults,
  edgeCaseResults,
  visitorReachability: probeVisitorReachability(),
  wrapperInspection: probeWrapperTypeCollisions(),
  commentsProbe: probeComments(),
  unicodeAndSpanProbe: probeUnicodeAndSpans(),
};

const outPath = path.join(__dirname, 'probe-results.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

console.log('=== ENGINE-001 PROBE SUMMARY ===');
console.log('Node:', report.environment.nodeVersion);
console.log('@swc/core:', report.environment.swcCoreVersion);
console.log('Fixtures tested:', report.fixtureSummary.total);
console.log('Fixture parity matches:', report.fixtureSummary.parityMatches);
console.log('Fixture parity mismatches:', JSON.stringify(report.fixtureSummary.parityMismatches, null, 2));
console.log('\n--- Edge Case Results ---');
for (const ec of edgeCaseResults) {
  console.log(`${ec.ruleId} [${ec.caseId}]: findings=${ec.actualSourceFindings} | src=${JSON.stringify(ec.source)}`);
}
console.log('\n--- Unicode & Multi-Parse Span Probe ---');
console.log('parse1 ast.span:', report.unicodeAndSpanProbe.parse1AstSpan, 'bufLen:', report.unicodeAndSpanProbe.parse1BufferLen);
console.log('parse1 nodes:', JSON.stringify(report.unicodeAndSpanProbe.parse1Nodes));
console.log('parse2 ast.span:', report.unicodeAndSpanProbe.parse2AstSpan, 'bufLen:', report.unicodeAndSpanProbe.parse2BufferLen);
console.log('parse2 nodes:', JSON.stringify(report.unicodeAndSpanProbe.parse2Nodes));
console.log('parse3 ast.span:', report.unicodeAndSpanProbe.parse3AstSpan, 'bufLen:', report.unicodeAndSpanProbe.parse3BufferLen);
console.log('parse3 nodes:', JSON.stringify(report.unicodeAndSpanProbe.parse3Nodes));
console.log('\n--- Comments Probe ---');
console.log(JSON.stringify(report.commentsProbe, null, 2));
