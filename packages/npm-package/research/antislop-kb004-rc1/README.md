# KB-004 RC1 — 66-rule verification candidate

Derived from KB-004 after the user reported 228/234 fresh-source passes and 234/234 full-pack parity. Six rules with missed positive fixtures are quarantined in their entirety, including all 18 associated fixtures. The original 72-rule pack remains intact. No predicates or retained fixture expectations changed. This is not a production activation pack.

Extract under `packages/npm-package/research/`. From the repository root run:

```powershell
node packages/npm-package/research/antislop-kb004-rc1/verify-kb004.cjs
```

Expected on rerun: 66 rules, 216 fresh-source passes, 216 parity passes, no failures. Review real-world shadow findings before selective activation. Research references are inherited from the parent pack and may include quarantined rules. All executable rules remain experimental, shadow-only, default disabled and autofix false.
