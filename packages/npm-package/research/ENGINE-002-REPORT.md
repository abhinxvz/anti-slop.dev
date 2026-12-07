# ENGINE-002 — Declarative Knowledge Base Loader and Strict Validation Report

**Final Verdict:** **PASS**

---

## 1. Executive Summary

ENGINE-002 completed the preflight UTF-8/UTF-16 source-range safety hardening and implemented the isolated `src/knowledge/` loader and strict validator module for the v0.2 declarative rule-pack contract (`packages/npm-package/research/antislop-rule-kit-v0.2/`):

- **Preflight Span Safety:** `src/ast/visitor.ts` now rejects byte offsets pointing inside multibyte UTF-8 characters across `validateSwcSpan`, `try*` helpers, and offset converters; `src/fixer/autofix.ts` rejects edits whose `start` or `end` splits a valid UTF-16 surrogate pair while preserving valid zero-width edits, lone surrogates, and overlap resolution.
- **Knowledge Module (`src/knowledge/`):** Implemented strict TypeScript contracts, centralized validation limits, structured diagnostics, an iterative RFC 8259 JSON parser (`parseRulePackJson`) detecting duplicate/escaped keys and numeric overflow, a bounded file loader (`loadRulePack`), and an atomic schema + semantic validator (`validateRulePack`) enforcing the v0.2 contract and a 165-kind SWC AST node inventory.
- **Zero Production Activation:** No AST predicate evaluator was implemented, no experimental rules were activated, and existing CLI detection, scoring, workers, and reporting remain untouched.
- **Verification:** `npm run build -w @anti-slop/npm-package` exits `0`; `npm test -w @anti-slop/npm-package` passes **10/10 test files (80/80 tests)**; ENGINE-001 probe replays **31/31** fixtures accurately; both v0.1 (`10/10`) and v0.2 (`12/12`) kit manifests verify with `0` SHA-256 mismatches.

---

## 2. Preflight Source-Range Safety Corrections

### UTF-8 Character Boundary Validation (`src/ast/visitor.ts`)
- Added `isUtf8ContinuationByte(lineMap, byteOffset)` checking `(lineMap.buffer[byteOffset] & 0xc0) === 0x80` when `0 <= byteOffset < lineMap.buffer.length`.
- Updated `validateSwcSpan(span, lineMap)` to verify both `start` and `end` (after single-BOM adjustment) land on valid UTF-8 character start boundaries or EOF (`byteOffset === lineMap.buffer.length`), returning `{ status: 'invalid', reason }` without throwing.
- Updated `swcOffsetToBufferByteOffset` to throw `RangeError` when an offset lands on a UTF-8 continuation byte; safe helpers (`trySwcSpanToCharRange`, `tryGetStatementRemovalRange`, `trySpanToSourceLocation`) return `null` cleanly.

### UTF-16 Surrogate-Pair Boundary Protection (`src/fixer/autofix.ts`)
- Added `splitsSurrogatePair(source, index)` checking whether `index > 0 && index < source.length` has a high surrogate (`0xD800..0xDBFF`) at `index - 1` and a low surrogate (`0xDC00..0xDFFF`) at `index`.
- Updated `applyEditsToSource` edit filtering to reject any edit whose `start` or `end` splits a valid surrogate pair (including zero-width edits inside a pair), before sorting and overlap filtering so rejected edits never block valid overlapping edits.

### Remaining Concerns Documented for Later Integration Testing
- **Windows case-sensitive directories / NTFS per-directory case sensitivity:** `src/analysis/git-diff.ts` assumes default Windows case-insensitivity when exact `changedFiles` lookup misses on `win32`; directories configured with NTFS per-directory case sensitivity (`fsutil file setCaseSensitiveInfo`) are not specifically detected and should be tested during integration if needed.
- **Traversal and predicate runtime budgets:** `visitAstWithContext` supports optional `maxDepth`, while per-rule/per-file predicate operation budgets (`100,000` ops/rule, `2,000,000` ops/pack, `100,000` array entries, `32` paren unwrap levels) belong to ENGINE-003 runtime execution and must be tested under adversarial AST inputs during integration.

---

## 3. Internal Knowledge Module Architecture

Created under `packages/npm-package/src/knowledge/` (matching the proposed 6-file layout, completely decoupled from `src/rules/`, `src/workers/`, `src/reporter/`, and `src/index.ts`):

```text
packages/npm-package/src/knowledge/
  types.ts        # Strict TypeScript interfaces & discriminated union RulePredicate
  limits.ts       # Centralized ValidationLimits, patterns, forbidden segments, SWC inventory
  diagnostics.ts  # Structured RuleDiagnostic constructors and packPath attribution
  loader.ts       # Bounded file I/O (<=1 MiB), strict UTF-8 decode, iterative JSON parser
  validator.ts    # Atomic v0.2 schema, semantic, complexity, and AST-kind validator
  index.ts        # Internal barrel exports for ENGINE-003 compilation & worker startup
```

---

## 4. TypeScript Contracts and Public/Internal API Decisions

- **Preserved shared types:** `RuleDefinition.category` and `RuleDefinition.severity` reuse `SlopCategory` and `SlopSeverity` directly from `@anti-slop/shared`.
- **Discriminated predicate union (`RulePredicate`):** Models all 8 v0.2 operators (`kind`, `eq`, `neq`, `all`, `any`, `at`, `count`, `duplicates`), using v0.2 ordered `DuplicateProjection[]` (`where?`, `parts: ProjectionPart[]` with `path`, `unwrapParens?`, `normalize: 'typed' | 'property-string'`) instead of obsolete v0.1 `keyPaths`.
- **Untrusted input boundaries:** `validateRulePack(input: unknown, options?)` accepts `unknown` without unsafe casts.
- **Internal API signatures:**
  - `parseRulePackJson(text: string, options?: ParseRulePackJsonOptions): JsonParseResult`
  - `validateRulePack(input: unknown, options?: ValidateRulePackOptions): ValidationResult<RulePack>`
  - `loadRulePack(filePath: string, limits?: ValidationLimits): ValidationResult<RulePack>`
- **Immutability:** Validated `RulePack`, `rules`, predicates, projections, and arrays are recursively frozen via `Object.freeze`, preventing accidental mutation after validation or across future worker initialization.

---

## 5. Loader Behavior (`src/knowledge/loader.ts`)

1. **Bounded File Read (`loadRulePack`):**
   - Rejects empty/whitespace paths (`KNOWLEDGE_FILE_UNREADABLE`) and missing files (`KNOWLEDGE_FILE_NOT_FOUND`).
   - Opens file descriptor and calls `fs.fstatSync(fd)` to reject non-regular files and files exceeding `1 MiB` (`1,048,576` bytes) **before** allocating or reading the complete file.
   - Reads in bounded chunks up to `maxPackBytes + 1` bytes so concurrent file growth cannot exceed the 1 MiB budget.
2. **Strict UTF-8 & Consistent BOM Policy:**
   - Decodes raw bytes with `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`, rejecting malformed UTF-8 sequences with `KNOWLEDGE_INVALID_UTF8`.
   - Enforces a **strict no-BOM policy** in both `loadRulePack` and `parseRulePackJson`: leading `\uFEFF` (`0xEF 0xBB 0xBF`) is rejected with `KNOWLEDGE_INVALID_JSON` (`"UTF-8 BOM is not permitted in rule-pack JSON."`), matching RFC 8259 §8.1, `JSON.parse`, and `validate.py`.
3. **Iterative Bounded JSON Parser (`parseRulePackJson`):**
   - Checks `Buffer.byteLength(text, 'utf8') <= maxPackBytes` up front.
   - Iteratively parses RFC 8259 JSON without recursion, tracking JSON paths (`$.rules[0].match`) and rejecting nesting depth `> 64` (`KNOWLEDGE_JSON_DEPTH_EXCEEDED`).
   - Decodes string tokens via `JSON.parse` on validated string slices and detects duplicate object keys using a per-object `Set<string>`, catching equivalent escaped keys (e.g., `"schemaVersion"` vs `"\u0073chemaVersion"` and `"🚀"` vs `"\uD83D\uDE80"`).
   - Validates number grammar and checks `!Number.isFinite(num)` to catch numeric overflow (`1e309`, `-1e500` -> `KNOWLEDGE_NONFINITE_NUMBER`).
   - Defines object properties with `Object.defineProperty` so `"__proto__"` keys cannot mutate `Object.prototype`.
   - Performs zero `eval`, zero dynamic imports, zero network calls, zero shell execution, and zero repository auto-discovery.

---

## 6. Schema Validation Coverage (`src/knowledge/validator.ts`)

Matches `research/antislop-rule-kit-v0.2/rule-pack.schema.json` atomically (rejecting the entire pack on any diagnostic):

- **Root:** Plain object check, required keys (`schemaVersion`, `packId`, `packVersion`, `astDialect`, `activation`, `rules`), `additionalProperties: false`, exact constants (`schemaVersion: "0.2.0"`, `packVersion: "0.2.0"`, `astDialect: "swc-core-1.x-raw"`, `activation: "shadow-only"`), `packId` regex `^[a-z][a-z0-9-]{2,79}$`, `rules` length `1..200`.
- **Rule:** All 17 required keys + optional `excludeDeclarationFiles` (`boolean`), `additionalProperties: false`, `id` regex + pack-wide uniqueness, `name` regex, `category` / `severity` / `migration` enums, `languages` (`1..4` unique from `js|jsx|ts|tsx`), `entryKind` pattern + SWC inventory check, `requires: ["ast"]` exact, `status: "experimental"`, `defaultEnabled: false`, `autofix: false`, string length bounds (`message` `1..512`, `explanation` `1..1500`, `remediationSuggestion` `1..1500`), `limitations` (`1..12` strings `1..1000`), `references` (`1..12` unique strings `1..500`).
- **Predicates & Projections:** Exact per-operator allowed/required properties (`kind`, `eq`, `neq`, `all`, `any`, `at`, `count`, `duplicates`), scalar checks (string `<= 512`, finite number, boolean, null), `count.compare` enum and integer `0..100000`, `duplicates.projections` (`1..8` objects with optional `where` and `1..4` `parts`), `parts` (`path`, `normalize: 'typed' | 'property-string'`, optional `unwrapParens`).

---

## 7. Semantic Validation and Resource Limits (`src/knowledge/limits.ts`)

All resource limits are centralized in `DEFAULT_VALIDATION_LIMITS`:

| Constraint | Enforced Limit | Diagnostic Code on Violation |
|---|---|---|
| Pack size | `1,048,576` bytes (1 MiB) | `KNOWLEDGE_PACK_TOO_LARGE` |
| JSON nesting depth | `64` | `KNOWLEDGE_JSON_DEPTH_EXCEEDED` |
| Rules per pack | `200` | `KNOWLEDGE_RULE_COUNT_EXCEEDED` |
| Predicate depth | `16` | `KNOWLEDGE_PREDICATE_DEPTH_EXCEEDED` |
| Predicate nodes per rule | `128` (including `count.where`, `duplicates.where`, `projections[].where`) | `KNOWLEDGE_PREDICATE_COMPLEXITY_EXCEEDED` |
| Property path depth | `8` | `KNOWLEDGE_PATH_DEPTH_EXCEEDED` |
| Boolean group size (`all`/`any`) | `32` | `KNOWLEDGE_GROUP_SIZE_EXCEEDED` |
| Duplicate projections | `8` | `KNOWLEDGE_INVALID_PROJECTION` |
| Parts per projection | `4` | `KNOWLEDGE_INVALID_PROJECTION` |
| Forbidden path segments | `__proto__`, `constructor`, `prototype`, `span`, `ctxt` | `KNOWLEDGE_FORBIDDEN_PATH` |
| Path segment syntax | `^[A-Za-z][A-Za-z0-9_]{0,63}$` | `KNOWLEDGE_INVALID_VALUE` |

---

## 8. SWC Node-Kind Inventory Provenance

`SWC_NODE_KIND_INVENTORY` (`165` concrete AST node kinds in `src/knowledge/limits.ts`) is derived from installed parser packages:

1. **162 concrete AST node `type` literals** extracted from `node_modules/@swc/types/index.d.ts` (`@swc/types@0.1.28`), excluding the 6 non-AST `ModuleConfig` target values (`amd`, `commonjs`, `es6`, `nodenext`, `systemjs`, `umd`).
2. **3 concrete AST node types** verified directly at runtime with `@swc/core@1.16.2` (`parseSync`) that `@swc/types@0.1.28` omits or aliases: `FunctionBody` (method/accessor bodies), `UsingDeclaration` (`using x = y;`), and `AutoAccessor` (`class C { accessor x = 1; }`).

**Limitation:** `@swc/types` TypeScript definitions can lag behind `@swc/core`'s Rust parser; upgrading `@swc/core` in future releases to support newer ECMAScript/TypeScript syntax nodes requires updating `SWC_NODE_KIND_INVENTORY` alongside `SWC_NODE_KIND_INVENTORY_META`.

---

## 9. Diagnostic Examples

Every `RuleDiagnostic` includes `code`, `message`, `path`, and (when identifiable) `ruleId` and `packPath`:

```json
{
  "code": "KNOWLEDGE_DUPLICATE_JSON_KEY",
  "message": "Duplicate JSON object key \"schemaVersion\" at $.schemaVersion",
  "path": "$.schemaVersion"
}
```
```json
{
  "code": "KNOWLEDGE_FORBIDDEN_PATH",
  "message": "Forbidden path segment \"constructor\" at $.rules[0].match.path[0].",
  "path": "$.rules[0].match.path[0]",
  "ruleId": "LOGIC-099"
}
```
```json
{
  "code": "KNOWLEDGE_INVALID_AST_KIND",
  "message": "Unknown SWC AST node kind \"IdentifierName\" for swc-core-1.x-raw at $.rules[0].entryKind.",
  "path": "$.rules[0].entryKind",
  "ruleId": "LOGIC-099"
}
```

---

## 10. Valid and Invalid Pack Test Results

Verified in `tests/knowledge.test.ts` (**14/14 passed**, `346ms`):
- Loads and validates `research/antislop-rule-kit-v0.2/poc-10.json` (all 10 rules, immutable frozen structures, `TS-001.excludeDeclarationFiles === true`).
- Validates all 8 operators (`kind`, `eq`, `neq`, `all`, `any`, `at`, `count`, `duplicates`) and ordered `projections`.
- Validates exact boundary inputs: 200 rules, predicate depth 16, predicate complexity 128, path depth 8, boolean group size 32, 8 projections x 4 parts, `count.value = 100000`.
- Rejects missing/unreadable files, `> 1 MiB` packs, invalid UTF-8, UTF-8 BOM (consistent between `loadRulePack` and `parseRulePackJson`), duplicate and Unicode-escaped JSON keys, numeric overflow (`1e309`, `-1e500`), malformed JSON, JSON depth `> 64`, missing/unknown properties, unsupported versions/dialects/activation/capabilities, `defaultEnabled: true`, `autofix: true`, non-experimental status, unknown operators, invalid SWC AST kinds, duplicate rule IDs, empty/oversized `rules`, forbidden paths (`__proto__`, `constructor`, `prototype`, `span`, `ctxt`), obsolete `keyPaths`, predicate depth `> 16`, predicate complexity `> 128` via `projection.where`, and group size `> 32`.
- Extensibility test confirms arbitrary new rule IDs (`ARCH-042`, `TAILWIND-077`) and non-POC SWC kinds (`WithStatement`, `UsingDeclaration`) validate cleanly with zero rule-ID-specific branches.

---

## 11. Existing CLI Regression Results

- **Runtime Environment:** Windows, Node `v26.12.1`, `@swc/core@1.16.2`, `typescript@5.9.3`, `vitest@1.6.1`.
- **`npm run build -w @anti-slop/npm-package` (`tsc`):** **PASS** (exit `0`, zero errors).
- **`npm test -w @anti-slop/npm-package` (`vitest run`):** **PASS** (exit `0`, `21.36s`) — **10/10 test files, 80/80 tests passed**:
  - `tests/reporter.test.ts`: 5/5 passed
  - `tests/file-types.test.ts`: 4/4 passed
  - `tests/knowledge.test.ts`: 14/14 passed (new)
  - `tests/workers.test.ts`: 5/5 passed
  - `tests/rules.test.ts`: 13/13 passed
  - `tests/discovery.test.ts`: 5/5 passed
  - `tests/visitor-and-spans.test.ts`: 17/17 passed (15 from ENGINE-001B + 2 preflight UTF-8/UTF-16 tests)
  - `tests/advanced-engine.test.ts`: 7/7 passed
  - `tests/git-diff-paths.test.ts`: 7/7 passed
  - `tests/pr-and-architecture.test.ts`: 3/3 passed
- **ENGINE-001 Probe Replay (`node packages/npm-package/research/engine-001/probe.mjs`):** **PASS** (`29s`) — `31/31` v0.1 source fixtures match; BOM `parse3` slices `"debugger;"` (`charRange: 26..35`, `1:27..1:36`).
- **Rule Kit Integrity Check:** Verified SHA-256 checksums against `manifest.json`: `v0.1` (`10/10` files, `0` mismatches), `v0.2` (`12/12` files, `0` mismatches).

---

## 12. Files Created and Modified

### Created inside `packages/npm-package/`
- [types.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/types.ts)
- [limits.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/limits.ts)
- [diagnostics.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/diagnostics.ts)
- [loader.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/loader.ts)
- [validator.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/validator.ts)
- [index.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/knowledge/index.ts)
- [knowledge.test.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/tests/knowledge.test.ts)
- [ENGINE-002-REPORT.md](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/research/ENGINE-002-REPORT.md)

### Modified inside `packages/npm-package/`
- [visitor.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/ast/visitor.ts) (UTF-8 continuation-byte boundary checks in `validateSwcSpan` & `swcOffsetToBufferByteOffset`)
- [autofix.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/fixer/autofix.ts) (UTF-16 surrogate-pair split guard in `applyEditsToSource`)
- [visitor-and-spans.test.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/tests/visitor-and-spans.test.ts) (2 preflight UTF-8 & UTF-16 boundary tests)

---

## 13. Exact Reproduction Commands

From repository root (`c:\Users\Sahil Narang\Documents\Develop\anti-slop.dev`):

```powershell
# 1. Build and test npm-package
npm run build -w @anti-slop/npm-package
npm test -w @anti-slop/npm-package

# 2. Replay ENGINE-001 compatibility probe
node "packages\npm-package\research\engine-001\probe.mjs"
```

---

## 14. Packaging Recommendations

- Keep `packages/npm-package/research/` excluded from npm publishing (e.g., via `.npmignore` or `"files": ["dist", "rules", "README.md"]` in a future approved packaging task) so papers, `raw/` archives, Python scripts, and reports are never shipped to npm users.
- When shadow-pack runtime loading is introduced in ENGINE-003/integration:
  - Place shippable curated JSON rule packs in a dedicated runtime asset directory such as `packages/npm-package/rules/` (e.g., `rules/structural-v0.2.json`).
  - Copy JSON pack assets into `dist/rules/` during `npm run build` (since `tsc` only compiles `.ts` files) and resolve the pack path relative to `__dirname` from `dist/` (testing the compiled `dist/` resolution path after build, including worker threads).

---

## 15. Remaining Limitations and Blockers

- **No blockers** for ENGINE-003.
- **Tested runtime limitation:** Only Node `v26.12.1` on Windows was available in this local environment; other Node LTS versions and Linux/macOS CI runs remain to be tested in CI.
- **Intentionally deferred to ENGINE-003:** Predicate compilation, runtime AST matching, parenthesis/array/operation budget enforcement, `excludeDeclarationFiles` execution filtering, and opt-in shadow result reporting.

---

## 16. Git Diff Summary

`git diff --stat -- packages/npm-package/src`:

```text
 packages/npm-package/src/analysis/git-diff.ts | 128 +++++++-
 packages/npm-package/src/ast/visitor.ts       | 423 ++++++++++++++++++++++++--
 packages/npm-package/src/fixer/autofix.ts     |  18 +-
 packages/npm-package/src/rules/artifact.ts    |  38 ++-
 packages/npm-package/src/rules/logic.ts       |  20 +-
 packages/npm-package/src/rules/tailwind.ts    |   8 +-
 6 files changed, 567 insertions(+), 68 deletions(-)
```

Untracked new source & test files strictly inside `packages/npm-package/`: `src/knowledge/`, `tests/visitor-and-spans.test.ts`, `tests/git-diff-paths.test.ts`, `tests/knowledge.test.ts`, `research/`.

---

## 17. Final Verdict

**PASS** — Preflight span safety and the isolated v0.2 knowledge loader/validator meet all ENGINE-002 acceptance criteria. Stopping here pending architectural approval before proceeding to ENGINE-003.
