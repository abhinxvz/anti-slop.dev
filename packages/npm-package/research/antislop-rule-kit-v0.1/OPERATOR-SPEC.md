# AntiSlop structural JSON contract — 0.1.0

Status: proposed, shadow-only. Raw `@swc/core` 1.x AST, not ESTree, SWC Next, or Tree-sitter. Exact shapes require probes against the installed project version.

## Matching

Rules are indexed by `entryKind` (the raw node's `type`) and filtered by `languages`. A rule is evaluated once at each compatible anchor. `match` is a recursive predicate over the current JSON AST value. A successful predicate yields one diagnostic at the original anchor span. It never reports independently on a field or child. Existing public categories are preserved; proposed IDs are not registered yet. All severities are proposed, not a promise of parity. No autofix.

| Operator | Exact semantics |
|---|---|
| `kind` | Current value is an AST object whose own `type` equals `is`. |
| `eq`, `neq` | Current value and target must be finite JSON scalars, including null. Compare type and value; number 1 equals 1.0, never true or string 1. Missing and non-scalar values never match either operator. |
| `all`, `any` | Evaluate child predicates on the same current value with left-to-right short circuit; nonempty groups. |
| `at` | Resolve path of own properties only (no array indices, prototypes, methods, coercion or recursive wildcard). Evaluate `match` on the result. Missing path never matches. `unwrapParens` optionally follows only `ParenthesisExpression.expression`, at most 32 levels. |
| `count` | Resolve array path; count entries matching optional `where` (all entries when absent); apply eq/gte/lte. Missing/non-array is false even for count zero. Holes represented by null are entries. |
| `duplicates` | Resolve array, optionally filter entries by `where`, project tuple of scalar values at `keyPaths`, skip entries with missing/non-scalar projections. Return true on first repeated typed tuple. No string coercion or concatenated delimiter keys. |

All operators are generic and have no rule-ID-specific branches. New combinations need no new code; new facts/operators require an engine release. Unknown fields/operators or unsupported schema versions reject the whole pack before scanning. This version intentionally excludes regex, arbitrary code, filesystem/network access, capture, scope, type and data-flow operators. No `eval`, dynamic imports or command execution from a pack.

## Validation beyond JSON Schema

Reject duplicate JSON keys and rule IDs, nonfinite numeric values, unsupported capabilities, unknown AST dialect, incompatible pack/engine version and invalid entry kinds against the parser's supported node type inventory. Require path depth <=8, group size <=32, recursive predicate depth <=16, <=128 predicate nodes/rule, <=200 rules/pack, pack <=1 MiB. These are proposed acceptance limits, not benchmarks. Validate bounds before recursive compilation; parse untrusted input with depth and size protection. Avoid prototype traversal; own-property checks only. Do not treat missing as null.

For evaluation, cap parenthesis unwrap at 32, arrays at 100,000 entries, and use deterministic budgets (proposed 100,000 predicate/array-item/path-step operations per rule/file, 2,000,000 across the pack/file). Charge each dispatch, predicate, path step, unwrap and scanned array item; on exhaustion discard the experimental pack findings for that file and record explicit incomplete-analysis status, never a clean pass. Production rules remain untouched. Implement an iterative traversal or depth guard and no shared mutable rule state across files. Test actual limits before rollout.

## Integration

Load and validate once before worker startup; compile once per worker and inline fallback; dispatch using node type during a shared walk. Traverse nested wrapper objects to find actual typed AST nodes, do not confuse wrapper `type` values with AST node kinds; skip source span/metadata. Use existing UTF-8 to UTF-16 location conversion. Keep `analyzeSource`, `SlopIssue`, reporter formats, suppressions and legacy engine behavior unchanged. Use a separate opt-in shadow result channel in tests, excluded from production scoring and gates. Do not expose experimental results in existing public output without coordination. Never double count legacy and declarative findings. Pack files are data; package shipping path must be tested after build. No root, shared, frontend or extension changes.

## Acceptance

1. Snapshot actual SWC version and parse the code fixtures. Compare parser fields and adjust spec/data deliberately; do not add rule-specific branches.
2. Existing tests pass without behavior changes. Run each new source fixture in isolation, assert exact count and source span; use malformed pack tests and Unicode spans. Synthetic nodes supplied here are not actual parser output.
3. Verify counts, severity, suppressions, fixes and location parity for existing IDs before replacing anything. Resolve empty-catch comment false positives explicitly. No production activation until accepted.
4. Benchmark baseline vs shadow and eventual migrated execution on representative repositories, warm/cold, worker/inline. Record time, memory, issue parity and failures. Do not claim faster without measurements.
