# AntiSlop rule kit v0.1.0

**Experimental, schema-validated, shadow-only — not a production release.** This is a newly reconstructed starter kit, not the inaccessible Deep Research ZIP. It includes actual machine-readable patterns and a strict JSON Schema, not a report alone.

- `rule-pack.schema.json`: Draft 2020-12 schema used by a future engine loader.
- `poc-10.json`: 10 original declarative rules, three existing-ID migration candidates and seven new proposed IDs. All disabled by default; no fixes.
- `fixtures.json`: source fixtures plus manually authored synthetic anchor ASTs and expected results.
- `validate.py`: reference predicate evaluator and schema/fixture validation (development only; Python jsonschema, no npm dependency).
- `OPERATOR-SPEC.md`: normative operator behavior, limits and rollout requirements.
- `migration.json`: all 23 documented existing rules, preserved pending review.
- `deferred-candidates.json`: twelve explicitly non-executable research priorities; not the claimed 64-rule catalogue.
- `sources.json`: source hashes, inspected paths and evidence limitations.
- `validation-report.json` and `manifest.json`: test results and deliverable hashes.

The generic TypeScript matcher is not implemented in the current repo by this kit. JSON alone does not scan code; an engine must implement the contract. Do not copy into the production runtime or replace old rules yet. The schema is intentionally a narrow structural subset; later capability providers should use a new schema version. The existing engine's actual SWC runtime was unavailable here; all source fixture counts are pending. No uploaded code was executed or installed. Only representative relevant rule implementations were inspected, not all files in each upstream archive.

Run `python validate.py` with jsonschema installed in a development environment to reproduce the schema and synthetic-node checks. This is not a benchmark or SWC test. Reference tests use Python own-dict paths and bounded arrays; production budget enforcement is specified, not implemented by this verifier. Rule pack references point to inspected uploaded source paths; original declarative expressions are not copied implementations. See source archive license headers in sources.json. No Semgrep rule text redistributed. Rule severity, IDs, limits and shadow-only strategy are design choices for review. No repository changes made.
