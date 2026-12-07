# KB-003 — structural expansion, batch 1

Experimental shadow pack, schema and pack contract 0.2.0. This is a distinct pack ID, not a schema upgrade. Contains all ten original rules unchanged plus twelve narrowly scoped new rules. Do not replace the packaged production/shadow default yet. No new operators or dependencies required.

Extract beside the original rule kits under packages/npm-package/research/. From the repository root, after a successful CLI build, optionally run:

```sh
node packages/npm-package/dist/cli.js scan packages/npm-package/tests/fixtures/slop-sample.ts --shadow --shadow-pack packages/npm-package/research/antislop-kb003-structural-batch1/structural-batch1.json --format json
```

Use fixtures.json for per-rule isolated source tests (67 total; 31 original, 36 new). New synthetic ASTs are authored approximations, not captured SWC output. Fresh SWC parsing, exact anchors, full-pack scan behavior, accuracy and benchmark validation are pending. The isolated ENGINE-003 compiler and loader, transpiled in a temporary environment with a node-identification helper, accepted all rules and matched all 67 synthetic expectations under Node 22. JSON Schema validation passed. This does not verify the latest ENGINE-004/005 source, worker integration or real parser behavior. Keep all rules experimental, disabled by default, no autofixes. No claim of AI authorship.

Source references identify exact uploaded upstream source entries and their hashes; use concepts, not copied upstream code. Deliberately narrow subsets of upstream rule behavior; no parity claim. Deferred rules require scope, context, types, control/data flow or requirements. Existing empty-catch comment limitation unchanged. Some valid intentional patterns are advisories, not confirmed defects.

No repo files were changed. This is a first expansion batch, not a comprehensive or production-ready knowledge base. Preserve original v0.2 research kit and its checksums.
