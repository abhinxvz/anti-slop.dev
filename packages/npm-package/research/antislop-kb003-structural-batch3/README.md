# KB-003 — Structural expansion, batch 3

Cumulative 36-rule shadow-only pack: all 30 Batch 2 rules and 98 fixtures preserved, six new narrow structural rules and 25 new fixtures. Schema and pack version remain 0.2.0. No new operators, dependencies, production activation or autofixes.

Extract this directory alongside Batch 2 under `packages/npm-package/research/`. From repository root, run:

```powershell
node packages/npm-package/research/antislop-kb003-structural-batch3/verify-kb003-batch3.cjs
```

Expected: 36 rules, 123 fixtures, 123 fresh source matches and 123 full-pack parity matches, no failures. These are acceptance targets, not executed fresh SWC results.

Verified locally: JSON Schema validation, loading/compilation of all 36 rules and 123/123 synthetic fixtures using the uploaded ENGINE-005 compiler and visitor transpiled in isolation on Node 22.16.0. The latest worker/aggregation corrections are not in the uploaded source snapshot. Batch 2 fresh SWC and full-pack parity passed 98/98 on the user's Windows machine. Batch 3 fresh SWC and real-world precision/performance are pending.

Four new rules cover direct optional-chain results in constructor, destructuring, iteration and relational contexts where undefined may throw. These are conditional risks, not proof of a runtime defect or AI authorship. The two new TypeScript rules cover directly repeated keyword constituents only. No scope, type, control-flow or data-flow analysis. Do not promote without review. Prior deferred limitations remain; preserve prior packs. Source references record exact uploaded archive paths and hashes for conceptual provenance, not a claim of full upstream rule equivalence.
