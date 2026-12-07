# ENGINE-001 — Baseline and SWC AST Compatibility Verification Report

**Recommendation:** **PASS WITH CORRECTIONS**

All 10 declarative rules in `packages/npm-package/research/antislop-rule-kit-v0.1/poc-10.json` match 31/31 fixtures from `fixtures.json` against the installed `@swc/core@1.16.2` runtime using the project's parser configuration (`src/ast/parser.ts`) and AST visitor (`src/ast/visitor.ts`). However, baseline package build/tests have two pre-existing environment/workspace issues, and several infrastructure and operator/rule limitations must be addressed before implementing and promoting the generic declarative engine.

---

## 1. Environment and Dependency Versions

| Component | Observed Value | Source |
|---|---|---|
| OS | Windows | Workspace environment |
| Node.js | `v26.12.1` | `node -e "console.log('node:', process.version)"` |
| `@swc/core` (resolved) | `1.16.2` | `node_modules/@swc/core/package.json` (hoisted at repo root; declared `^1.16.2` in `packages/npm-package/package.json`) |
| `typescript` (resolved) | `5.9.3` | `node_modules/typescript/package.json` (declared `^5.4.5` in `packages/npm-package/package.json`) |
| `vitest` (resolved) | `1.6.1` | `node_modules/vitest/package.json` (declared `^1.6.0` in `packages/npm-package/package.json`) |
| Package | `@anti-slop/npm-package@0.1.0` | `packages/npm-package/package.json` |

### Existing Infrastructure Summary (Step 1 Inspection)

- **Parser (`src/ast/parser.ts`)**:
  - Dynamically loads `@swc/core` via `require('@swc/core')`, falling back to walking up to 8 parent directories from `filePathHint` for `node_modules/@swc/core`.
  - Extension-to-parser mapping (`getParserConfig`):
    - `.ts`, `.mts`, `.cts` -> `{ syntax: 'typescript', tsx: false, decorators: true, dynamicImport: true }`
    - `.tsx` -> `{ syntax: 'typescript', tsx: true, decorators: true, dynamicImport: true }`
    - `.jsx` -> `{ syntax: 'ecmascript', jsx: true, decorators: true, dynamicImport: true }`
    - `.js`, `.mjs`, `.cjs`, default -> `{ syntax: 'ecmascript', jsx: false, decorators: true, dynamicImport: true }`
  - Calls `swc.parseSync(source, { ...config, comments: false, script: false, target: 'es2022' })`. Wraps failures into `{ ast: null, error }`.
- **AST Visitor & LineMap (`src/ast/visitor.ts`)**:
  - `buildLineMap(source)` builds `lineStarts` (0-based UTF-8 byte offsets), `buffer` (`Buffer.from(source, 'utf8')`), and `byteToChar` (`Int32Array` mapping UTF-8 byte index -> 0-based UTF-16 code unit index).
  - `swcOffsetToCharIndex` / `offsetToLineColumn` convert 1-based SWC byte offsets to 0-based UTF-16 character indices and 1-based `{ line, column }`.
  - `visitAst(ast, callback)` performs recursive depth-first traversal across arrays and own keys (skipping `span` and `type`), invoking `callback(node, parent)` whenever `'type' in node`.
- **Rule Execution (`src/rules/index.ts`)**:
  - `ruleRegistry` statically combines `artifactRules`, `logicRules`, `reactRules`, `securityRules`, and `tailwindRules`.
  - `executeRules(ast, source, filePath, lineMap)` runs every rule's `check()`, catches rule exceptions, and filters issues suppressed by `// antislop-ignore [RULE-ID]` on the flagged line or the immediately preceding line.
- **Public API (`src/index.ts`)**:
  - Exports `analyzeSource(source, filePath, options?)`, `runScanPipeline`, worker pool/batcher, rules, reporters, fixer, etc.
  - `analyzeSource` parses once via `parseSource`, builds `LineMap`, executes `executeRules`, extracts function fingerprints & intra-file clones, optionally audits local imports, computes file/codebase metrics, and returns `SingleFileAnalysisResult`.
- **Workers (`src/workers/pool.ts`, `src/workers/worker.ts`, `src/workers/batcher.ts`)**:
  - `WorkerPool` resolves `worker.js` next to `pool.ts` or at `../../dist/workers/worker.js`. When `worker.js` exists (`packages/npm-package/dist/workers/worker.js` is present), spawns `node:worker_threads` workers with a 2000ms `WORKER_READY` timeout.
  - Falls back to `executeInline` (dynamic imports of `../ast/parser.js`, `../ast/visitor.js`, `../rules/index.js`, etc.) if no workers could be spawned.
  - Both `worker.ts` and `executeInline` run `parseSource` -> `buildLineMap` -> `executeRules` -> fingerprint/import/metric extraction per file.

---

## 2. Baseline Build and Test Results

Executed inside `packages/npm-package/`:

### Build Command
```powershell
Set-Location "packages\npm-package"; npm run build
```
- **Exit code:** `1` (TypeScript `tsc` exit code `2`)
- **Duration:** `4,339.8 ms` (via `Measure-Command { npm run build | Out-Default }`)
- **Result:** **FAILED (pre-existing workspace state)**
- **Root cause:** `packages/shared/dist/index.d.ts` (last modified `05-12-2026 11:16:5...`) is stale relative to `packages/shared/src/` (e.g., `packages/shared/dist/types/issue.d.ts` lacks `source`, `fix`, `introducedInDiff`, `'architecture'`, `CodebaseMetrics`, `FileMetrics`, `FunctionFingerprint`, `MaintenanceImpact`, `QualityGateConfig`, `QualityGateResult`, `SlopScoreBreakdown`, `TextEdit`, etc., which exist in `packages/shared/src/types/issue.ts`). Notice the root `package.json` build script runs `npm run build -w @anti-slop/shared && npm run build -w @anti-slop/npm-package`, whereas running `npm run build` inside `packages/npm-package` alone compiles against the stale `packages/shared/dist/`. Per ownership boundaries, `packages/shared/` was not modified.

### Test Suite Command
```powershell
Set-Location "packages\npm-package"; npm test
```
- **Exit code:** `1`
- **Duration:** `7.99s` (`transform 14.17s, setup 1ms, collect 20.37s, tests 3.36s, environment 2ms, prepare 8.49s`)
- **Test files:** `6 passed | 1 failed (7 total)`
- **Tests:** `41 passed | 1 failed (42 total)`
  - `tests/reporter.test.ts`: 5/5 passed (58ms)
  - `tests/file-types.test.ts`: 4/4 passed (14ms)
  - `tests/workers.test.ts`: 5/5 passed (367ms)
  - `tests/rules.test.ts`: 13/13 passed (147ms)
  - `tests/discovery.test.ts`: 5/5 passed (37ms)
  - `tests/advanced-engine.test.ts`: 7/7 passed (306ms)
  - `tests/pr-and-architecture.test.ts`: 2/3 passed, **1 failed (pre-existing Windows path bug)** (2434ms)
    - Failed test: `Architecture Awareness, PR Diff AI Attribution & Quality Gates > scopes issues to PR git diff, attributes AI commits, quantifies debt hours, and generates GitHub PR comment` at `tests/pr-and-architecture.test.ts:97` (`AssertionError: expected 0 to be greater than or equal to 2` on `res.maintenanceImpact.newIssuesCount`).
    - Verified cause: On Windows, `os.tmpdir()` returns an 8.3 short path (`C:\Users\SAHILN~1\AppData\Local\Temp\...`), whereas `git rev-parse --show-toplevel` returns the expanded long path (`C:/Users/Sahil Narang/AppData/Local/Temp/...`). Consequently, `path.relative(repoRoot, abs)` in `src/analysis/git-diff.ts:166` produces `../../../../../SAHILN~1/AppData/Local/Temp/.../pr-added.ts` instead of `pr-added.ts`, so `gitContext.changedFiles.has(repoRel)` returns `false`.
- **Introduced failures:** `0` (no production source files were modified).

---

## 3. Compatibility Matrix (All 10 Supplied Rules)

| Rule ID | Name | Entry Kind | Kit Fixtures (Expected vs Actual) | Extended Edge Probes | Classification | Summary Notes |
|---|---|---|---|---|---|---|
| `ARTIFACT-002` | `debugger-statement` | `DebuggerStatement` | 3/3 match | 2/2 expected | **COMPATIBLE** | Exact node match. Note severity (`warning` in kit vs `error` + autofix in `src/rules/artifact.ts`) before replacing legacy rule. |
| `LOGIC-001` | `nested-conditional` | `ConditionalExpression` | 3/3 match | 3/3 expected | **COMPATIBLE** | `ParenthesisExpression` unwrapping works (including double parens). Matches legacy `src/rules/logic.ts` scope. |
| `LOGIC-002` | `empty-catch` | `CatchClause` | 3/3 match | 3/3 expected | **REQUIRES ADDITIONAL CAPABILITY** | Matches 3/3 kit fixtures (including `comment-known-limitation`), but `OPERATOR-SPEC.md` requires resolving comment-only catch false positives before non-shadow activation; SWC `parseSync` omits comments even with `comments: true`. |
| `LOGIC-006` | `boolean-conditional` | `ConditionalExpression` | 3/3 match | 3/3 expected | **COMPATIBLE** | Matches `BooleanLiteral` (`true`/`false`) with `unwrapParens: true`. Non-boolean `test` coercion risk is documented. |
| `LOGIC-007` | `duplicate-literal-switch-case` | `SwitchStatement` | 3/3 match | 10 probed | **COMPATIBLE** | Works for direct `StringLiteral` and `NumericLiteral` (`1` vs `1.0` vs `0x1`, `100` vs `1e2`, `"\u0061"` vs `"a"`). Expanding to `case (1):`, `case -1:`, or `case null:` would require operator/JSON updates. |
| `LOGIC-008` | `duplicate-static-object-key` | `ObjectExpression` | 4/4 match | 14 probed | **COMPATIBLE** | Works for `KeyValueProperty` with `Identifier` or `StringLiteral` keys (`!= "__proto__"`). `IdentifierName` in JSON is unused in SWC 1.16.2. Expanding to `{a, a: 2}`, `{1: 1, "1": 2}`, getters, or methods requires operator/JSON changes. |
| `LOGIC-009` | `sparse-array-literal` | `ArrayExpression` | 3/3 match | 5 probed | **COMPATIBLE** | SWC represents array holes as `null` in `ArrayExpression.elements`; `[1,]` has no `null`; `ArrayPattern` destructuring is excluded. |
| `REACT-005` | `duplicate-jsx-attribute` | `JSXOpeningElement` | 3/3 match | 7 probed | **COMPATIBLE** | Works for `JSXAttribute` with `Identifier` names (including hyphenated `data-id`), ignores `SpreadElement` (`{...props}`) and `JSXNamespacedName` (`ns:attr`). `IdentifierName` in JSON is unused in SWC 1.16.2. |
| `TS-001` | `explicit-any` | `TsKeywordType` | 3/3 match | 7 probed | **COMPATIBLE** | Matches `TsKeywordType` with `kind: "any"` across annotations, generics, assertions, interfaces, unions. Note `*.d.ts` files are not ignored by default. |
| `TS-002` | `non-null-assertion` | `TsNonNullExpression` | 3/3 match | 8 probed | **COMPATIBLE** | Matches `TsNonNullExpression` across chained, parenthesized, call, optional-chain, and JSX expressions; ignores `!x`, `?.`, `!=`, and definite assignment `prop!: T`. |

---

## 4. Expected AST Paths vs Actual SWC AST Paths

| Rule ID | Expected Path / Structure in `poc-10.json` | Actual `@swc/core@1.16.2` AST Structure | Null vs Missing & Differences |
|---|---|---|---|
| `ARTIFACT-002` | `DebuggerStatement` | `{ type: "DebuggerStatement", span }` | Exact match. |
| `LOGIC-001` | `ConditionalExpression` -> `consequent` / `alternate` (via `unwrapParens: true` -> `ParenthesisExpression.expression`) -> `ConditionalExpression` | `{ type: "ConditionalExpression", span, test, consequent, alternate }`; parens use `{ type: "ParenthesisExpression", span, expression }` | Exact match. |
| `LOGIC-002` | `CatchClause` -> `body` (`BlockStatement`) -> `stmts` (array) | `{ type: "CatchClause", span, param: Identifier \| null, body: { type: "BlockStatement", span, ctxt, stmts: [...] } }` | `param` is `null` for ES2019 optional catch binding (`catch {}`), never missing. `stmts` is always an array (`[]` when empty). |
| `LOGIC-006` | `ConditionalExpression` -> `consequent`/`alternate` (`unwrapParens: true`) -> `BooleanLiteral.value` (`true` / `false`) | `{ type: "BooleanLiteral", span, value: boolean }` | Exact match (`value` is JS boolean `true`/`false`, no `raw` field). |
| `LOGIC-007` | `SwitchStatement` -> `cases` -> `SwitchCase` -> `test` (`StringLiteral` \| `NumericLiteral`), `keyPaths: [["test","type"], ["test","value"]]` | `SwitchStatement { cases: SwitchCase[] }`; `SwitchCase { type: "SwitchCase", span, test: Expr \| null, consequent: Stmt[] }`; `StringLiteral { value, raw }`; `NumericLiteral { value, raw }` | `default:` has `test: null` (explicit `null`). Note `NullLiteral` has `{ type: "NullLiteral", span }` with **no `value` property**; `BigIntLiteral` has `value: [1, [1]]` (non-scalar). |
| `LOGIC-008` | `ObjectExpression` -> `properties` -> `KeyValueProperty` -> `key` (`Identifier` \| `IdentifierName` \| `StringLiteral`), `keyPaths: [["key","value"]]` | `ObjectExpression { properties: [...] }`; `KeyValueProperty { type: "KeyValueProperty", key, value }` (**no `span`**); `Identifier` key `{ type: "Identifier", span, value }` (no `ctxt`/`optional`); `StringLiteral` `{ type: "StringLiteral", span, value, raw }` | SWC 1.16.2 emits `type: "Identifier"` (not `"IdentifierName"`). Shorthand `{ a }` emits bare `Identifier` (no `.key`). Methods/getters/setters emit `MethodProperty` / `GetterProperty` / `SetterProperty`. Spread emits `SpreadElement` (`spread`, `arguments`, **no `span`**). |
| `LOGIC-009` | `ArrayExpression` -> `elements` (count `eq null`) | `ArrayExpression { type: "ArrayExpression", span, elements: (ExprOrSpread \| null)[] }`; non-hole entry `{ spread: Span \| null, expression: Expr }` | Sparse hole is literally `null` in `elements`. Trailing comma `[1,]` emits 1 element and no `null`. |
| `REACT-005` | `JSXOpeningElement` -> `attributes` -> `JSXAttribute` -> `name` (`Identifier` \| `IdentifierName`), `keyPaths: [["name","value"]]` | `JSXOpeningElement { type: "JSXOpeningElement", name, span, attributes: [...], selfClosing, typeArguments }` | SWC emits `type: "Identifier"` for attribute names (including `data-id`), never `"IdentifierName"`. Shorthand `disabled` has `value: null`. Namespaced `ns:b` uses `JSXNamespacedName { namespace, name }`. Spread `{...props}` emits `SpreadElement` (no `span`, uses `spread` + `arguments`). |
| `TS-001` | `TsKeywordType` -> `kind === "any"` | `{ type: "TsKeywordType", span, kind: "any" \| "unknown" \| "never" \| ... }` | Exact match across annotations, generics, `as any`, `<any>x`, interface fields, unions. |
| `TS-002` | `TsNonNullExpression` | `{ type: "TsNonNullExpression", span, expression }` | Exact match. Definite assignment (`class A { prop!: string }`) uses `definite: true` on `ClassProperty`/`VariableDeclarator`, not `TsNonNullExpression`. |

---

## 5. Representative AST Excerpts (Actual `@swc/core@1.16.2` Output)

### `ARTIFACT-002` (`debugger;`)
```json
{
  "type": "DebuggerStatement",
  "span": { "start": 1, "end": 10 }
}
```

### `LOGIC-001` (`const x = a ? (b ? 1 : 2) : 3;`)
```json
{
  "type": "ConditionalExpression",
  "span": { "start": 11, "end": 30 },
  "test": { "type": "Identifier", "span": { "start": 11, "end": 12 }, "ctxt": 1, "value": "a", "optional": false },
  "consequent": {
    "type": "ParenthesisExpression",
    "span": { "start": 15, "end": 26 },
    "expression": {
      "type": "ConditionalExpression",
      "span": { "start": 16, "end": 25 },
      "test": { "type": "Identifier", "span": { "start": 16, "end": 17 }, "ctxt": 1, "value": "b", "optional": false },
      "consequent": { "type": "NumericLiteral", "span": { "start": 20, "end": 21 }, "value": 1, "raw": "1" },
      "alternate": { "type": "NumericLiteral", "span": { "start": 24, "end": 25 }, "value": 2, "raw": "2" }
    }
  },
  "alternate": { "type": "NumericLiteral", "span": { "start": 29, "end": 30 }, "value": 3, "raw": "3" }
}
```

### `LOGIC-002` (`try { run(); } catch { /* intentionally ignored */ }`)
```json
{
  "type": "CatchClause",
  "span": { "start": 16, "end": 53 },
  "param": null,
  "body": {
    "type": "BlockStatement",
    "span": { "start": 22, "end": 53 },
    "ctxt": 4,
    "stmts": []
  }
}
```

### `LOGIC-006` (`const x = flag ? true : false;`)
```json
{
  "type": "ConditionalExpression",
  "span": { "start": 11, "end": 30 },
  "test": { "type": "Identifier", "span": { "start": 11, "end": 15 }, "ctxt": 1, "value": "flag", "optional": false },
  "consequent": { "type": "BooleanLiteral", "span": { "start": 18, "end": 22 }, "value": true },
  "alternate": { "type": "BooleanLiteral", "span": { "start": 25, "end": 30 }, "value": false }
}
```

### `LOGIC-007` (`switch(x){case 1: break; case "1": break; default: break;}`)
```json
{
  "type": "SwitchStatement",
  "span": { "start": 1, "end": 59 },
  "bodyCtxt": 3,
  "discriminant": { "type": "Identifier", "span": { "start": 8, "end": 9 }, "ctxt": 1, "value": "x", "optional": false },
  "cases": [
    {
      "type": "SwitchCase",
      "span": { "start": 11, "end": 25 },
      "test": { "type": "NumericLiteral", "span": { "start": 16, "end": 17 }, "value": 1, "raw": "1" },
      "consequent": [{ "type": "BreakStatement", "span": { "start": 19, "end": 25 }, "label": null }]
    },
    {
      "type": "SwitchCase",
      "span": { "start": 26, "end": 42 },
      "test": { "type": "StringLiteral", "span": { "start": 31, "end": 34 }, "value": "1", "raw": "\"1\"" },
      "consequent": [{ "type": "BreakStatement", "span": { "start": 36, "end": 42 }, "label": null }]
    },
    {
      "type": "SwitchCase",
      "span": { "start": 43, "end": 58 },
      "test": null,
      "consequent": [{ "type": "BreakStatement", "span": { "start": 52, "end": 58 }, "label": null }]
    }
  ]
}
```

### `LOGIC-008` (`const o = { a: 1, b, get d() { return 1; }, ...s };`)
```json
{
  "type": "ObjectExpression",
  "span": { "start": 11, "end": 80 },
  "properties": [
    {
      "type": "KeyValueProperty",
      "key": { "type": "Identifier", "span": { "start": 13, "end": 14 }, "value": "a" },
      "value": { "type": "NumericLiteral", "span": { "start": 16, "end": 17 }, "value": 1, "raw": "1" }
    },
    {
      "type": "Identifier",
      "span": { "start": 19, "end": 20 },
      "ctxt": 1,
      "value": "b",
      "optional": false
    },
    {
      "type": "GetterProperty",
      "span": { "start": 30, "end": 51 },
      "key": { "type": "Identifier", "span": { "start": 34, "end": 35 }, "value": "d" },
      "function": {
        "params": [],
        "decorators": [],
        "span": { "start": 30, "end": 51 },
        "ctxt": 4,
        "body": { "type": "FunctionBody", "span": { "start": 38, "end": 51 }, "stmts": ["..."] }
      }
    },
    {
      "type": "SpreadElement",
      "spread": { "start": 74, "end": 77 },
      "arguments": { "type": "Identifier", "span": { "start": 77, "end": 78 }, "ctxt": 1, "value": "s", "optional": false }
    }
  ]
}
```

### `LOGIC-009` (`const x = [1,,3];`)
```json
{
  "type": "ArrayExpression",
  "span": { "start": 11, "end": 17 },
  "elements": [
    { "spread": null, "expression": { "type": "NumericLiteral", "span": { "start": 12, "end": 13 }, "value": 1, "raw": "1" } },
    null,
    { "spread": null, "expression": { "type": "NumericLiteral", "span": { "start": 15, "end": 16 }, "value": 3, "raw": "3" } }
  ]
}
```

### `REACT-005` (`const el = <Button {...props} a="1" ns:b={2} />;` and `disabled`)
```json
{
  "type": "JSXOpeningElement",
  "name": { "type": "Identifier", "span": { "start": 13, "end": 19 }, "ctxt": 1, "value": "Button", "optional": false },
  "span": { "start": 12, "end": 48 },
  "attributes": [
    {
      "type": "SpreadElement",
      "spread": { "start": 20, "end": 23 },
      "arguments": { "type": "Identifier", "span": { "start": 23, "end": 28 }, "ctxt": 1, "value": "props", "optional": false }
    },
    {
      "type": "JSXAttribute",
      "span": { "start": 30, "end": 35 },
      "name": { "type": "Identifier", "span": { "start": 30, "end": 31 }, "value": "a" },
      "value": { "type": "StringLiteral", "span": { "start": 32, "end": 35 }, "value": "1", "raw": "\"1\"" }
    },
    {
      "type": "JSXAttribute",
      "span": { "start": 36, "end": 44 },
      "name": {
        "type": "JSXNamespacedName",
        "span": { "start": 36, "end": 40 },
        "namespace": { "type": "Identifier", "span": { "start": 36, "end": 38 }, "value": "ns" },
        "name": { "type": "Identifier", "span": { "start": 39, "end": 40 }, "value": "b" }
      },
      "value": {
        "type": "JSXExpressionContainer",
        "span": { "start": 41, "end": 44 },
        "expression": { "type": "NumericLiteral", "span": { "start": 42, "end": 43 }, "value": 2, "raw": "2" }
      }
    }
  ],
  "selfClosing": true,
  "typeArguments": null
}
```

### `TS-001` (`let x: any;`)
```json
{
  "type": "TsTypeAnnotation",
  "span": { "start": 6, "end": 11 },
  "typeAnnotation": {
    "type": "TsKeywordType",
    "span": { "start": 8, "end": 11 },
    "kind": "any"
  }
}
```

### `TS-002` (`const x = (value)!;`)
```json
{
  "type": "TsNonNullExpression",
  "span": { "start": 11, "end": 19 },
  "expression": {
    "type": "ParenthesisExpression",
    "span": { "start": 11, "end": 18 },
    "expression": { "type": "Identifier", "span": { "start": 12, "end": 17 }, "ctxt": 1, "value": "value", "optional": false }
  }
}
```

---

## 6. Positive, Negative, and Edge-Case Examples Inspected

- **Kit fixtures (`fixtures.json`)**: All **31/31** fixtures passed with exact source finding count parity when evaluated with the declarative operator semantics against actual `@swc/core@1.16.2` ASTs (`probe-results.json`).
- **Extended edge-case probes**: **57** additional cases probed across all 10 rules:
  - `ARTIFACT-002`: `function f() { debugger; }` -> 1; `debugger\nconst a = 1` -> 1.
  - `LOGIC-001`: `a ? ((b ? 1 : 2)) : 3` -> 1; `(a ? b : c) ? 1 : 2` -> 0 (excluded by spec); `a ? 1 : b ? 2 : c ? 3 : 4` -> 2.
  - `LOGIC-002`: `try { a(); } catch {}` -> 1; `try { a(); } catch (e) { // ignore\n}` -> 1 (known limitation); `try { a(); } catch (e) { ; }` -> 0 (`EmptyStatement`).
  - `LOGIC-006`: `a ? (true) : (false)` -> 1; `a ? true : true` -> 0; `a ? true : b ? false : true` -> 1.
  - `LOGIC-007`:
    - Matches (1): `1` vs `1.0`, `1` vs `0x1`, `100` vs `1e2`, `"\u0061"` vs `"a"`.
    - Does not match (0): `case (1):` vs `case 1:` (`ParenthesisExpression`), `case -1:` vs `case -1:` (`UnaryExpression`), `case true:` / `case null:`, `case 1n:` (`BigIntLiteral.value` is array `[1,[1]]`), `case \`a\`:` vs `case "a":`, `case FOO:` vs `case FOO:`.
  - `LOGIC-008`:
    - Matches (1): `{a: 1, \u0061: 2}`, `{a: 1, ...other, a: 2}`.
    - Does not match (0): `{1: "a", 1: "b"}`, `{1: "a", "1": "b"}`, `{a, a}`, `{a, a: 2}`, `{a(){}, a(){}}`, `{a(){}, a: 1}`, `{get a(){return 1}, get a(){return 2}}`, `{get a(){return 1}, a: 2}`, `{["a"]: 1, "a": 2}`, `{[k]: 1, [k]: 2}`, `{__proto__: {}, __proto__: {}}`, `{["__proto__"]: 1, "__proto__": 2}`, `const {a, a: b} = obj` (`ObjectPattern`).
  - `LOGIC-009`:
    - Matches (1): `[, 1]`, `[1,,]`, `[,]`, `[...a, , b]`.
    - Does not match (0): `const [a, , b] = arr` (`ArrayPattern`).
  - `REACT-005`:
    - Matches (1): `.tsx` duplicate, `<div data-id="1" data-id="2" />`, `<><A x="1" x="2" /></>`, `<Foo.Bar x="1" x="2" />`.
    - Does not match (0): `<svg xmlns:xlink="a" xmlns:xlink="b" />`, `<Button {...a} {...b} />`, `<div title="a" Title="b" />`.
  - `TS-001`:
    - Matches: `function f(a: any): any` (2), `type T = Array<any>; const x = (y as any);` (2), `<any>y` (1), `interface I { k: any; }` (1), `type U = string | any;` (1), `declare module "m" { export const v: any; }` in `.d.ts` (1).
    - Does not match (0): `unknown | never | void | object | string | number | boolean | undefined | null`.
  - `TS-002`:
    - Matches: `(value)!` (1), `a!.b!.c` (2), `a?.b!` (1), `fn()!` (1), `<div>{user!.name}</div>` (1), `(y as Foo)!` in `.tsx` (1).
    - Does not match (0): `class A { prop!: string; } let y!: number;`, `a != null && a !== undefined`.

---

## 7. Identified False-Positive Risks

1. **`LOGIC-002` (Comment-only catch blocks)**: `try { ... } catch (e) { /* intentionally ignored */ }` and `catch { // ignore }` produce `BlockStatement.stmts = []`, triggering findings despite explicit developer explanation.
2. **`TS-001` (`*.d.ts` ambient declaration files)**: `DEFAULT_IGNORE_PATTERNS` in `src/discovery/ignore-rules.ts` does not ignore `*.d.ts`, and `getParserConfig` parses `.d.ts` as `.ts`. Third-party or hand-written ambient `.d.ts` shims outside `dist/` / `node_modules/` will trigger `TS-001` on `any` types unless `.d.ts` is excluded or filtered.
3. **`TS-001` / `TS-002` severity & noise**: Intentional interop `any` (e.g. generic constraint `(...args: any[]) => any`) and proven-invariant `val!` assertions match syntactically; keeping `info` severity and `defaultEnabled: false` mitigates noise.
4. **`LOGIC-006` (Truthy coercion)**: `const b = x ? true : false;` is not behaviorally identical to `const b = x;` when `x` is non-boolean; auto-fixing without type awareness would change runtime semantics (already `autofix: false`).
5. **`LOGIC-009` (Intentional sparse arrays)**: Rare intentional sparse arrays (or `[...a, , b]`) match without exclusion.

---

## 8. Required JSON Rule Corrections

No blocking JSON errors prevent the 10 rules in `poc-10.json` from matching their 31 supplied fixtures, but the following JSON discrepancies/cleanup items were identified:

1. **Dead `IdentifierName` kind checks (`LOGIC-008`, `REACT-005`)**: `@swc/core@1.16.2` emits `"type": "Identifier"` (never `"IdentifierName"`) for object property keys and JSX attribute names. Keeping `"IdentifierName"` in `any` is harmless, or it can be removed when targeting `swc-core-1.x-raw` strictly.
2. **`ARTIFACT-002` parity gap prior to production migration**: `poc-10.json` specifies `severity: "warning"` and `autofix: false`, whereas production `src/rules/artifact.ts` uses `severity: "error"` and attaches a statement-removal `fix`. Aligning severity/autofix is required before replacing the legacy rule.
3. **Rule coverage gaps if broader parity is desired (not bugs in current v0.1.0 scope)**:
   - `LOGIC-008`: Does not check `NumericLiteral` keys (`{ 1: "a", 1: "b" }`), `MethodProperty`, `GetterProperty` / `SetterProperty` duplicates, or shorthand `Identifier` entries. (Note that `{ 1: "a", "1": "b" }`, `{ a, a: 2 }`, and `{ get a(){}, set a(v){} }` also require operator support—see §9.)

---

## 9. Required Generic Operator Corrections

The v0.1.0 operator set (`kind`, `eq`, `neq`, `all`, `any`, `at`, `count`, `duplicates`) executes cleanly on all 10 current rule definitions, with the following structural limitations discovered during SWC probing:

1. **`duplicates` lacks `unwrapParens` and multi-shape `keyPaths`**:
   - `duplicates` resolves `keyPaths` directly on filtered elements without parenthesis unwrapping (`LOGIC-007` `case (1):` vs `case 1:` cannot match even if `where` uses `unwrapParens: true`).
   - `duplicates` requires uniform `keyPaths` across all `where`-matched items, preventing cross-shape duplicate detection such as shorthand `{ a, a: 2 }` (`Identifier.value` vs `KeyValueProperty.key.value`) or computed string literal `{ ["a"]: 1, "a": 2 }` (`key.expression.value` vs `key.value`).
2. **Typed scalar comparison vs JS property-key coercion (`LOGIC-008`)**:
   - Strict typed scalar equality (`number:1 !== string:"1"`) prevents matching `{ 1: "a", "1": "b" }` as duplicate keys even if `NumericLiteral` is added to `where`.
3. **Nodes without scalar `.value` (`NullLiteral`, `BigIntLiteral`)**:
   - `NullLiteral` has no `.value` property in SWC (`{ type: "NullLiteral", span }`), and `BigIntLiteral.value` is a non-scalar array `[sign, limbs]`; `duplicates` using `["test", "value"]` skips both.
4. **Comment / trivia exclusion capability (`LOGIC-002`)**:
   - No AST operator can inspect comments because `@swc/core.parseSync` does not include comments in the JSON AST. Excluding documented empty catch blocks requires a source-span text or token/trivia capability outside the v0.1.0 JSON AST contract.

---

## 10. Existing Infrastructure Limitations

1. **UTF-8 BOM (`\uFEFF`) 3-byte span offset shift in `src/ast/visitor.ts` (CRITICAL)**:
   - Verified via `probeUnicodeAndSpans` (`parse3`): For `'\uFEFFconst a = "👨‍👩‍👧‍👦"; debugger;'`, `Buffer.from(source, 'utf8').length` is `51`, whereas `@swc/core@1.16.2` strips the 3-byte UTF-8 BOM before computing spans (`ast.span.end === 49`, `DebuggerStatement.span = { start: 40, end: 49 }`).
   - Because `buildLineMap(source)` includes `\uFEFF` in `buffer` and `byteToChar`, `swcSpanToCharRange` slices `'"; debugg'` instead of `'debugger;'` (shifted left by 3 bytes on every node in a BOM-prefixed file).
   - Non-BOM multi-byte UTF-8 and astral emoji surrogate pairs (`// 🚀🔥 café\ndebugger;\r\nconst x = "🎉" ? (true ? 1 : 2) : 3;`) map accurately to UTF-16 char ranges and 1-based UTF-16 columns, and SWC resets `span.start` to 1-based offsets per `parseSync` call.
2. **Untyped wrapper objects and `parent` semantics in `src/ast/visitor.ts`**:
   - `visitAst` reaches typed nodes inside untyped wrappers (`ArrayExpression.elements[i]`, `CallExpression.arguments[i]`, `GetterProperty.function`, `SetterProperty.function`).
   - However, `walkNode` passes the untyped wrapper object itself as `parent` (so `parent.type` is `undefined`), checks `'type' in node` (prototype-sensitive) rather than `Object.hasOwn(node, 'type') && typeof node.type === 'string'`, does not skip `ctxt`, and lacks an iterative loop or recursion depth guard.
3. **Missing `span` on certain SWC AST nodes**:
   - `KeyValueProperty` and `SpreadElement` (which uses `spread: Span` instead of `span: Span`) have no `span` property. While none of the 10 rules use them as `entryKind`, the generic matcher must guard `node.span` before calling `offsetToLineColumn`.
4. **Comment unavailability in `@swc/core.parseSync` (`src/ast/parser.ts`)**:
   - `parser.ts` hardcodes `comments: false`, and probing `swc.parseSync(..., { comments: true })` confirmed `@swc/core@1.16.2` still returns only `["type", "span", "body", "interpreter"]` with no comments attached to `Module` or `CatchClause`.
5. **CommonJS `require('@swc/core')` inside `src/ast/parser.ts`**:
   - `loadSwc` relies on CommonJS `require('@swc/core')`, which fails if `src/ast/parser.ts` is executed directly under Node ESM (e.g., Node 26 type-stripping); compiled CJS (`dist/workers/worker.js`) and Vitest work, but `dist/` must stay in sync with `src/` because `WorkerPool` prioritizes `dist/workers/worker.js` when present.
6. **Pre-existing Windows git-diff path bug & stale `@anti-slop/shared` `dist/`**:
   - `packages/shared/dist/` must be built before `packages/npm-package` `tsc` succeeds.
   - `src/analysis/git-diff.ts` (`toRepoRelative`) fails to match `os.tmpdir()` 8.3 short paths against `git rev-parse --show-toplevel` long paths on Windows.

---

## 11. Files Created or Modified

Created (diagnostic/report only, inside `packages/npm-package/research/`):
- `packages/npm-package/research/engine-001/probe.mjs` — Diagnostic SWC AST compatibility probe invoking `packages/npm-package/dist/ast/parser.js` and `dist/ast/visitor.js` (compiled 1:1 from `src/ast/`) plus `@swc/core@1.16.2` comment probing.
- `packages/npm-package/research/engine-001/probe-results.json` — Full JSON evidence output (31 kit fixture evaluations, 57 extended edge-case evaluations, visitor reachability/wrapper snapshots, comments probe, and Unicode/BOM/multi-parse span probes).
- `packages/npm-package/research/ENGINE-001-REPORT.md` — This compatibility report.

Modified: **None** (zero changes to `src/`, `tests/`, `research/antislop-rule-kit-v0.1/`, `packages/shared/`, root config, lockfiles, frontend, or VS Code extension).

---

## 12. Exact Reproduction Commands

From the repository root (`c:\Users\Sahil Narang\Documents\Develop\anti-slop.dev`):

```powershell
# 1. Inspect resolved dependency versions
node -e "const p = require.resolve('@swc/core/package.json', { paths: ['packages/npm-package'] }); console.log('@swc/core path:', p); console.log('@swc/core version:', require(p).version); const ts = require.resolve('typescript/package.json', { paths: ['packages/npm-package'] }); console.log('typescript:', require(ts).version); const vt = require.resolve('vitest/package.json', { paths: ['packages/npm-package'] }); console.log('vitest:', require(vt).version);"

# 2. Baseline build and test suite
Set-Location "packages\npm-package"; Measure-Command { npm run build | Out-Default } | Select-Object TotalMilliseconds; npm test

# 3. Run ENGINE-001 SWC AST compatibility probe
node "packages\npm-package\research\engine-001\probe.mjs"
```

---

## 13. Final Recommendation

**PASS WITH CORRECTIONS**

The declarative JSON rule architecture and all 10 `poc-10.json` rules are structurally compatible with `@swc/core@1.16.2` for shadow-only execution (31/31 kit fixtures verified against real SWC ASTs). Before proceeding to ENGINE-002 / engine implementation:

1. **Must fix in engine/infrastructure**:
   - Account for leading UTF-8 BOM (`\uFEFF`) offset stripping in `buildLineMap` / span conversion (`src/ast/visitor.ts`).
   - Add iterative traversal or recursion depth guard, own-property string `type` checks, `ctxt` skipping, and `node.span` existence guards for the generic AST walk.
   - Add an explicit file-extension-to-language mapper (`js`, `jsx`, `ts`, `tsx`) and decide `.d.ts` handling for `TS-001`.
   - Rebuild `@anti-slop/shared` (via root `npm run build`) before building `@anti-slop/npm-package` so `dist/workers/worker.js` reflects any engine changes.
2. **Must resolve prior to non-shadow promotion**:
   - Implement comment-trivia inspection (source-text scan between `{` and `}`) before enabling `LOGIC-002` by default.
   - Align `ARTIFACT-002` severity (`warning` vs `error`) and autofix parity before retiring legacy rules.
