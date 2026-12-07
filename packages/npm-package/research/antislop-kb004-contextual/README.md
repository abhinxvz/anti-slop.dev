# KB-004 — Contextual rule pack

Cumulative 72-rule pack (36 additional candidates; 35 prior rules unchanged; LOGIC-002 narrowed to empty catch bodies without a nonempty inside comment). 234 fresh-source fixtures. Schema and pack version 0.3.0. All rules experimental, default disabled, shadow-only, autofix false. Prior packs remain intact. No engine or dependency changes.

Extract the containing folder under `packages/npm-package/research/`. From repository root run:

```powershell
node packages/npm-package/research/antislop-kb004-contextual/verify-kb004.cjs
```

Acceptance target: 72 rules, 234 fresh-source fixture passes, 234 full-pack parity passes, zero failures. These are expected results, not yet executed on SWC. Send actual output even if failures occur. Do not activate rules.

Independent local checks against the transpiled uploaded ENGINE-006B: 72 rules loaded and compiled; 120 retained synthetic fixtures passed; 94 saved AST cases passed with unchanged v0.2 pack; 77 new handcrafted AST/context cases passed with 77 full-pack count parity checks. Fresh SWC and full Vitest rerun are unavailable in the review environment. `verify-synthetic.cjs` reproduces these checks on a built local CLI if the v0.2 research kit is present.

`source-references.json` records exact archive source paths and SHA-256 hashes. `research-map.json` describes the paper motivation. `migration-notes.json` identifies overlaps and changed semantics. `validation-report.json` records checks and known limits. The actual v0.3 runtime validator is authoritative; this kit does not claim to provide a separate complete JSON Schema. No upstream implementation copied. These patterns identify potential quality issues, not proof of AI authorship or guaranteed runtime defects.

The engine's scope index and comment lexer are heuristic. Review their results before production promotion. Do not spend more time expanding core capabilities merely to reach a numeric rule target.
