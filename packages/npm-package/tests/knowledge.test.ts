import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_VALIDATION_LIMITS,
  MAX_DIAGNOSTICS_PER_PACK,
  SWC_NODE_KIND_INVENTORY,
  loadRulePack,
  parseRulePackJson,
  resolveValidationLimits,
  validateRulePack,
} from '../src/knowledge/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const v02PocPath = path.resolve(
  __dirname,
  '../research/antislop-rule-kit-v0.2/poc-10.json'
);

function makeValidRule(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'LOGIC-099',
    name: 'test-custom-rule',
    category: 'logic',
    severity: 'warning',
    languages: ['js', 'ts'],
    entryKind: 'AwaitExpression',
    requires: ['ast'],
    status: 'experimental',
    defaultEnabled: false,
    migration: 'new-proposed',
    match: {
      op: 'kind',
      is: 'AwaitExpression',
    },
    message: 'Test rule diagnostic message.',
    explanation: 'Test rule explanation.',
    remediationSuggestion: 'Test rule remediation.',
    limitations: ['Test-only fixture rule.'],
    references: ['TEST:fixture'],
    autofix: false,
    ...overrides,
  };
}

function makeValidPack(
  rules: unknown[] = [makeValidRule()],
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    schemaVersion: '0.2.0',
    packId: 'test-valid-pack',
    packVersion: '0.2.0',
    astDialect: 'swc-core-1.x-raw',
    activation: 'shadow-only',
    rules,
    ...overrides,
  };
}

describe('Knowledge Module: Valid Packs and Boundary Limits', () => {
  it('loads and validates the actual v0.2 POC pack with all 10 rules as immutable data', () => {
    const res = loadRulePack(v02PocPath);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.diagnostics).toEqual([]);
    expect(res.pack.schemaVersion).toBe('0.2.0');
    expect(res.pack.packVersion).toBe('0.2.0');
    expect(res.pack.astDialect).toBe('swc-core-1.x-raw');
    expect(res.pack.activation).toBe('shadow-only');
    expect(res.pack.rules).toHaveLength(10);
    expect(Object.isFrozen(res.pack)).toBe(true);
    expect(Object.isFrozen(res.pack.rules)).toBe(true);
    expect(Object.isFrozen(res.pack.rules[0])).toBe(true);

    const ids = res.pack.rules.map((r) => r.id);
    expect(ids).toEqual([
      'ARTIFACT-002',
      'LOGIC-001',
      'LOGIC-002',
      'LOGIC-006',
      'LOGIC-007',
      'REACT-005',
      'TS-001',
      'TS-002',
      'LOGIC-008',
      'LOGIC-009',
    ]);

    const ts001 = res.pack.rules.find((r) => r.id === 'TS-001');
    expect(ts001?.excludeDeclarationFiles).toBe(true);
  });

  it('validates all 8 predicate operators and ordered duplicate projections', () => {
    const complexRule = makeValidRule({
      id: 'SECURITY-099',
      entryKind: 'ForOfStatement',
      languages: ['js', 'jsx', 'ts', 'tsx'],
      match: {
        op: 'all',
        of: [
          { op: 'kind', is: 'ForOfStatement' },
          {
            op: 'at',
            path: ['await'],
            unwrapParens: false,
            match: { op: 'neq', value: null },
          },
          {
            op: 'any',
            of: [
              {
                op: 'count',
                path: ['body', 'stmts'],
                compare: 'gte',
                value: 1,
                where: { op: 'kind', is: 'ExpressionStatement' },
              },
              {
                op: 'duplicates',
                path: ['body', 'stmts'],
                where: { op: 'kind', is: 'VariableDeclaration' },
                projections: [
                  {
                    where: { op: 'at', path: ['kind'], match: { op: 'eq', value: 'const' } },
                    parts: [
                      { path: ['kind'], normalize: 'typed' },
                      { path: ['declare'], normalize: 'property-string', unwrapParens: true },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const res = validateRulePack(makeValidPack([complexRule]));
    expect(res.ok).toBe(true);
  });

  it('accepts boundary-sized valid inputs (200 rules, depth 16, 128 nodes, path 8, group 32, 8x4 projections)', () => {
    // 1. Predicate depth exactly 16 (15 `at` wrappers around `kind` = 16 nodes, depth 16)
    let deepPred: Record<string, unknown> = { op: 'kind', is: 'Identifier' };
    for (let i = 0; i < 15; i++) {
      deepPred = { op: 'at', path: ['expression'], match: deepPred };
    }

    // 2. Predicate complexity: 128 nodes (1 root `all` + 4 groups of 31/32? Wait: 1 `all` + 31 `kind` = 32, etc.)
    // 1 root `all` + 4 nested `any` groups: 1 + 4*(1 + 30) = 125 <= 128; add 3 more in a group -> 128 exact!
    const makeGroup = (count: number) => ({
      op: 'any',
      of: Array.from({ length: count }, () => ({ op: 'kind', is: 'Identifier' })),
    });
    const exact128Match = {
      op: 'all',
      of: [makeGroup(32), makeGroup(32), makeGroup(32), makeGroup(27)], // 1 + (1+32)*3 + (1+27) = 1 + 99 + 28 = 128!
    };

    // 3. Path depth 8, 8 projections x 4 parts, count value 100000
    const path8 = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const projBoundaryRule = makeValidRule({
      id: 'LOGIC-100',
      entryKind: 'ArrayExpression',
      match: {
        op: 'all',
        of: [
          {
            op: 'count',
            path: path8,
            compare: 'lte',
            value: 100_000,
          },
          {
            op: 'duplicates',
            path: ['elements'],
            projections: Array.from({ length: 8 }, () => ({
              parts: Array.from({ length: 4 }, () => ({
                path: path8,
                normalize: 'property-string',
              })),
            })),
          },
        ],
      },
    });

    const rules = [
      makeValidRule({ id: 'LOGIC-001', match: deepPred }),
      makeValidRule({ id: 'LOGIC-002', match: exact128Match }),
      projBoundaryRule,
      ...Array.from({ length: 197 }, (_, idx) =>
        makeValidRule({ id: `ARTIFACT-${String(idx).padStart(3, '0')}` })
      ),
    ];
    expect(rules).toHaveLength(200);

    const res = validateRulePack(makeValidPack(rules));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.pack.rules).toHaveLength(200);
    }
  });
});

describe('Knowledge Module: Safe JSON Loading and Malformed Input Rejection', () => {
  it('returns actionable diagnostics for missing or unreadable files', () => {
    const missing = loadRulePack(path.join(os.tmpdir(), 'definitely-missing-pack-xyz.json'));
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.diagnostics[0].code).toBe('KNOWLEDGE_FILE_NOT_FOUND');
    }

    const dirRes = loadRulePack(os.tmpdir());
    expect(dirRes.ok).toBe(false);
    if (!dirRes.ok) {
      expect(dirRes.diagnostics[0].code).toBe('KNOWLEDGE_FILE_UNREADABLE');
    }

    const emptyPath = loadRulePack('   ');
    expect(emptyPath.ok).toBe(false);
    if (!emptyPath.ok) {
      expect(emptyPath.diagnostics[0].code).toBe('KNOWLEDGE_FILE_UNREADABLE');
    }
  });

  it('rejects oversized packs before full parsing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-kb-size-'));
    try {
      const bigFile = path.join(tmpDir, 'oversized.json');
      fs.writeFileSync(bigFile, ' '.repeat(DEFAULT_VALIDATION_LIMITS.maxPackBytes + 1));
      const res = loadRulePack(bigFile);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0].code).toBe('KNOWLEDGE_PACK_TOO_LARGE');
      }

      const strRes = parseRulePackJson(' '.repeat(DEFAULT_VALIDATION_LIMITS.maxPackBytes + 1));
      expect(strRes.ok).toBe(false);
      if (!strRes.ok) {
        expect(strRes.diagnostics[0].code).toBe('KNOWLEDGE_PACK_TOO_LARGE');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid UTF-8 bytes and enforces consistent no-BOM policy', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-kb-utf8-'));
    try {
      const badUtf8 = path.join(tmpDir, 'bad-utf8.json');
      fs.writeFileSync(badUtf8, Buffer.from([0x7b, 0xff, 0x7d]));
      const utf8Res = loadRulePack(badUtf8);
      expect(utf8Res.ok).toBe(false);
      if (!utf8Res.ok) {
        expect(utf8Res.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_UTF8');
      }

      const validText = JSON.stringify(makeValidPack());
      const bomFile = path.join(tmpDir, 'bom.json');
      fs.writeFileSync(
        bomFile,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validText, 'utf8')])
      );

      const fileBomRes = loadRulePack(bomFile);
      const strBomRes = parseRulePackJson(`\uFEFF${validText}`);
      expect(fileBomRes.ok).toBe(false);
      expect(strBomRes.ok).toBe(false);
      if (!fileBomRes.ok && !strBomRes.ok) {
        expect(fileBomRes.diagnostics[0].code).toBe(strBomRes.diagnostics[0].code);
        expect(fileBomRes.diagnostics[0].message).toContain('BOM');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects duplicate JSON keys including Unicode escape equivalents', () => {
    const dupDirect = '{"a": 1, "a": 2}';
    const res1 = parseRulePackJson(dupDirect);
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.diagnostics[0].code).toBe('KNOWLEDGE_DUPLICATE_JSON_KEY');
      expect(res1.diagnostics[0].path).toBe('$.a');
    }

    const dupEscaped = '{"schemaVersion": "0.2.0", "\\u0073chemaVersion": "0.2.0"}';
    const res2 = parseRulePackJson(dupEscaped);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.diagnostics[0].code).toBe('KNOWLEDGE_DUPLICATE_JSON_KEY');
      expect(res2.diagnostics[0].path).toBe('$.schemaVersion');
    }

    const dupEmojiEscaped = '{"🚀": 1, "\\uD83D\\uDE80": 2}';
    const res3 = parseRulePackJson(dupEmojiEscaped);
    expect(res3.ok).toBe(false);
    if (!res3.ok) {
      expect(res3.diagnostics[0].code).toBe('KNOWLEDGE_DUPLICATE_JSON_KEY');
    }
  });

  it('rejects non-finite numeric overflow, malformed JSON, and excessive JSON nesting', () => {
    const overflow = parseRulePackJson('{"n": 1e309}');
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) {
      expect(overflow.diagnostics[0].code).toBe('KNOWLEDGE_NONFINITE_NUMBER');
    }

    const negOverflow = parseRulePackJson('{"n": -1e500}');
    expect(negOverflow.ok).toBe(false);
    if (!negOverflow.ok) {
      expect(negOverflow.diagnostics[0].code).toBe('KNOWLEDGE_NONFINITE_NUMBER');
    }

    for (const bad of ['', '   ', '{"a": 1,}', "{'a': 1}", '{"a": NaN}', '{"a": 1} extra', '{unquoted: 1}']) {
      const r = parseRulePackJson(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_JSON');
      }
    }

    const tooDeep = '['.repeat(80) + '1' + ']'.repeat(80);
    const deepRes = parseRulePackJson(tooDeep);
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.diagnostics[0].code).toBe('KNOWLEDGE_JSON_DEPTH_EXCEEDED');
    }
  });
});

describe('Knowledge Module: Schema, Semantic, and Resource-Limit Validation', () => {
  it('rejects missing required fields and unknown properties at every nesting level', () => {
    const missingRoot = validateRulePack({ schemaVersion: '0.2.0' });
    expect(missingRoot.ok).toBe(false);
    if (!missingRoot.ok) {
      expect(missingRoot.diagnostics.some((d) => d.code === 'KNOWLEDGE_MISSING_REQUIRED_PROPERTY')).toBe(true);
    }

    const unknownRoot = validateRulePack(makeValidPack([makeValidRule()], { extraRoot: true }));
    expect(unknownRoot.ok).toBe(false);
    if (!unknownRoot.ok) {
      expect(unknownRoot.diagnostics[0].code).toBe('KNOWLEDGE_UNKNOWN_PROPERTY');
      expect(unknownRoot.diagnostics[0].path).toBe('$.extraRoot');
    }

    const unknownRule = validateRulePack(makeValidPack([makeValidRule({ script: 'rm -rf /' })]));
    expect(unknownRule.ok).toBe(false);
    if (!unknownRule.ok) {
      expect(unknownRule.diagnostics[0].code).toBe('KNOWLEDGE_UNKNOWN_PROPERTY');
      expect(unknownRule.diagnostics[0].ruleId).toBe('LOGIC-099');
    }

    const unknownPred = validateRulePack(
      makeValidPack([
        makeValidRule({
          match: { op: 'kind', is: 'Identifier', unexpected: 1 },
        }),
      ])
    );
    expect(unknownPred.ok).toBe(false);
    if (!unknownPred.ok) {
      expect(unknownPred.diagnostics[0].code).toBe('KNOWLEDGE_UNKNOWN_PROPERTY');
    }
  });

  it('rejects unsupported versions, dialects, capabilities, statuses, production activation, and autofix', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [makeValidPack([makeValidRule()], { schemaVersion: '0.1.0' }), 'KNOWLEDGE_UNSUPPORTED_VERSION'],
      [makeValidPack([makeValidRule()], { packVersion: '99.0.0' }), 'KNOWLEDGE_UNSUPPORTED_VERSION'],
      [makeValidPack([makeValidRule()], { astDialect: 'estree' }), 'KNOWLEDGE_UNSUPPORTED_DIALECT'],
      [makeValidPack([makeValidRule()], { activation: 'production' }), 'KNOWLEDGE_UNSUPPORTED_ACTIVATION'],
      [makeValidPack([makeValidRule({ requires: ['scope'] })]), 'KNOWLEDGE_UNSUPPORTED_CAPABILITY'],
      [makeValidPack([makeValidRule({ status: 'active' })]), 'KNOWLEDGE_INVALID_STATUS'],
      [makeValidPack([makeValidRule({ defaultEnabled: true })]), 'KNOWLEDGE_DEFAULT_ENABLED_NOT_ALLOWED'],
      [makeValidPack([makeValidRule({ autofix: true })]), 'KNOWLEDGE_AUTOFIX_NOT_ALLOWED'],
    ];

    for (const [pack, expectedCode] of cases) {
      const res = validateRulePack(pack);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics.some((d) => d.code === expectedCode)).toBe(true);
      }
    }
  });

  it('rejects unknown operators, invalid AST kinds, duplicate rule IDs, and empty/oversized rule arrays atomically', () => {
    const unknownOp = validateRulePack(
      makeValidPack([makeValidRule({ match: { op: 'exec', command: 'whoami' } })])
    );
    expect(unknownOp.ok).toBe(false);
    if (!unknownOp.ok) {
      expect(unknownOp.diagnostics[0].code).toBe('KNOWLEDGE_UNKNOWN_OPERATOR');
    }

    const badEntryKind = validateRulePack(
      makeValidPack([makeValidRule({ entryKind: 'IdentifierName' })])
    );
    expect(badEntryKind.ok).toBe(false);
    if (!badEntryKind.ok) {
      expect(badEntryKind.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_AST_KIND');
    }

    const badKindIs = validateRulePack(
      makeValidPack([makeValidRule({ match: { op: 'kind', is: 'NotAnSwcNode' } })])
    );
    expect(badKindIs.ok).toBe(false);
    if (!badKindIs.ok) {
      expect(badKindIs.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_AST_KIND');
    }

    // Atomic rejection: 1 valid rule + 1 duplicate rule ID -> whole pack rejected
    const dupRuleId = validateRulePack(
      makeValidPack([makeValidRule({ id: 'LOGIC-099' }), makeValidRule({ id: 'LOGIC-099' })])
    );
    expect(dupRuleId.ok).toBe(false);
    expect(dupRuleId.pack).toBeNull();
    if (!dupRuleId.ok) {
      expect(dupRuleId.diagnostics[0].code).toBe('KNOWLEDGE_DUPLICATE_RULE_ID');
    }

    const emptyRules = validateRulePack(makeValidPack([]));
    expect(emptyRules.ok).toBe(false);
    if (!emptyRules.ok) {
      expect(emptyRules.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_VALUE');
    }

    const tooManyRules = validateRulePack(
      makeValidPack(
        Array.from({ length: 201 }, (_, idx) =>
          makeValidRule({ id: `LOGIC-${String(idx).padStart(3, '0')}` })
        )
      )
    );
    expect(tooManyRules.ok).toBe(false);
    if (!tooManyRules.ok) {
      expect(tooManyRules.diagnostics[0].code).toBe('KNOWLEDGE_RULE_COUNT_EXCEEDED');
    }
  });

  it('rejects forbidden path segments, prototype keys, excessive path depth, and invalid projections', () => {
    for (const forbidden of ['__proto__', 'constructor', 'prototype', 'span', 'ctxt']) {
      const res = validateRulePack(
        makeValidPack([
          makeValidRule({
            match: { op: 'at', path: [forbidden], match: { op: 'eq', value: 1 } },
          }),
        ])
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0].code).toBe('KNOWLEDGE_FORBIDDEN_PATH');
      }
    }

    // Also test JSON with `"__proto__"` key directly via parseRulePackJson -> validateRulePack
    const protoJson = JSON.stringify(makeValidPack()).replace(
      '"activation":"shadow-only"',
      '"activation":"shadow-only","__proto__":{}'
    );
    const parsedProto = parseRulePackJson(protoJson);
    expect(parsedProto.ok).toBe(true);
    if (parsedProto.ok) {
      const valProto = validateRulePack(parsedProto.value);
      expect(valProto.ok).toBe(false);
      if (!valProto.ok) {
        expect(valProto.diagnostics[0].code).toBe('KNOWLEDGE_UNKNOWN_PROPERTY');
      }
    }

    const tooDeepPath = validateRulePack(
      makeValidPack([
        makeValidRule({
          match: {
            op: 'at',
            path: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
            match: { op: 'eq', value: 1 },
          },
        }),
      ])
    );
    expect(tooDeepPath.ok).toBe(false);
    if (!tooDeepPath.ok) {
      expect(tooDeepPath.diagnostics[0].code).toBe('KNOWLEDGE_PATH_DEPTH_EXCEEDED');
    }

    const arrayIndexPath = validateRulePack(
      makeValidPack([
        makeValidRule({
          match: { op: 'at', path: ['0'], match: { op: 'eq', value: 1 } },
        }),
      ])
    );
    expect(arrayIndexPath.ok).toBe(false);

    // Obsolete v0.1 `keyPaths` must be rejected under v0.2
    const v01KeyPaths = validateRulePack(
      makeValidPack([
        makeValidRule({
          entryKind: 'ObjectExpression',
          match: {
            op: 'duplicates',
            path: ['properties'],
            keyPaths: [['key', 'value']],
          },
        }),
      ])
    );
    expect(v01KeyPaths.ok).toBe(false);
    if (!v01KeyPaths.ok) {
      expect(v01KeyPaths.diagnostics.some((d) => d.code === 'KNOWLEDGE_UNKNOWN_PROPERTY')).toBe(true);
      expect(v01KeyPaths.diagnostics.some((d) => d.code === 'KNOWLEDGE_MISSING_REQUIRED_PROPERTY')).toBe(true);
    }

    const badNormalize = validateRulePack(
      makeValidPack([
        makeValidRule({
          entryKind: 'ObjectExpression',
          match: {
            op: 'duplicates',
            path: ['properties'],
            projections: [{ parts: [{ path: ['key', 'value'], normalize: 'coerce' }] }],
          },
        }),
      ])
    );
    expect(badNormalize.ok).toBe(false);
    if (!badNormalize.ok) {
      expect(badNormalize.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_PROJECTION');
    }
  });

  it('enforces predicate depth (16) and complexity (128) including projection where predicates', () => {
    // Depth 17: 16 `at` wrappers + 1 `kind`
    let tooDeep: Record<string, unknown> = { op: 'kind', is: 'Identifier' };
    for (let i = 0; i < 16; i++) {
      tooDeep = { op: 'at', path: ['expression'], match: tooDeep };
    }
    const depthRes = validateRulePack(makeValidPack([makeValidRule({ match: tooDeep })]));
    expect(depthRes.ok).toBe(false);
    if (!depthRes.ok) {
      expect(depthRes.diagnostics[0].code).toBe('KNOWLEDGE_PREDICATE_DEPTH_EXCEEDED');
    }

    // Complexity 129 via projection `where` predicates:
    // 1 duplicates + 4 projections * (1 `all` + 31 `kind`) = 1 + 4*32 = 129 nodes
    const complexity129 = {
      op: 'duplicates',
      path: ['properties'],
      projections: Array.from({ length: 4 }, () => ({
        where: {
          op: 'all',
          of: Array.from({ length: 31 }, () => ({ op: 'kind', is: 'KeyValueProperty' })),
        },
        parts: [{ path: ['key', 'value'], normalize: 'typed' }],
      })),
    };
    const compRes = validateRulePack(
      makeValidPack([makeValidRule({ entryKind: 'ObjectExpression', match: complexity129 })])
    );
    expect(compRes.ok).toBe(false);
    if (!compRes.ok) {
      expect(compRes.diagnostics[0].code).toBe('KNOWLEDGE_PREDICATE_COMPLEXITY_EXCEEDED');
    }

    // Group size > 32
    const bigGroup = validateRulePack(
      makeValidPack([
        makeValidRule({
          match: {
            op: 'any',
            of: Array.from({ length: 33 }, () => ({ op: 'kind', is: 'Identifier' })),
          },
        }),
      ])
    );
    expect(bigGroup.ok).toBe(false);
    if (!bigGroup.ok) {
      expect(bigGroup.diagnostics[0].code).toBe('KNOWLEDGE_GROUP_SIZE_EXCEEDED');
    }
  });
});

describe('Knowledge Module: Extensibility Without Rule-ID-Specific Branches', () => {
  it('accepts arbitrary new declarative rules using non-POC IDs and SWC node kinds', () => {
    expect(SWC_NODE_KIND_INVENTORY.has('WithStatement')).toBe(true);
    expect(SWC_NODE_KIND_INVENTORY.has('UsingDeclaration')).toBe(true);
    expect(SWC_NODE_KIND_INVENTORY.has('AutoAccessor')).toBe(true);

    const json = JSON.stringify(
      makeValidPack(
        [
          makeValidRule({
            id: 'ARCH-042',
            name: 'no-with-statement',
            category: 'architecture',
            severity: 'error',
            entryKind: 'WithStatement',
            match: {
              op: 'all',
              of: [
                { op: 'kind', is: 'WithStatement' },
                { op: 'at', path: ['object'], match: { op: 'kind', is: 'Identifier' } },
              ],
            },
          }),
          makeValidRule({
            id: 'TAILWIND-077',
            name: 'custom-using-check',
            category: 'tailwind-css',
            severity: 'hint',
            languages: ['ts', 'tsx'],
            entryKind: 'UsingDeclaration',
            excludeDeclarationFiles: true,
            match: {
              op: 'count',
              path: ['declarators'],
              compare: 'gte',
              value: 2,
            },
          }),
        ],
        { packId: 'custom-extensibility-pack' }
      )
    );

    const parsed = parseRulePackJson(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const validated = validateRulePack(parsed.value);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    expect(validated.pack.rules).toHaveLength(2);
    expect(validated.pack.rules[0].id).toBe('ARCH-042');
    expect(validated.pack.rules[1].entryKind).toBe('UsingDeclaration');
  });
});

describe('Knowledge Module: ENGINE-003 Preflight Defect Corrections', () => {
  it('A: rejects prototype-key operators (constructor, __proto__, toString, hasOwnProperty) without throwing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-preflight-a-'));
    try {
      for (const protoOp of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
        const packObj = makeValidPack([makeValidRule({ match: { op: protoOp } })]);
        const valRes = validateRulePack(packObj);
        expect(valRes.ok).toBe(false);
        if (!valRes.ok) {
          expect(valRes.diagnostics.some((d) => d.code === 'KNOWLEDGE_UNKNOWN_OPERATOR')).toBe(true);
        }

        const file = path.join(tmpDir, `${protoOp}.json`);
        fs.writeFileSync(file, JSON.stringify(packObj), 'utf8');
        const loadRes = loadRulePack(file);
        expect(loadRes.ok).toBe(false);
        if (!loadRes.ok) {
          expect(loadRes.diagnostics.some((d) => d.code === 'KNOWLEDGE_UNKNOWN_OPERATOR')).toBe(true);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B: safely formats untrusted objects lacking toString/valueOf across all diagnostic fields', () => {
    const poisonObj = { toString: null, valueOf: null };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-preflight-b-'));
    try {
      const badRulePack = makeValidPack([
        makeValidRule({
          category: poisonObj,
          severity: poisonObj,
          migration: poisonObj,
          languages: [poisonObj],
          match: { op: poisonObj },
        }),
      ]);
      const r1 = validateRulePack(badRulePack);
      expect(r1.ok).toBe(false);
      if (!r1.ok) {
        expect(r1.diagnostics.length).toBeGreaterThan(0);
      }

      const badRootPack = makeValidPack([makeValidRule()], {
        schemaVersion: poisonObj,
        packVersion: poisonObj,
        astDialect: poisonObj,
        activation: poisonObj,
      });
      const r2 = validateRulePack(badRootPack);
      expect(r2.ok).toBe(false);

      const file = path.join(tmpDir, 'poison.json');
      fs.writeFileSync(file, JSON.stringify(badRulePack), 'utf8');
      const r3 = loadRulePack(file);
      expect(r3.ok).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C: measures JSON string length in Unicode code points rather than UTF-16 code units', () => {
    // 300 astral emoji = 600 UTF-16 units, 300 code points (<= 512)
    const msg300Emoji = '🚀'.repeat(300);
    const msg512Emoji = '🚀'.repeat(512);
    const msg513Emoji = '🚀'.repeat(513);
    const bmp512 = 'é'.repeat(512);
    const bmp513 = 'é'.repeat(513);
    const ascii512 = 'a'.repeat(512);
    const ascii513 = 'a'.repeat(513);

    expect(
      validateRulePack(makeValidPack([makeValidRule({ message: msg300Emoji })])).ok
    ).toBe(true);
    expect(
      validateRulePack(makeValidPack([makeValidRule({ message: msg512Emoji })])).ok
    ).toBe(true);
    expect(
      validateRulePack(makeValidPack([makeValidRule({ message: bmp512 })])).ok
    ).toBe(true);
    expect(
      validateRulePack(makeValidPack([makeValidRule({ message: ascii512 })])).ok
    ).toBe(true);
    expect(
      validateRulePack(
        makeValidPack([
          makeValidRule({
            match: { op: 'at', path: ['value'], match: { op: 'eq', value: msg512Emoji } },
          }),
        ])
      ).ok
    ).toBe(true);

    for (const tooLong of [msg513Emoji, bmp513, ascii513]) {
      const r = validateRulePack(makeValidPack([makeValidRule({ message: tooLong })]));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_VALUE');
      }
    }
    expect(
      validateRulePack(
        makeValidPack([
          makeValidRule({
            match: { op: 'at', path: ['value'], match: { op: 'eq', value: msg513Emoji } },
          }),
        ])
      ).ok
    ).toBe(false);
  });

  it('D: parses long fractional/exponent JSON numbers accurately while rejecting malformed/overflow numbers', () => {
    const longExpZero = '0.' + '0'.repeat(1021) + 'e0';
    const longFrac = '1.' + '2'.repeat(1500) + 'e-5';
    const rLong = parseRulePackJson(`{"a": ${longExpZero}, "b": ${longFrac}, "c": -0, "d": 1e-308, "e": 1e308}`);
    expect(rLong.ok).toBe(true);
    if (rLong.ok) {
      const obj = rLong.value as Record<string, number>;
      expect(obj.a).toBe(0);
      expect(Object.is(obj.c, -0)).toBe(true);
      expect(obj.e).toBe(1e308);
    }

    for (const overflow of ['{"n": 1e309}', '{"n": -1e500}']) {
      const r = parseRulePackJson(overflow);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.diagnostics[0].code).toBe('KNOWLEDGE_NONFINITE_NUMBER');
      }
    }

    for (const badNum of ['{"n": 01}', '{"n": 1.}', '{"n": 1e}', '{"n": 1e+}', '{"n": +1}', '{"n": .5}']) {
      const r = parseRulePackJson(badNum);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.diagnostics[0].code).toBe('KNOWLEDGE_INVALID_JSON');
      }
    }
  });

  it('E: rejects non-regular files without blocking openSync', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-preflight-e-'));
    try {
      const fakePipe = path.join(tmpDir, 'named.pipe');
      fs.writeFileSync(fakePipe, '{}');

      const statSpy = vi.spyOn(fs, 'statSync').mockReturnValue({
        isFile: () => false,
        size: 2,
      } as fs.Stats);
      const openSpy = vi.spyOn(fs, 'openSync');

      try {
        const res = loadRulePack(fakePipe);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnostics[0].code).toBe('KNOWLEDGE_FILE_UNREADABLE');
        }
        expect(openSpy).not.toHaveBeenCalled();
      } finally {
        statSpy.mockRestore();
        openSpy.mockRestore();
      }

      if (process.platform !== 'win32') {
        const fifoPath = path.join(tmpDir, 'real.fifo');
        execFileSync('mkfifo', [fifoPath]);
        const fifoRes = loadRulePack(fifoPath);
        expect(fifoRes.ok).toBe(false);
        if (!fifoRes.ok) {
          expect(fifoRes.diagnostics[0].code).toBe('KNOWLEDGE_FILE_UNREADABLE');
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('F: hardens validation limits, registry immutability, and diagnostic bounds', () => {
    expect(() => resolveValidationLimits({ maxPackBytes: 2_000_000 })).toThrow(RangeError);
    expect(() => resolveValidationLimits({ maxPredicateDepth: 32 })).toThrow(RangeError);
    expect(() => resolveValidationLimits({ maxRulesPerPack: 0 })).toThrow(RangeError);
    expect(() => resolveValidationLimits({ maxRulesPerPack: Number.NaN })).toThrow(RangeError);
    expect(() =>
      validateRulePack(makeValidPack(), { limits: { maxRulesPerPack: 500 } })
    ).toThrow(RangeError);

    // Stricter limits are accepted and enforced
    const strict = resolveValidationLimits({ maxRulesPerPack: 2 });
    expect(strict.maxRulesPerPack).toBe(2);
    const tooManyForStrict = validateRulePack(
      makeValidPack([
        makeValidRule({ id: 'LOGIC-001' }),
        makeValidRule({ id: 'LOGIC-002' }),
        makeValidRule({ id: 'LOGIC-003' }),
      ]),
      { limits: { maxRulesPerPack: 2 } }
    );
    expect(tooManyForStrict.ok).toBe(false);

    // Registries cannot be mutated at runtime
    expect(Object.isFrozen(SWC_NODE_KIND_INVENTORY)).toBe(true);
    expect((SWC_NODE_KIND_INVENTORY as any).add).toBeUndefined();

    // Bounded diagnostics collection on large malformed pack
    const badRules = Array.from({ length: 100 }, (_, idx) =>
      makeValidRule({
        id: `BAD-${idx}`,
        category: 'bad',
        severity: 'bad',
        status: 'bad',
        autofix: true,
        defaultEnabled: true,
      })
    );
    const bounded = validateRulePack(makeValidPack(badRules));
    expect(bounded.ok).toBe(false);
    if (!bounded.ok) {
      expect(bounded.diagnostics.length).toBeLessThanOrEqual(MAX_DIAGNOSTICS_PER_PACK);
    }
  });
});
