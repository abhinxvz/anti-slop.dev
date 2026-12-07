# KB-003 — Structural expansion, batch 2

Cumulative 30-rule shadow-only pack: all 22 Batch 1 rules and their 67 fixtures preserved, plus eight narrow structural patterns and 31 new fixtures. Schema and pack version remain 0.2.0. No production activation, automatic fixes, dependencies or matcher changes.

Extract this directory alongside Batch 1 under `packages/npm-package/research/`. From repository root, run the included script with the built CLI:

```powershell
node packages/npm-package/research/antislop-kb003-structural-batch2/verify-kb003-batch2.cjs
```

Expected: 30 rules, 98 fixtures, 98 fresh source matches and 98 full-pack parity matches, no failures. This is the acceptance target, not an executed fresh SWC result.

Schema validation and 98/98 synthetic fixture matches were verified using the latest uploaded ENGINE-005 compiler and visitor transpiled in isolation on Linux Node 22.16.0. Batch 1 fresh SWC and full-pack parity passed 67/67 on the user's Windows machine. Batch 2 fresh SWC, real-world precision and expanded-pack performance are pending. No repository files were modified.

Patterns are independently authored narrow subsets of uploaded ESLint and TypeScript-ESLint sources, with exact archive references and hashes. The async Promise executor check is advisory because binding identity is unresolved. TS-006 and TS-007 intentionally overlap TS-002; do not double-count them in production scoring. LOGIC-002 comment-aware matching and other deferred capabilities remain unresolved. New rules do not prove AI authorship.

Do not replace the default runtime pack or modify previous kits. Keep this in research until promotion is approved.
