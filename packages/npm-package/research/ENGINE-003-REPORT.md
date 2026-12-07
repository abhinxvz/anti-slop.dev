# ENGINE-003 — Generic Declarative AST Matcher and Rule Compiler Report

**Final Verdict:** **PASS**

---

## 1. Executive Summary

ENGINE-003 corrected all six ENGINE-002 preflight defects and implemented the generic, stateless, deterministic v0.2 rule compiler, eight-operator evaluator, runtime budget tracker, file-eligibility resolver, and shared AST matcher inside `packages/npm-package/src/knowledge/`:

- **Preflight Corrections (A–F):** Replaced prototype-sensitive operator map lookup, eliminated unsafe `String(...)` coercion on untrusted objects, aligned JSON Schema string length checks with Unicode code points, fixed 1024-char numeric token truncation, added non-blocking `statSync` + `O_NONBLOCK` file opening, and hardened limit overrides, runtime registry immutability, and diagnostic bounds.
- **Compiler & 8 Operators:** Implemented `compileRulePack` and `compilePredicate` covering `kind`, `eq`, `neq`, `all`, `any`, `at`, `count`, and v0.2 ordered `duplicates` projections (`typed` and ECMAScript `String(number)` `property-string`) with zero `eval`, zero code generation, zero rule-ID branches, and zero cross-file mutable state.
- **Verification:** `npm run build -w @anti-slop/npm-package` exits `0`; `npm test -w @anti-slop/npm-package` passes **12/12 test files (101/101 tests)** including 31/31 v0.2 synthetic fixtures, 31/31 fresh SWC source fixtures, 94/94 saved AST replay + fresh SWC replay cases, 5 brand-new JSON-only extensible rules, and adversarial budget/cycle/depth/span tests. Production CLI detection, scoring, and `analyzeSource` remain completely unchanged.

---

## 2. ENGINE-002 Preflight Defects and Corrections

| Defect | Root Cause in ENGINE-002 | Correction Implemented | Verification |
|---|---|---|---|
| **A. Prototype-sensitive operator lookup** | `PREDICATE_ALLOWED_KEYS[op]` allowed inherited `Object.prototype` keys (`constructor`, `__proto__`, `toString`, `hasOwnProperty`) to match truthily and throw. | Replaced plain object with `ReadonlyMap<string, ReadonlySet<string>>` (`PREDICATE_ALLOWED_KEYS.get(op)`). | Tested all 4 keys via both `validateRulePack` and `loadRulePack` -> `KNOWLEDGE_UNKNOWN_OPERATOR`. |
| **B. Unsafe diagnostic value coercion** | `String(untrusted)` threw `TypeError` on `{"toString": null, "valueOf": null}`. | Added `formatUntrustedValue(value)` in `src/knowledge/diagnostics.ts` using `typeof` inspection without invoking `.toString()`/`.valueOf()`. Replaced all untrusted interpolations in `validator.ts`. | Tested `{"toString": null, "valueOf": null}` across `category`, `severity`, `migration`, `languages`, `schemaVersion`, `packVersion`, `astDialect`, `activation`, and `op`. |
| **C. JSON string length semantics** | `value.length` counted UTF-16 code units instead of Unicode code points, rejecting 300 astral emoji (`600` UTF-16 units) against `maxLength: 512`. | Added `countUnicodeCodePoints(value)` in `validator.ts` and applied it in `validateScalar` and `validateNonEmptyString`. | Verified 300 & 512 astral emoji pass, 513 fail; 512 BMP/ASCII pass, 513 fail. |
| **D. JSON numeric token parsing** | `scanJsonNumber` used a 1024-char preliminary slice, truncating `'0.' + '0'.repeat(1021) + 'e0'` mid-exponent. | Replaced regex slicing with bounded character-by-character RFC 8259 numeric scanning across the full pack text (`<= 1 MiB`), followed by `JSON.parse` and `Number.isFinite`. | Verified `0.${'0'.repeat(1021)}e0`, `1.${'2'.repeat(1500)}e-5`, `-0`, `1e-308`, `1e308` pass; `1e309`, `-1e500`, `01`, `1.`, `1e`, `+1`, `.5` fail. |
| **E. Blocking file opening** | `loadRulePack` called `fs.openSync` before verifying regular-file status, blocking on POSIX FIFOs. | Added `fs.statSync(filePath)` regular-file + size pre-check prior to `fs.openSync(filePath, O_RDONLY \| O_NONBLOCK)` (where `O_NONBLOCK` is available) and retained `fs.fstatSync(fd)` post-open verification. | Verified via `statSync` mock ensuring `openSync` is not called for non-regular files; Linux `mkfifo` assertion included conditionally (`process.platform !== 'win32'`). |
| **F. Resource-limit hardening** | Custom `limits` could exceed v0.2 ceilings; `ReadonlySet` could be mutated in JS; unbounded diagnostic accumulation. | Added `resolveValidationLimits` rejecting non-integers, `<= 0`, or values above `DEFAULT_VALIDATION_LIMITS` (`RangeError`); wrapped exported registries via `createImmutableSet`; capped diagnostics at `MAX_DIAGNOSTICS_PER_PACK = 200` with `hasErrors` atomic flag; documented JSON-data-only trust boundary on `validateRulePack`. | Verified limit ceiling enforcement, frozen sets without `.add`, and bounded diagnostics on 100-rule malformed packs. |

---

## 3. Compiler and Matcher Architecture

Extended `packages/npm-package/src/knowledge/` cleanly without coupling to `src/rules/`, `src/workers/`, or `src/index.ts`:

```text
packages/npm-package/src/knowledge/
  types.ts               # v0.2 RulePack, RulePredicate, diagnostics contracts
  limits.ts              # Validated resource limits, immutable registries, 165-kind SWC inventory
  diagnostics.ts         # Structured RuleDiagnostic & safe formatUntrustedValue
  loader.ts              # Non-blocking <=1 MiB file loader & iterative RFC 8259 JSON parser
  validator.ts           # Atomic schema, semantic, complexity & SWC kind validator
  eligibility.ts         # Extension -> language mapping & excludeDeclarationFiles handling
  evaluation-budget.ts   # Per-rule/per-pack ops, array, paren-unwrap & traversal budgets
  compiler.ts            # Stateless predicate/pack compiler indexed by entryKind
  matcher.ts             # Single-pass shared AST evaluator, findings & suppression separation
  index.ts               # Knowledge-module barrel exports
```

---

## 4. Operator Implementation and Semantics

Implemented in `src/knowledge/compiler.ts` strictly matching `OPERATOR-SPEC.md` (v0.2.0):

- **`kind`**: Verifies `isAstNode(value)` (non-null, non-array object with own non-empty string `type`) and `value.type === expectedKind`.
- **`eq` / `neq`**: Typed finite scalar equality (`null`, `boolean`, finite `number`, `string`). `1 === 1.0`, `1 !== "1"`, `true !== 1`. `MISSING_VALUE`, `NaN`, `Infinity`, and non-scalars never match either operator; explicit `null` matches `eq(null)` and `neq(1)`.
- **`all` / `any`**: Left-to-right short-circuit evaluation over compiled child predicates.
- **`at`**: Own-property-only path resolution (`Object.prototype.hasOwnProperty.call`), skipping arrays/primitives/inherited properties and rejecting forbidden segments. Supports `unwrapParens: true` following `ParenthesisExpression.expression` up to `32` wrappers.
- **`count`**: Own-property array path resolution; missing/non-array returns `false` (even for `eq 0`). Evaluates `where` over every array item (including explicit `null` sparse holes) and checks `eq`, `gte`, `lte`.
- **`duplicates`**: Own-property array path resolution, optional outer `where` filtering, ordered evaluation of `projections` (`where?`, `parts[]` 1–4). First projection yielding a complete scalar tuple wins; items with no complete projection are skipped. Supports `unwrapParens` before each path segment and after the final segment with a shared `32`-wrapper total limit per projection part. Normalizes `typed` scalars and `property-string` (`string` or finite `number` via ECMAScript `String(number)`), storing tuples in a collision-free `ScalarTupleTrie` (`Map` keyed by type tag then value, with `LEAF_MARKER` for tuple length isolation).

---

## 5. Runtime Budget Accounting (`src/knowledge/evaluation-budget.ts`)

| Budget / Limit | Ceiling | Enforcement Point | Incomplete Reason |
|---|---|---|---|
| Operations per rule per file | `100,000` | `EvaluationBudgetTracker.chargeOps` (accumulated per `ruleId` across the file) | `RULE_OPERATION_BUDGET_EXCEEDED` |
| Operations per pack per file | `2,000,000` | `EvaluationBudgetTracker.chargeOps` | `PACK_OPERATION_BUDGET_EXCEEDED` |
| Array entries scanned | `100,000` | `EvaluationBudgetTracker.checkArrayLength` in `count` & `duplicates` | `ARRAY_LIMIT_EXCEEDED` |
| Parenthesis unwraps | `32` | `unwrapParenthesesWithRemaining` (per `at` or total per `duplicates` projection part) | `PAREN_UNWRAP_LIMIT_EXCEEDED` |
| Traversal depth | `10,000` (configurable <= `10,000`) | `visitAstWithContext` `onMaxDepthExceeded` | `AST_DEPTH_EXCEEDED` |
| Cyclic AST references | `0` cycles allowed | `visitAstWithContext` `onCycleDetected` | `AST_CYCLE_DETECTED` |
| Anchor span validity | Valid UTF-8/BOM span | `trySpanToSourceLocation` on match | `INVALID_ANCHOR_SPAN` |

Each rule dispatch, predicate evaluation, own-property path step, parenthesis unwrap, and scanned array item charges `1` operation. On any `BudgetExhaustedError` or unexpected error, `evaluateCompiledRulePack` **discards all partial findings** (`findings: []`, `suppressedFindings: []`), sets `complete: false`, and records `incompleteReason` + `diagnostics`.

---

## 6. File Eligibility Behavior (`src/knowledge/eligibility.ts`)

- Case-insensitive extension mapping: `.js/.mjs/.cjs` -> `'js'`, `.jsx` -> `'jsx'`, `.ts/.mts/.cts` -> `'ts'`, `.tsx` -> `'tsx'`; all other extensions return `null` (ineligible).
- Filters rules by `rule.languages` and skips rules with `excludeDeclarationFiles: true` on `.d.ts`, `.d.mts`, and `.d.cts` (case-insensitive).
- Global CLI discovery and `src/ast/parser.ts` were not modified.

---

## 7. Traversal and Source-Location Safety

- `matcher.ts` reuses `visitAstWithContext` (`src/ast/visitor.ts`) in a single primary traversal, indexing eligible rules by `entryKind` (`Map<string, readonly CompiledRule[]>`) and preserving legacy `visitAst` parent semantics untouched.
- Added `onCycleDetected?: (node, depth) => void` to `VisitAstOptions` in `src/ast/visitor.ts` (zero impact on existing callers).
- Findings use `trySpanToSourceLocation` preserving UTF-16 coordinates and BOM compensation, emit no `fix`, and separate inline `// antislop-ignore` matches into `suppressedFindings`.
- **ENGINE-004 Integration Requirement:** ENGINE-004 must consume `ExperimentalEvaluationResult` through a dedicated shadow/opt-in channel excluded from production Slop Index scoring and quality gates until promotion, and surface `complete === false` / `diagnostics` explicitly rather than reporting incomplete scans as clean.

---

## 8. Saved AST Replay Results (`swc-replay-fixtures.json`)

- **94/94** saved AST cases replayed cleanly (`expectedSourceFindings` matched `100%`, `parseError === null` on all 94 records).

---

## 9. Fresh SWC Fixture Results (`fixtures.json` & `swc-replay-fixtures.json`)

- **`v0.2/fixtures.json` synthetic anchors:** **31/31** matched `expectedAnchorMatch`.
- **`v0.2/fixtures.json` fresh SWC source parses:** **31/31** parsed without error, completed (`complete: true`, `diagnostics: []`), and matched `expectedSourceFindings` with valid non-fabricated spans.
- **`v0.2/swc-replay-fixtures.json` fresh SWC source parses:** **94/94** parsed without error and matched `expectedSourceFindings`.
- **Targeted edge cases verified against fresh `@swc/core@1.16.2` parses:** parenthesized switch cases (`case (1):`), boolean switch cases, number vs string switch cases, numeric/string-equivalent object keys (`{1: "a", "1": "b"}`), shorthand duplicates (`{a, a}`, `{a, a: 2}`), getter/setter exclusions, JSX spreads vs duplicate explicit props, sparse arrays vs destructuring, `.d.ts`/`.d.mts`/`.D.CTS` exclusion on `TS-001`, definite assignment (`prop!: string`) vs `TsNonNullExpression`, BOM + astral emoji UTF-16 coordinates (`line: 2, column: 26..35` slicing `debugger;`), and `LOGIC-002` comment-only catch match (`1`).

---

## 10. Extensibility Demonstration (Task I)

Created 5 test-only JSON rules (`LOGIC-091` empty `IfStatement`, `LOGIC-092` `ForStatement` missing `test`, `REACT-091` `JSXOpeningElement` spread count, `SECURITY-091` `new Function()`, `TS-091` duplicate numeric `TsEnumDeclaration` member values) using only the existing 8 operators. Loaded, validated, compiled, and executed against positive and negative `.tsx` sources with zero matcher code changes (`5/5` expected hits on positive, `0` on negative).

---

## 11. Adversarial and Regression Test Results

- **Runtime:** Windows, Node `v26.12.1`, `@swc/core@1.16.2`, `typescript@5.9.3`, `vitest@1.6.1`.
- **`npm run build -w @anti-slop/npm-package`:** **PASS** (exit `0`, 0 errors).
- **`npm test -w @anti-slop/npm-package`:** **PASS** (`3.68s`) — **12/12 test files, 101/101 tests passed**:
  - `tests/reporter.test.ts`: 5/5
  - `tests/file-types.test.ts`: 4/4
  - `tests/workers.test.ts`: 5/5
  - `tests/rules.test.ts`: 13/13
  - `tests/discovery.test.ts`: 5/5
  - `tests/visitor-and-spans.test.ts`: 17/17
  - `tests/knowledge.test.ts`: 20/20 (14 prior + 6 ENGINE-003 preflight defect tests)
  - `tests/matcher.test.ts`: 10/10 (new operator, budget, cycle, depth, span, determinism tests)
  - `tests/v02-fixtures-and-extensibility.test.ts`: 5/5 (new v0.2 fixtures, 94 replay+fresh cases, edge cases, 5 extensible rules)
  - `tests/advanced-engine.test.ts`: 7/7
  - `tests/git-diff-paths.test.ts`: 7/7
  - `tests/pr-and-architecture.test.ts`: 3/3
- **ENGINE-001 v0.1 Probe Replay (`probe.mjs`):** **31/31** parity matches.
- **Rule-kit checksum verification:** `v0.1` (`10/10` files, `0` mismatches), `v0.2` (`12/12` files, `0` mismatches).

---

## 12. Example Experimental Findings (`slop-sample.ts`)

```json
[
  {
    "id": "85c344db-b438-44db-aed1-cd27cb8f1d13",
    "ruleId": "TS-001",
    "category": "logic",
    "severity": "info",
    "source": "ast",
    "message": "Explicit any weakens type checking.",
    "explanation": "An explicit any opts out of static checking for values flowing through that type.",
    "location": { "file": "packages/npm-package/tests/fixtures/slop-sample.ts", "line": 4, "column": 36, "endLine": 4, "endColumn": 39 },
    "remediationSuggestion": "Use a specific type, generic constraint, or unknown with narrowing when appropriate."
  },
  {
    "id": "96d17207-62ed-4dc8-86b0-cd0b5b6cf3b7",
    "ruleId": "LOGIC-001",
    "category": "logic",
    "severity": "warning",
    "source": "ast",
    "message": "Nested conditional expression.",
    "explanation": "Nested ternaries can obscure branch behavior.",
    "location": { "file": "packages/npm-package/tests/fixtures/slop-sample.ts", "line": 10, "column": 22, "endLine": 14, "endColumn": 21 },
    "remediationSuggestion": "Consider naming intermediate conditions or using explicit control flow."
  }
]
```

*(Note: sample snippet IDs above come from `evaluateCompiledRulePack` on `slop-sample.ts`; each finding generates a fresh UUID per run.)*

---

## 13. Files Created and Modified

### Created inside `packages/npm-package/`
- [evaluation-budget.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/evaluation-budget.ts)
- [eligibility.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/eligibility.ts)
- [compiler.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/compiler.ts)
- [matcher.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/matcher.ts)
- [matcher.test.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/tests/matcher.test.ts)
- [v02-fixtures-and-extensibility.test.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/tests/v02-fixtures-and-extensibility.test.ts)
- [ENGINE-003-REPORT.md](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/research/ENGINE-003-REPORT.md)

### Modified inside `packages/npm-package/`
- [diagnostics.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/diagnostics.ts) (added `formatUntrustedValue`)
- [limits.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/limits.ts) (added `resolveValidationLimits`, `MAX_DIAGNOSTICS_PER_PACK`, `createImmutableSet`)
- [loader.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/loader.ts) (non-blocking `statSync` + `O_NONBLOCK` open, full char-by-char numeric scanner)
- [validator.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/validator.ts) (`ReadonlyMap` operator lookup, safe coercion, Unicode code-point string lengths, bounded diagnostics, trust-boundary JSDoc)
- [index.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/index.ts) (barrel exports for compiler, matcher, eligibility, and runtime budgets)
- [visitor.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/ast/visitor.ts) (added optional `onCycleDetected` hook to `VisitAstOptions`)
- [knowledge.test.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/tests/knowledge.test.ts) (added 6 preflight regression tests)

---

## 14. Exact Reproduction Commands

```powershell
npm run build -w @anti-slop/npm-package
npm test -w @anti-slop/npm-package
node "packages\npm-package\research\engine-001\probe.mjs"
```

---

## 15. Preliminary Execution Measurements

Measured on `tests/fixtures/slop-sample.ts` (30 lines, 68 visited AST nodes, 9 eligible rules in `v0.2/poc-10.json`) under Windows Node `v26.12.1` (preliminary single-file micro-timing only, **not** a repository-scale benchmark):

- `loadRulePack(poc-10.json)`: `6.355 ms`
- `compileRulePack(pack)`: `0.761 ms`
- Cold `evaluateCompiledRulePack`: `6.739 ms` (`findings: 4`, `packOperationsUsed: 67`)
- Warm average over 100 iterations: `0.079 ms` per evaluation

---

## 16. Remaining Limitations

- **Platform coverage:** Executed locally on Windows Node `v26.12.1` only; Linux/macOS `mkfifo` non-blocking open and multi-LTS Node versions remain to be executed in POSIX CI (only mocked `statSync` ran on Windows for FIFO simulation).
- **Deferred scope (ENGINE-004+):** Worker thread pool integration, CLI `--shadow` flags, comment/trivia inspection for `LOGIC-002`, and full warm/cold repository benchmarking vs legacy rules.

---

## 17. Final Verdict

**PASS** — All ENGINE-002 preflight defects are resolved and verified, and the generic declarative compiler and eight-operator matcher satisfy all ENGINE-003 acceptance criteria. Stopping here pending architectural approval before proceeding to ENGINE-004.
