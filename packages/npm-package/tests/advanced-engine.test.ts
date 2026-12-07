import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeSource,
  applyEditsToSource,
  detectCrossFileClones,
  generateJsonReport,
  generateSarifReport,
  runScanPipeline,
} from '../src/index.js';

describe('Security AST Rules', () => {
  it('detects hardcoded secrets, eval, DOM XSS sinks, command injection, and weak random', () => {
    const code = `
      import { execSync } from 'node:child_process';
      const apiKey = "sk-live-abc1234567890XYZ987654";
      const secretToken = "x9K!mP2qL8vR4zT6wY3nB5jH";
      export function run(cmd: string, el: HTMLElement) {
        eval(cmd);
        execSync(\`ls \${cmd}\`);
        el.innerHTML = cmd;
        const csrfToken = Math.random().toString(36);
        return csrfToken;
      }
    `;
    const res = analyzeSource(code, 'unsafe.ts');
    const ruleIds = new Set(res.issues.map((i) => i.ruleId));

    expect(ruleIds.has('SECURITY-001')).toBe(true);
    expect(ruleIds.has('SECURITY-002')).toBe(true);
    expect(ruleIds.has('SECURITY-003')).toBe(true);
    expect(ruleIds.has('SECURITY-004')).toBe(true);
    expect(res.score.slopIndex).toBeGreaterThan(0);
  });
});

describe('Tailwind CSS & React AST Rules', () => {
  it('detects conflicting and duplicate Tailwind classes and provides deterministic fix', () => {
    const code = `
      export function Card() {
        return (
          <div className="flex block p-4 p-2 flex text-left text-center">
            {['a', 'b'].map((item, idx) => (
              <span key={idx}>{item}</span>
            ))}
          </div>
        );
      }
    `;
    const res = analyzeSource(code, 'Card.tsx');
    const ruleIds = new Set(res.issues.map((i) => i.ruleId));

    expect(ruleIds.has('TAILWIND-001')).toBe(true);
    expect(ruleIds.has('TAILWIND-002')).toBe(true);
    expect(ruleIds.has('REACT-003')).toBe(true);

    const dupIssue = res.issues.find((i) => i.ruleId === 'TAILWIND-002');
    expect(dupIssue?.fix).toBeDefined();
    const fixed = applyEditsToSource(code, [dupIssue!.fix!]);
    expect(fixed.updatedSource).toContain('"flex block p-4 p-2 text-left text-center"');
  });

  it('detects missing key in .map() and useEffect without dependency array', () => {
    const code = `
      import { useEffect, useState } from 'react';
      export function Broken({ items }: { items: string[] }) {
        const [count, setCount] = useState(0);
        useEffect(() => {
          setCount(count + 1);
        });
        return <ul>{items.map((x) => <li>{x}</li>)}</ul>;
      }
    `;
    const res = analyzeSource(code, 'Broken.tsx');
    const ruleIds = new Set(res.issues.map((i) => i.ruleId));

    expect(ruleIds.has('REACT-002')).toBe(true);
    expect(ruleIds.has('REACT-004')).toBe(true);
  });
});

describe('Artifact, Logic & Deterministic Auto-Fix', () => {
  it('detects unused imports, unreachable code, narrator comments, and fixes cleanly with UTF-8 emojis', () => {
    const code = [
      `// ✅ Keep emoji offsets accurate`,
      `import { unusedHelper } from './unused';`,
      `export function demo(counter: number) {`,
      `  // Fetch user data`,
      `  const userData = fetchUserData(counter);`,
      `  console.log('debug', userData);`,
      `  debugger;`,
      `  return counter + 1;`,
      `  const dead = 42;`,
      `}`,
    ].join('\n');

    const res = analyzeSource(code, 'demo.ts');
    const ruleIds = new Set(res.issues.map((i) => i.ruleId));

    expect(ruleIds.has('ARTIFACT-001')).toBe(true);
    expect(ruleIds.has('ARTIFACT-002')).toBe(true);
    expect(ruleIds.has('ARTIFACT-006')).toBe(true);
    expect(ruleIds.has('LOGIC-003')).toBe(true);
    expect(ruleIds.has('LOGIC-005')).toBe(true);

    expect(res.issues.find((i) => i.ruleId === 'ARTIFACT-001')?.fix).toBeUndefined();

    const edits = res.issues.flatMap((i) => (i.fix ? [i.fix] : []));
    expect(edits.length).toBe(3);

    const { updatedSource, appliedCount } = applyEditsToSource(code, edits);
    expect(appliedCount).toBe(3);
    expect(updatedSource).not.toContain('unusedHelper');
    expect(updatedSource).toContain('console.log');
    expect(updatedSource).not.toContain('debugger');
    expect(updatedSource).not.toContain('const dead = 42');
    expect(updatedSource).toContain('return counter + 1;');
    expect(updatedSource).toContain('✅ Keep emoji offsets accurate');
  });

  it('respects inline antislop-ignore comments', () => {
    const code = `
      // antislop-ignore ARTIFACT-001
      console.log('intentional CLI banner');
      debugger;
    `;
    const res = analyzeSource(code, 'cli-output.ts');
    const ruleIds = res.issues.map((i) => i.ruleId);
    expect(ruleIds).not.toContain('ARTIFACT-001');
    expect(ruleIds).toContain('ARTIFACT-002');
  });
});

describe('Cross-File Clone Detection & Hallucinated Imports', () => {
  it('detects renamed structural AST clones across files', () => {
    const fileA = `
      export function formatUserRecord(userList: any[]) {
        const output = [];
        for (const item of userList) {
          if (item && item.active) {
            output.push({ id: item.id, label: item.name.trim().toUpperCase() });
          }
        }
        return output;
      }
    `;
    const fileB = `
      export function normalizeProductRows(products: any[]) {
        const mapped = [];
        for (const row of products) {
          if (row && row.active) {
            mapped.push({ id: row.id, label: row.name.trim().toUpperCase() });
          }
        }
        return mapped;
      }
    `;

    const resA = analyzeSource(fileA, 'a.ts');
    const resB = analyzeSource(fileB, 'b.ts');
    const clones = detectCrossFileClones([...resA.fingerprints, ...resB.fingerprints]);

    expect(clones.length).toBe(1);
    expect(clones[0].ruleId).toBe('ARTIFACT-005');
    expect(clones[0].source).toBe('cross-file');
  });

  it('audits broken local imports and undeclared packages in a real temp workspace', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-test-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'tmp-app', dependencies: { picocolors: '^1.0.0' } })
      );
      fs.writeFileSync(path.join(tmpDir, 'real-helper.ts'), 'export const ok = 1;\n');
      fs.writeFileSync(
        path.join(tmpDir, 'index.ts'),
        `
          import { ok } from './real-helper';
          import { ghost } from './does-not-exist';
          import fakePkg from 'hallucinated-ai-package';
          import pc from 'picocolors';
          export const val = [ok, ghost, fakePkg, pc];
        `
      );

      const pipeline = await runScanPipeline({ targetPath: tmpDir, concurrency: 1 });
      const importIssues = pipeline.issues.filter((i) => i.ruleId === 'ARTIFACT-004');
      expect(importIssues.length).toBe(2);
      expect(importIssues.some((i) => i.message.includes('./does-not-exist'))).toBe(true);
      expect(importIssues.some((i) => i.message.includes('hallucinated-ai-package'))).toBe(true);

      const sarif = JSON.parse(generateSarifReport(pipeline.issues));
      expect(sarif.version).toBe('2.1.0');
      expect(sarif.runs[0].results.length).toBe(pipeline.issues.length);

      const jsonReport = JSON.parse(
        generateJsonReport(
          pipeline.issues,
          pipeline.totalProcessedFiles,
          pipeline.totalDurationMs,
          pipeline.score,
          pipeline.metrics,
          tmpDir
        )
      );
      expect(jsonReport.score.slopIndex).toBe(pipeline.score.slopIndex);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves sibling package imports declared by npm workspaces', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-workspace-import-'));
    try {
      const appDir = path.join(tmpDir, 'packages', 'app');
      const sharedDir = path.join(tmpDir, 'packages', 'shared');
      fs.mkdirSync(appDir, { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'workspace-root', private: true, workspaces: ['packages/*'] })
      );
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: '@test/app', version: '1.0.0' })
      );
      fs.writeFileSync(
        path.join(sharedDir, 'package.json'),
        JSON.stringify({ name: '@test/shared', version: '1.0.0' })
      );
      fs.writeFileSync(
        path.join(appDir, 'index.ts'),
        `import type { SharedType } from '@test/shared';\nexport const value: SharedType = {};\n`
      );

      const pipeline = await runScanPipeline({ targetPath: appDir, concurrency: 1 });
      expect(pipeline.issues.filter((issue) => issue.ruleId === 'ARTIFACT-004')).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
