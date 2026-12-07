import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSource } from '../src/ast/parser.js';
import { buildLineMap, swcSpanToCharRange, visitAstWithContext } from '../src/ast/visitor.js';
import { analyzeSource } from '../src/index.js';
import {
  compileRulePack,
  createExperimentalMatcher,
  evaluateCompiledRuleOnNode,
  evaluateCompiledRulePack,
  isRuleEligibleForFile,
  loadRulePack,
  parseRulePackJson,
  validateRulePack,
  type CompiledRule,
} from '../src/knowledge/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const v02Dir = path.resolve(__dirname, '../research/antislop-rule-kit-v0.2');

interface KitFixture {
  ruleId: string;
  caseId: string;
  language: string;
  filePath: string;
  source: string;
  syntheticNode: Record<string, unknown>;
  expectedAnchorMatch: boolean;
  expectedSourceFindings: number;
  note: string;
}

interface ReplayCase {
  ruleId: string;
  caseId: string;
  filePath: string;
  source: string;
  parseError: string | null;
  astBodyExcerpt: unknown[];
  expectedSourceFindings: number;
  origin: string;
}

describe('ENGINE-003 Task G: v0.2 Knowledge Base Verification Against Actual SWC', () => {
  const loaded = loadRulePack(path.join(v02Dir, 'poc-10.json'));
  if (!loaded.ok) {
    throw new Error(`Failed to load v0.2 poc-10.json: ${loaded.diagnostics[0]?.message}`);
  }
  const compiledPack = compileRulePack(loaded.pack);
  const compiledById = new Map<string, CompiledRule>(
    compiledPack.rules.map((r) => [r.definition.id, r])
  );

  // Build isolated single-rule compiled packs to assert per-rule source findings cleanly
  const singleRulePacks = new Map(
    loaded.pack.rules.map((rule) => [
      rule.id,
      compileRulePack({ ...loaded.pack, rules: [rule] }),
    ])
  );

  it('matches all 31 synthetic anchor fixtures in v0.2 fixtures.json', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(v02Dir, 'fixtures.json'), 'utf-8')
    ) as { fixtures: KitFixture[] };
    expect(raw.fixtures).toHaveLength(31);

    for (const fx of raw.fixtures) {
      const compiledRule = compiledById.get(fx.ruleId);
      expect(compiledRule).toBeDefined();
      const eligible = isRuleEligibleForFile(compiledRule!.definition, fx.filePath);
      const actual = eligible && evaluateCompiledRuleOnNode(compiledRule!, fx.syntheticNode);
      expect(actual, `${fx.ruleId}:${fx.caseId}`).toBe(fx.expectedAnchorMatch);
    }
  });

  it('matches all 31 fresh SWC source cases in v0.2 fixtures.json with valid spans', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(v02Dir, 'fixtures.json'), 'utf-8')
    ) as { fixtures: KitFixture[] };

    for (const fx of raw.fixtures) {
      const parsed = parseSource(fx.source, fx.filePath);
      expect(parsed.error, `${fx.ruleId}:${fx.caseId} parseError`).toBeUndefined();
      expect(parsed.ast).not.toBeNull();

      const singlePack = singleRulePacks.get(fx.ruleId)!;
      const lineMap = buildLineMap(fx.source);
      const res = evaluateCompiledRulePack(
        singlePack,
        parsed.ast!,
        fx.source,
        fx.filePath,
        lineMap
      );

      expect(res.complete, `${fx.ruleId}:${fx.caseId} complete`).toBe(true);
      expect(res.diagnostics, `${fx.ruleId}:${fx.caseId} diagnostics`).toEqual([]);
      expect(res.findings.length, `${fx.ruleId}:${fx.caseId} count`).toBe(
        fx.expectedSourceFindings
      );

      for (const finding of res.findings) {
        expect(finding.ruleId).toBe(fx.ruleId);
        expect(finding.fix).toBeUndefined();
        expect(finding.location.line).toBeGreaterThanOrEqual(1);
        expect(finding.location.column).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('replays all 94 saved AST cases AND parses all 94 fresh SWC source cases in swc-replay-fixtures.json', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(v02Dir, 'swc-replay-fixtures.json'), 'utf-8')
    ) as { cases: ReplayCase[] };
    expect(raw.cases).toHaveLength(94);

    for (const c of raw.cases) {
      expect(c.parseError, `${c.ruleId}:${c.caseId} stored parseError`).toBeNull();
      const compiledRule = compiledById.get(c.ruleId)!;
      expect(compiledRule).toBeDefined();

      // 1. Saved AST replay
      let savedMatches = 0;
      if (isRuleEligibleForFile(compiledRule.definition, c.filePath)) {
        visitAstWithContext({ type: 'Module', body: c.astBodyExcerpt } as any, (node) => {
          if (evaluateCompiledRuleOnNode(compiledRule, node)) {
            savedMatches++;
          }
        });
      }
      expect(savedMatches, `savedReplay ${c.ruleId}:${c.caseId}`).toBe(
        c.expectedSourceFindings
      );

      // 2. Fresh SWC parse + full matcher execution
      const parsed = parseSource(c.source, c.filePath);
      expect(parsed.error, `freshParse ${c.ruleId}:${c.caseId}`).toBeUndefined();
      expect(parsed.ast).not.toBeNull();

      const singlePack = singleRulePacks.get(c.ruleId)!;
      const res = evaluateCompiledRulePack(singlePack, parsed.ast!, c.source, c.filePath);
      expect(res.complete, `freshComplete ${c.ruleId}:${c.caseId}`).toBe(true);
      expect(res.diagnostics).toEqual([]);
      expect(res.findings.length, `freshFindings ${c.ruleId}:${c.caseId}`).toBe(
        c.expectedSourceFindings
      );
    }
  });

  it('verifies all specifically called-out SWC edge cases, BOM/Unicode ranges, and suppressions', () => {
    const runSingle = (ruleId: string, source: string, filePath: string) => {
      const parsed = parseSource(source, filePath);
      expect(parsed.ast).not.toBeNull();
      return evaluateCompiledRulePack(
        singleRulePacks.get(ruleId)!,
        parsed.ast!,
        source,
        filePath
      );
    };

    // Parenthesized, boolean, and number-vs-string switch labels
    expect(runSingle('LOGIC-007', 'switch(x){case (1): break; case 1: break;}', 'a.js').findings).toHaveLength(1);
    expect(runSingle('LOGIC-007', 'switch(x){case true: break; case true: break;}', 'a.js').findings).toHaveLength(1);
    expect(runSingle('LOGIC-007', 'switch(x){case 1: break; case "1": break;}', 'a.js').findings).toHaveLength(0);

    // Numeric & string-equivalent object keys, shorthand properties, getter/setter exclusion
    expect(runSingle('LOGIC-008', 'const o = {1: "a", "1": "b"};', 'a.js').findings).toHaveLength(1);
    expect(runSingle('LOGIC-008', 'const o = {a, a};', 'a.js').findings).toHaveLength(1);
    expect(runSingle('LOGIC-008', 'const o = {a, a: 2};', 'a.js').findings).toHaveLength(1);
    expect(runSingle('LOGIC-008', 'const o = {get a(){return 1}, set a(v){}};', 'a.js').findings).toHaveLength(0);

    // JSX spread vs duplicate explicit attributes
    expect(runSingle('REACT-005', 'const el = <Button {...props} title="x" />;', 'a.jsx').findings).toHaveLength(0);
    expect(runSingle('REACT-005', 'const el = <Button disabled disabled={false} />;', 'a.tsx').findings).toHaveLength(1);

    // Sparse arrays vs array destructuring
    expect(runSingle('LOGIC-009', 'const x = [1,,3];', 'a.js').findings).toHaveLength(1);
    expect(runSingle('LOGIC-009', 'const [a,,b] = arr;', 'a.js').findings).toHaveLength(0);

    // TypeScript declaration-file exclusion for TS-001 vs normal .ts and TS-002
    expect(runSingle('TS-001', 'export declare const x: any;', 'types.d.ts').findings).toHaveLength(0);
    expect(runSingle('TS-001', 'export declare const x: any;', 'mod.d.mts').findings).toHaveLength(0);
    expect(runSingle('TS-001', 'export declare const x: any;', 'mod.D.CTS').findings).toHaveLength(0);
    expect(runSingle('TS-001', 'export const x: any = 1;', 'app.ts').findings).toHaveLength(1);

    // Non-null assertions vs definite assignment
    expect(runSingle('TS-002', 'const x = val!;', 'a.ts').findings).toHaveLength(1);
    expect(runSingle('TS-002', 'class A { prop!: string; } let y!: number;', 'a.ts').findings).toHaveLength(0);

    // Known empty-catch comment limitation (shadow-only)
    expect(runSingle('LOGIC-002', 'try { run(); } catch { /* intentionally ignored */ }', 'a.js').findings).toHaveLength(1);

    // BOM + Unicode source ranges & exact UTF-16 coordinates
    const bomSource = '\uFEFF// 🚀🔥 café\r\nconst a = "👨‍👩‍👧‍👦"; debugger;';
    const bomParsed = parseSource(bomSource, 'bom.ts');
    const bomLineMap = buildLineMap(bomSource);
    const bomRes = evaluateCompiledRulePack(
      singleRulePacks.get('ARTIFACT-002')!,
      bomParsed.ast!,
      bomSource,
      'bom.ts',
      bomLineMap
    );
    expect(bomRes.complete).toBe(true);
    expect(bomRes.findings).toHaveLength(1);
    expect(bomRes.findings[0].location).toEqual({
      file: 'bom.ts',
      line: 2,
      column: 26,
      endLine: 2,
      endColumn: 35,
    });
    const dbgSpan = (bomParsed.ast!.body[1] as any).span;
    const dbgRange = swcSpanToCharRange(bomLineMap, dbgSpan);
    expect(bomSource.slice(dbgRange.start, dbgRange.end)).toBe('debugger;');

    // Inline suppression separates raw vs suppressed findings without altering production analyzeSource
    const suppressedSrc = '// antislop-ignore TS-002\nconst x = val!;\nconst y: any = 1;';
    const supParsed = parseSource(suppressedSrc, 'sup.ts');
    const fullRes = evaluateCompiledRulePack(compiledPack, supParsed.ast!, suppressedSrc, 'sup.ts');
    expect(fullRes.findings.map((f) => f.ruleId)).toEqual(['TS-001']);
    expect(fullRes.suppressedFindings.map((f) => f.ruleId)).toEqual(['TS-002']);

    // Existing production analyzeSource must NOT emit experimental rules like TS-001 / TS-002
    const prodRes = analyzeSource(suppressedSrc, 'sup.ts');
    expect(prodRes.issues.some((i) => i.ruleId === 'TS-001' || i.ruleId === 'TS-002')).toBe(false);
  });
});

describe('ENGINE-003 Task I: Knowledge Base Extensibility (JSON-Only New Rules)', () => {
  it('loads, validates, compiles, and executes 5 new declarative rules using only existing 8 operators', () => {
    const baseRuleMeta = {
      status: 'experimental',
      defaultEnabled: false,
      migration: 'new-proposed',
      requires: ['ast'],
      limitations: ['Test-only extensibility fixture.'],
      references: ['TEST:extensibility'],
      autofix: false,
    };

    const customPackJson = JSON.stringify({
      schemaVersion: '0.2.0',
      packId: 'extensibility-test-pack',
      packVersion: '0.2.0',
      astDialect: 'swc-core-1.x-raw',
      activation: 'shadow-only',
      rules: [
        {
          ...baseRuleMeta,
          id: 'LOGIC-091',
          name: 'empty-if-block',
          category: 'logic',
          severity: 'warning',
          languages: ['js', 'jsx', 'ts', 'tsx'],
          entryKind: 'IfStatement',
          match: {
            op: 'at',
            path: ['consequent'],
            match: {
              op: 'all',
              of: [
                { op: 'kind', is: 'BlockStatement' },
                { op: 'count', path: ['stmts'], compare: 'eq', value: 0 },
              ],
            },
          },
          message: 'Empty if consequent block.',
          explanation: 'Empty if block has no executable statements.',
          remediationSuggestion: 'Remove empty branch or implement logic.',
        },
        {
          ...baseRuleMeta,
          id: 'LOGIC-092',
          name: 'unbounded-for-loop',
          category: 'logic',
          severity: 'info',
          languages: ['js', 'jsx', 'ts', 'tsx'],
          entryKind: 'ForStatement',
          match: {
            op: 'at',
            path: ['test'],
            match: { op: 'eq', value: null },
          },
          message: 'For loop has no termination condition.',
          explanation: 'Missing loop test may cause infinite loop.',
          remediationSuggestion: 'Add an explicit loop exit condition.',
        },
        {
          ...baseRuleMeta,
          id: 'REACT-091',
          name: 'jsx-spread-prop',
          category: 'component',
          severity: 'info',
          languages: ['jsx', 'tsx'],
          entryKind: 'JSXOpeningElement',
          match: {
            op: 'count',
            path: ['attributes'],
            where: { op: 'kind', is: 'SpreadElement' },
            compare: 'gte',
            value: 1,
          },
          message: 'JSX element uses prop spreading.',
          explanation: 'Prop spreading can pass unintended attributes.',
          remediationSuggestion: 'Pass explicit props instead of spreading.',
        },
        {
          ...baseRuleMeta,
          id: 'SECURITY-091',
          name: 'new-function-constructor',
          category: 'security',
          severity: 'error',
          languages: ['js', 'jsx', 'ts', 'tsx'],
          entryKind: 'NewExpression',
          match: {
            op: 'at',
            path: ['callee'],
            unwrapParens: true,
            match: {
              op: 'all',
              of: [
                { op: 'kind', is: 'Identifier' },
                { op: 'at', path: ['value'], match: { op: 'eq', value: 'Function' } },
              ],
            },
          },
          message: 'Dynamic code execution via new Function().',
          explanation: 'new Function compiles strings at runtime like eval.',
          remediationSuggestion: 'Replace dynamic Function construction with static logic.',
        },
        {
          ...baseRuleMeta,
          id: 'TS-091',
          name: 'duplicate-enum-numeric-value',
          category: 'logic',
          severity: 'warning',
          languages: ['ts', 'tsx'],
          entryKind: 'TsEnumDeclaration',
          match: {
            op: 'duplicates',
            path: ['members'],
            projections: [
              {
                where: {
                  op: 'at',
                  path: ['init'],
                  match: { op: 'kind', is: 'NumericLiteral' },
                },
                parts: [{ path: ['init', 'value'], normalize: 'typed' }],
              },
            ],
          },
          message: 'Duplicate numeric value in TypeScript enum.',
          explanation: 'Enum members with identical numeric values alias each other.',
          remediationSuggestion: 'Assign distinct values to enum members.',
        },
      ],
    });

    const parsedJson = parseRulePackJson(customPackJson);
    expect(parsedJson.ok).toBe(true);
    if (!parsedJson.ok) return;

    const validated = validateRulePack(parsedJson.value);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const matcher = createExperimentalMatcher(validated.pack);

    // Positive TS/TSX source hitting all 5 new rules
    const posSource = [
      'if (ready) {}',
      'for (let i = 0;; i++) { break; }',
      'const el = <Card {...props} />;',
      'const fn = new (Function)("return 1");',
      'enum Status { Ready = 1, Done = 1 }',
    ].join('\n');

    const posParsed = parseSource(posSource, 'ext.tsx');
    expect(posParsed.ast).not.toBeNull();
    const posRes = matcher.evaluate(posParsed.ast!, posSource, 'ext.tsx');
    expect(posRes.complete).toBe(true);
    expect(posRes.findings.map((f) => f.ruleId)).toEqual([
      'LOGIC-091',
      'LOGIC-092',
      'REACT-091',
      'SECURITY-091',
      'TS-091',
    ]);

    // Negative TS/TSX source triggering 0 findings
    const negSource = [
      'if (ready) { run(); }',
      'for (let i = 0; i < 10; i++) { run(); }',
      'const el = <Card title="ok" />;',
      'const fn = new CustomFactory("safe");',
      'enum Status { Ready = 1, Done = 2 }',
    ].join('\n');

    const negParsed = parseSource(negSource, 'clean.tsx');
    expect(negParsed.ast).not.toBeNull();
    const negRes = matcher.evaluate(negParsed.ast!, negSource, 'clean.tsx');
    expect(negRes.complete).toBe(true);
    expect(negRes.findings).toHaveLength(0);
  });
});
