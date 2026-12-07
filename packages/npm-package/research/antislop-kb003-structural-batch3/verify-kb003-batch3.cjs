#!/usr/bin/env node
// Read-only verification of the supplied KB-003 pack against the built CLI.
// Run from repository root: node <path-to-this-script>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(process.argv[2] || process.cwd());
const pkg = path.join(root, 'packages', 'npm-package');
const kit = path.join(pkg, 'research', 'antislop-kb003-structural-batch3');
try {
  const k = require(path.join(pkg, 'dist', 'knowledge', 'index.js'));
  const { parseSource } = require(path.join(pkg, 'dist', 'ast', 'parser.js'));
  const { buildLineMap } = require(path.join(pkg, 'dist', 'ast', 'visitor.js'));
  const loaded = k.loadRulePack(path.join(kit, 'structural-batch3.json'));
  if (!loaded.ok) throw Error(JSON.stringify(loaded.diagnostics));
  const fixtures = JSON.parse(fs.readFileSync(path.join(kit, 'fixtures.json'), 'utf8')).fixtures;
  const packs = new Map(loaded.pack.rules.map(rule => [rule.id, k.compileRulePack({...loaded.pack, rules: [rule]})]));
  const fullPack = k.compileRulePack(loaded.pack);
  const failed = [];
  let passed = 0, fullPassed = 0;
  for (const f of fixtures) {
    const label = `${f.ruleId}:${f.caseId}`;
    const parsed = parseSource(f.source, path.resolve(pkg, f.filePath));
    if (!parsed.ast || parsed.error) {
      failed.push({case: label, stage: 'parse', error: parsed.error || 'No AST'});
      continue;
    }
    const lm = buildLineMap(f.source);
    const p = packs.get(f.ruleId);
    if (!p) throw Error(`Unknown fixture rule: ${f.ruleId}`);
    const r = k.evaluateCompiledRulePack(p, parsed.ast, f.source, f.filePath, lm);
    const all = k.evaluateCompiledRulePack(fullPack, parsed.ast, f.source, f.filePath, lm);
    const fullMatches = all.findings.filter(x => x.ruleId === f.ruleId);
    const normalize = findings => findings.map(({id, ...rest}) => rest);
    const spansOK = r.findings.every(x => {
      const l = x.location, lines = f.source.split('\n');
      if (!l || l.file !== f.filePath || x.fix !== undefined) return false;
      const {line, column, endLine, endColumn} = l;
      if (![line,column,endLine,endColumn].every(Number.isInteger)) return false;
      return line >= 1 && endLine >= line && endLine <= lines.length &&
        column >= 1 && column <= lines[line-1].length+1 && endColumn >= 1 &&
        endColumn <= lines[endLine-1].length+1 && (endLine > line || endColumn >= column);
    });
    if (r.complete && r.diagnostics.length === 0 && r.findings.length === f.expectedSourceFindings && spansOK) passed++;
    else failed.push({case: label, stage: 'isolated', expected: f.expectedSourceFindings, actual: r.findings.length, complete: r.complete, spansOK, diagnostics: r.diagnostics});
    if (all.complete && all.diagnostics.length === 0 && JSON.stringify(normalize(fullMatches)) === JSON.stringify(normalize(r.findings))) fullPassed++;
    else failed.push({case: label, stage: 'full-pack-parity', complete: all.complete, isolated: r.findings.length, fullPack: fullMatches.length, diagnostics: all.diagnostics});
  }
  console.log(JSON.stringify({packId: loaded.pack.packId, rules: loaded.pack.rules.length, fixtures: fixtures.length, freshSourcePassed: passed, fullPackParityPassed: fullPassed, failures: failed}, null, 2));
  if (failed.length) process.exitCode = 1;
} catch (err) {
  console.error(`Verification failed: ${err.message}`);
  process.exitCode = 1;
}
