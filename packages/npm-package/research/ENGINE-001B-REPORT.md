# ENGINE-001B — Infrastructure Stabilization and Regression Testing Report

**Final Verdict:** **PASS**

---

## 1. Executive Summary

ENGINE-001B stabilized the `@anti-slop/npm-package` infrastructure ahead of generic declarative rule engine implementation:

- **Task A (Build Baseline):** With explicit user authorization, regenerated `@anti-slop/shared` build declarations (`npm run build -w @anti-slop/shared`), unblocking `npm run build -w @anti-slop/npm-package` (`tsc` exits `0`).
- **Task B (BOM & Unicode Span Mapping):** Fixed the 3-byte UTF-8 BOM (`\uFEFF`) offset mismatch in `src/ast/visitor.ts`, preserved original `source` text, prevented double BOM compensation, and replaced silent out-of-bounds offset clamping with explicit `RangeError` validation.
- **Task C (Hardened AST Traversal):** Replaced recursive traversal in `src/ast/visitor.ts` with an iterative, cycle-safe depth-first traversal using own-property non-empty string `type` checks (`isAstNode`), metadata skipping (`span`, `type`, `ctxt`), legacy `visitAst(ast, cb)` parent compatibility, and a contextual `visitAstWithContext` API exposing `rawParent`, `nearestTypedParent`, `depth`, and optional `maxDepth` pruning.
- **Task D (Safe Span Handling):** Added `validateSwcSpan`, `trySwcSpanToCharRange`, `tryGetStatementRemovalRange`, and `trySpanToSourceLocation`, and updated autofix-producing rules (`artifact.ts`, `logic.ts`, `tailwind.ts`) and `applyEditsToSource` (`autofix.ts`) so missing or invalid spans never fabricate locations or produce unsafe edits.
- **Task E (Windows Git Path Normalization):** Implemented cached `canonicalizePath` (using `fs.realpathSync.native` with missing-segment ancestor fallback) and `toRepoRelative` in `src/analysis/git-diff.ts`, resolving the Windows 8.3 short-path vs Git long-path mismatch while preserving case-sensitive behavior on POSIX systems and rejecting out-of-repo paths.
- **Task F (Verification):** All **9 test files (64/64 tests)** pass (42 original tests + 22 new regression tests), `tsc` builds with 0 errors, CLI JSON scan succeeds, and all **31/31** ENGINE-001 declarative fixtures replay with exact parity while BOM `parse3` now slices `debugger;` accurately.

---

## 2. Baseline Build and Test Status (Task A)

After receiving explicit user approval to run `npm run build -w @anti-slop/shared`:

| Step | Command | Result | Details |
|---|---|---|---|
| Shared build | `npm run build -w @anti-slop/shared` | **PASS (exit 0)** | Regenerated gitignored `packages/shared/dist/` declarations (`git status -s` showed zero tracked/untracked changes outside `packages/npm-package/`). |
| CLI build | `npm run build -w @anti-slop/npm-package` | **PASS (exit 0)** | `tsc` compiled cleanly with zero errors. |
| Baseline test run | `npm test -w @anti-slop/npm-package` | **41 passed, 1 failed (42 total)** | Duration `3.07s`; `6/7` test files passed; only `tests/pr-and-architecture.test.ts:97` failed due to Windows 8.3 short path vs Git long path. |

---

## 3. Root Causes of Each Infrastructure Problem

1. **Stale Shared Declarations (Task A):** `packages/shared/dist/` had not been rebuilt since `packages/shared/src/types/issue.ts` and `worker.ts` added `source`, `fix`, `introducedInDiff`, `'architecture'`, `CodebaseMetrics`, `MaintenanceImpact`, `QualityGateResult`, and related types.
2. **UTF-8 BOM Offset Shift & Silent Clamping (Tasks B & D):** `@swc/core@1.16.2` strips a single leading UTF-8 BOM (`\uFEFF`, 3 UTF-8 bytes) before computing 1-based byte spans, whereas `buildLineMap` encoded the full original `source` including `\uFEFF`. Every span on a BOM-prefixed file was shifted left by 3 bytes. In addition, `swcOffsetToCharIndex` silently clamped invalid/negative/`NaN`/out-of-bounds offsets via `Math.max(0, Math.min(...))`, risking corrupted autofix edits.
3. **Recursive / Prototype-Sensitive AST Traversal (Task C):** `walkNode` in `src/ast/visitor.ts` used `'type' in node` (prototype-sensitive, non-string-safe), did not skip `ctxt`, used unbounded recursion (vulnerable to stack overflow on deeply nested ASTs), and had no cycle guard.
4. **Missing Span Handling (Task D):** SWC nodes such as `KeyValueProperty` and `SpreadElement` do not carry a `.span` property. Callers had no reusable `validateSwcSpan` utility distinguishing `'missing'` from `'invalid'`, and autofix callers passed `span` directly without range validation.
5. **Windows 8.3 Short Path vs Git Long Path Mismatch (Task E):** On Windows, `os.tmpdir()` returns an 8.3 short path (`C:\Users\SAHILN~1\AppData\Local\Temp\...`), whereas `git rev-parse --show-toplevel` returns the expanded long path (`C:/Users/Sahil Narang/AppData/Local/Temp/...`). `fs.realpathSync` retains the 8.3 short alias on Windows, whereas `fs.realpathSync.native` expands it. Lexical `path.relative(repoRoot, abs)` therefore produced `../../../../../SAHILN~1/...` instead of `pr-added.ts`.

---

## 4. Changes Implemented

- **`packages/npm-package/src/ast/visitor.ts`**
  - Added `bomByteOffset?: number` on `LineMap` (set once in `buildLineMap` when `source.charCodeAt(0) === 0xfeff`, preserving original `lineMap.source`).
  - Added single-point BOM compensation inside `swcOffsetToBufferByteOffset` (avoiding double compensation) and threw `RangeError` on invalid/out-of-bounds offsets instead of silently clamping.
  - Added reusable span validation and safe conversion helpers: `SwcSpan`, `SpanValidationResult`, `validateSwcSpan`, `trySwcSpanToCharRange`, `tryGetStatementRemovalRange`, and `trySpanToSourceLocation`.
  - Added `isAstNode` (non-null, non-array object with own non-empty string `type`).
  - Replaced recursive `walkNode` with iterative `traverseAstIterative` using explicit `TraversalFrame` stack and active-ancestor `Set<object>` cycle protection, skipping `'span'`, `'type'`, and `'ctxt'`.
  - Preserved `visitAst(ast, callback)` legacy `parent` semantics while adding `visitAstWithContext(ast, callback, options?)` (`AstTraversalContext`, `VisitAstOptions`) for the future declarative engine.
- **`packages/npm-package/src/fixer/autofix.ts`**
  - Hardened `applyEditsToSource` edit filter with `Number.isSafeInteger(e.start) && Number.isSafeInteger(e.end)`.
- **`packages/npm-package/src/rules/artifact.ts`, `src/rules/logic.ts`, `src/rules/tailwind.ts`**
  - Switched autofix range computation to `tryGetStatementRemovalRange` and `trySwcSpanToCharRange` so invalid/missing spans omit `fix` instead of generating unsafe edits.
- **`packages/npm-package/src/analysis/git-diff.ts`**
  - Exported `canonicalizePath(targetPath, cache?)` using `fs.realpathSync.native` (with `fs.realpathSync` fallback) and upward ancestor resolution for deleted/nonexistent trailing segments.
  - Exported `toRepoRelative(issueFile, scanRoot, repoRoot, cache?)` returning normalized POSIX repo-relative paths or `null` for paths outside `repoRoot` (or `repoRoot` itself).
  - Updated `analyzeGitDiffAndAttribution` to canonicalize `repoRoot` and `tagDiffIssuesAndImpact` to use a per-call `Map<string, string>` path cache and `win32`-only case-insensitive lookup fallback (zero lowercasing on case-sensitive filesystems).
- **New Regression Tests**
  - `packages/npm-package/tests/visitor-and-spans.test.ts` (15 tests covering Tasks B, C, and D)
  - `packages/npm-package/tests/git-diff-paths.test.ts` (7 tests covering Task E)

---

## 5. Design Decisions and Compatibility Considerations

- **Preserving `visitAst` `parent` semantics:** Existing rules and analyzers (e.g., `computeCyclomaticComplexity`, `extractFunctionFingerprints`, `ARTIFACT-001`, `ARTIFACT-006`) expect `visitAst` to pass the immediate enclosing object (`rawParent`) even when it is an untyped wrapper. Rather than changing `visitAst` parent semantics silently, `visitAst` retains `rawParent` while `visitAstWithContext` exposes both `rawParent` and `nearestTypedParent`.
- **Single-point BOM adjustment:** `LineMap.buffer` and `LineMap.byteToChar` remain indexed in original `source` bytes/UTF-16 units; `bomByteOffset` is applied only when converting an SWC 1-based byte offset to a buffer byte index. Note that SWC strips only a single leading `\uFEFF` (empirically verified with `\uFEFF\uFEFFdebugger;`).
- **Strict span bounds vs silent clamping:** Direct calls to `swcOffsetToCharIndex`, `swcSpanToCharRange`, `getStatementRemovalRange`, and `offsetToLineColumn` throw `RangeError` on invalid spans/offsets, while `try*` wrappers return `null` so rule evaluation and autofix generation never fabricate locations or apply corrupted edits.
- **No blanket lowercasing in Git path matching:** POSIX filesystems retain exact case-sensitive matching. On Windows (`win32`), `fs.realpathSync.native` resolves disk casing and 8.3 short names for existing paths, and a lazy lowercase fallback map in `tagDiffIssuesAndImpact` applies only on `win32` when exact `changedFiles` lookup misses (e.g., deleted files).

---

## 6. Files Created and Modified

### Modified inside `packages/npm-package/`
- [visitor.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/ast/visitor.ts)
- [git-diff.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/analysis/git-diff.ts)
- [autofix.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/fixer/autofix.ts)
- [artifact.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/rules/artifact.ts)
- [logic.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/rules/logic.ts)
- [tailwind.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/src/rules/tailwind.ts)

### Created inside `packages/npm-package/`
- [visitor-and-spans.test.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/tests/visitor-and-spans.test.ts)
- [git-diff-paths.test.ts](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/tests/git-diff-paths.test.ts)
- [probe-replay-output.txt](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/research/engine-001b/probe-replay-output.txt)
- [ENGINE-001B-REPORT.md](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/research/ENGINE-001B-REPORT.md)

### Updated by Replay Probe / Authorized Shared Build
- [probe-results.json](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/research/engine-001/probe-results.json) (updated on replay of `probe.mjs`)
- `packages/shared/dist/` (gitignored generated build output authorized in Task A; zero source/config changes)
- `packages/npm-package/dist/` (gitignored compiled output from `npm run build -w @anti-slop/npm-package`)

---

## 7. Before-and-After BOM Range Evidence

Probe input (`parse3` in `probe.mjs`): `'\uFEFFconst a = "👨‍👩‍👧‍👦"; debugger;'` (`Buffer.byteLength = 51`, `DebuggerStatement.span = { start: 40, end: 49 }`)

| Metric | Before (ENGINE-001) | After (ENGINE-001B) |
|---|---|---|
| `charRange` | `{ start: 23, end: 32 }` | `{ start: 26, end: 35 }` |
| `locStart` -> `locEnd` | `1:24` -> `1:33` | `1:27` -> `1:36` |
| `source.slice(start, end)` | `"\"; debugg"` (shifted -3 bytes) | `"debugger;"` (exact) |
| Autofix on `"\uFEFFdebugger;"` | Corrupted slice / offset shift | Removes `"debugger;"`, preserves `"\uFEFF"` |

---

## 8. AST Traversal & Span Regression Results

Verified in `tests/visitor-and-spans.test.ts` (**15/15 passed**, `351ms`):
- Plain ASCII, leading BOM, BOM + multibyte Unicode + surrogate pairs + CRLF, non-double BOM compensation, sequential `parseSource` calls, and `RangeError` on invalid/out-of-bounds spans (7 tests).
- Untyped wrapper traversal (`ArrayExpression.elements`, `CallExpression.arguments`, `JSXExpressionContainer`, `GetterProperty`/`SetterProperty`, `TsTypeAnnotation`, `ConditionalExpression`), legacy `parent` preservation vs `visitAstWithContext` (`rawParent`, `nearestTypedParent`, `depth`), own string `type` enforcement + `span`/`ctxt` skipping, cyclic reference safety with shared leaf visitation, and iterative depth-15,000 traversal + `maxDepth` pruning (4 tests).
- Missing vs invalid span classification, `null` returns from safe helpers (`trySwcSpanToCharRange`, `tryGetStatementRemovalRange`, `trySpanToSourceLocation`), missing-span SWC nodes (`KeyValueProperty`, `SpreadElement`) preserving valid child traversal, and refusal to emit or apply invalid autofix edits (4 tests).

---

## 9. Windows Path Normalization Regression Results

Verified in `tests/git-diff-paths.test.ts` (**7/7 passed**, `7541ms`) and `tests/pr-and-architecture.test.ts` (**3/3 passed**, `8227ms`):
- Windows 8.3 short path (`os.tmpdir()`) vs Git expanded forward-slash long path resolves to `src/handler.ts`.
- Deleted/nonexistent paths under existing directories resolve without throwing.
- Outside-repository paths (`../outside/leak.ts`, sibling directories, different Windows drives, `.`) return `null` and `introducedInDiff: false`.
- Directory junctions / symlinks canonicalize consistently.
- Per-call `Map<string, string>` cache caps `fs.realpathSync.native` calls (`<= 4` calls for 50 issues in `tagDiffIssuesAndImpact`).
- Case sensitivity preserved on non-Windows platforms; Windows drive/case fallback handles deleted-file casing mismatches on `win32`.
- Original failing PR diff attribution test (`tests/pr-and-architecture.test.ts:97`) now passes completely.

---

## 10. Complete Build and Test Results

- **`npm run build -w @anti-slop/npm-package`**: **PASS** (exit code `0`, zero TypeScript errors).
- **`npm test -w @anti-slop/npm-package`**: **PASS** (exit code `0`)
  - **Test Files:** `9 passed (9)`
  - **Tests:** `64 passed (64)` (42 original + 22 new)
  - **Duration:** `25.63s`
  - Breakdown:
    - `tests/reporter.test.ts`: 5 passed (252ms)
    - `tests/file-types.test.ts`: 4 passed (7ms)
    - `tests/workers.test.ts`: 5 passed (1278ms)
    - `tests/rules.test.ts`: 13 passed (409ms)
    - `tests/discovery.test.ts`: 5 passed (364ms)
    - `tests/visitor-and-spans.test.ts`: 15 passed (351ms)
    - `tests/advanced-engine.test.ts`: 7 passed (1885ms)
    - `tests/git-diff-paths.test.ts`: 7 passed (7541ms)
    - `tests/pr-and-architecture.test.ts`: 3 passed (8227ms)
- **CLI Scan Smoke Verification:** `node "packages\npm-package\dist\cli.js" scan "packages\npm-package\tests\fixtures\slop-sample.ts" --format json` exited `0`, reporting `6` issues (`ARTIFACT-001` x3, `ARTIFACT-002` x1, `LOGIC-001` x1, `LOGIC-002` x1), `slopIndex: 30` (grade `C`), `fixable: 4`.

---

## 11. Original ENGINE-001 Fixture Replay Results

Re-executed `node "packages\npm-package\research\engine-001\probe.mjs"` against the newly compiled `dist/ast/parser.js` and `dist/ast/visitor.js` (evidence saved in [probe-replay-output.txt](file:///c:/Users/Sahil%20Narang/Documents/Develop/anti-slop.dev/packages/npm-package/research/engine-001b/probe-replay-output.txt)):

- **Kit v0.1 fixtures (`fixtures.json`):** **31/31** parity matches (`parityMismatches: []`).
- **BOM `parse3` span probe:** Now slices `"debugger;"` (`charRange: { start: 26, end: 35 }`, `locStart: { line: 1, column: 27 }`, `locEnd: { line: 1, column: 36 }`).
- **Non-BOM Unicode/CRLF (`parse1`) & multi-parse (`parse2`):** All slices and locations remain exact.

---

## 12. Exact Reproduction Commands

From repository root (`c:\Users\Sahil Narang\Documents\Develop\anti-slop.dev`):

```powershell
# 1. Build shared and npm-package workspaces
npm run build -w @anti-slop/shared
npm run build -w @anti-slop/npm-package

# 2. Run complete CLI test suite (original + ENGINE-001B regression tests)
npm test -w @anti-slop/npm-package

# 3. Replay ENGINE-001 SWC AST compatibility probe
node "packages\npm-package\research\engine-001\probe.mjs"

# 4. Verify CLI scan output
node "packages\npm-package\dist\cli.js" scan "packages\npm-package\tests\fixtures\slop-sample.ts" --format json
```

---

## 13. Remaining Blockers and Limitations

- **No active blockers** for ENGINE-002.
- **Unchanged out-of-scope / pre-existing items:**
  - `src/analysis/architecture.ts` (`detectArchitectureViolations`) still uses lexical `path.relative(workspaceRoot, imp.absoluteFilePath)` (not modified as it was outside Task E's `git-diff.ts` scope; note that `gitContext.repoRoot` is now canonicalized).
  - Double leading BOM (`\uFEFF\uFEFF...`): SWC strips only the first leading `\uFEFF`, which matches our 3-byte single-BOM compensation; files with a single standard UTF-8 BOM map cleanly.
  - Generic JSON rule loader/matcher (`antislop-rule-kit-v0.2/`) and comment-trivia capabilities remain intentionally unimplemented per ENGINE-001B scope boundaries.

---

## 14. Git Diff Summary

`git diff --stat -- packages/npm-package/src`:

```text
 packages/npm-package/src/analysis/git-diff.ts | 128 ++++++++-
 packages/npm-package/src/ast/visitor.ts       | 394 ++++++++++++++++++++++++--
 packages/npm-package/src/fixer/autofix.ts     |   7 +-
 packages/npm-package/src/rules/artifact.ts    |  38 +--
 packages/npm-package/src/rules/logic.ts       |  20 +-
 packages/npm-package/src/rules/tailwind.ts    |   8 +-
 6 files changed, 527 insertions(+), 68 deletions(-)
```

All tracked modifications are strictly inside `packages/npm-package/src/`. Neither `antislop-rule-kit-v0.1/`, `antislop-rule-kit-v0.2/`, `packages/shared/src/`, `frontend/`, `vscode-extension/`, nor lockfiles were modified.

---

## 15. Final Verdict

**PASS** — All acceptance criteria for ENGINE-001B are met. Ready for architectural review before proceeding to ENGINE-002.
