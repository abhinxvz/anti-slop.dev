import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscoveredFile, WorkerBatchTask } from '@anti-slop/shared';
import { parseSource } from '../src/ast/parser';
import { buildLineMap } from '../src/ast/visitor';
import { parseJsonc } from '../src/analysis/import-audit';
import { applyFixesToWorkspace } from '../src/fixer/autofix';
import { loadRulePack, resolveDefaultShadowRulePackPath } from '../src/knowledge';
import { runScanPipeline } from '../src/orchestrator';
import { executeRules } from '../src/rules';
import { WorkerPool, type LocalWorkerBatchResult } from '../src/workers';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDiscoveredFile(baseDir: string, relativePath: string): DiscoveredFile {
  const absolutePath = path.join(baseDir, relativePath);
  const stat = fs.statSync(absolutePath);
  return {
    absolutePath,
    relativePath,
    extension: path.extname(relativePath),
    sizeBytes: stat.size,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ENGINE-006A detection accuracy corrections', () => {
  it('resolves tsconfig aliases across JSONC comments, globs, trailing commas, and extends while still catching missing packages', async () => {
    // Direct parser check on JSONC with "/*" inside "@/*" + "*/" inside "**/*.ts" + comments + trailing commas
    const parsed = parseJsonc(`
      {
        // line comment
        "compilerOptions": {
          /* block comment */
          "paths": {
            "@/*": ["./src/*"],
          },
        },
        "include": [
          "**/*.ts",
          "**/*.tsx",
        ],
      }
    `) as Record<string, any>;
    expect(parsed.compilerOptions.paths['@/*']).toEqual(['./src/*']);

    const workspace = makeTempDir('antislop-006a-alias-');
    fs.mkdirSync(path.join(workspace, 'src/components'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'src/lib'), { recursive: true });

    fs.writeFileSync(
      path.join(workspace, 'package.json'),
      JSON.stringify({ name: 'frontend-like', dependencies: { react: '^19.0.0' } }),
      'utf-8'
    );

    fs.writeFileSync(
      path.join(workspace, 'tsconfig.base.json'),
      `{
        // inherited base config with trailing commas
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["./src/*"],
            "@base-only/*": ["./src/lib/*"],
          },
        },
      }`,
      'utf-8'
    );

    fs.writeFileSync(
      path.join(workspace, 'tsconfig.json'),
      `{
        /* extends base and includes wildcard glob strings */
        "extends": "./tsconfig.base.json",
        "compilerOptions": {
          "paths": {
            "@/*": ["./src/*"],
          },
        },
        "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
      }`,
      'utf-8'
    );

    fs.writeFileSync(path.join(workspace, 'src/components/Button.tsx'), 'export const Button = () => null;\n');
    fs.writeFileSync(path.join(workspace, 'src/lib/utils.ts'), 'export const cn = () => "";\n');
    fs.writeFileSync(
      path.join(workspace, 'src/app.tsx'),
      [
        "import React from 'react';",
        "import { Button } from '@/components/Button';",
        "import { cn } from '@/lib/utils';",
        "import { x } from '@base-only/utils';",
        "import ghostPkg from 'hallucinated-npm-pkg';",
        "import { fakeScoped } from '@fake-scope/missing-pkg';",
        'export const out = [React, Button, cn, x, ghostPkg, fakeScoped];',
      ].join('\n'),
      'utf-8'
    );

    const res = await runScanPipeline({ targetPath: workspace, concurrency: 1 });
    const a4Issues = res.issues.filter((i) => i.ruleId === 'ARTIFACT-004');
    const a4Messages = a4Issues.map((i) => i.message);

    expect(a4Messages.some((m) => m.includes('@/components'))).toBe(false);
    expect(a4Messages.some((m) => m.includes('@/lib'))).toBe(false);
    expect(a4Messages.some((m) => m.includes('@base-only'))).toBe(false);
    expect(a4Messages.some((m) => m.includes('hallucinated-npm-pkg'))).toBe(true);
    expect(a4Messages.some((m) => m.includes('@fake-scope/missing-pkg'))).toBe(true);
    expect(a4Issues).toHaveLength(2);
  });

  it('skips unsupported CSS files before shadow parsing in both worker and inline modes while keeping broken JS/TS parse errors explicit', async () => {
    const workspace = makeTempDir('antislop-006a-css-');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, 'src/globals.css'),
      '@import "tailwindcss";\n@custom-variant dark (&:is(.dark *));\nbody { color: red; }\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(workspace, 'src/clean.ts'),
      'export const ok: number = 1;\n',
      'utf-8'
    );

    const scanRes = await runScanPipeline({
      targetPath: workspace,
      concurrency: 1,
      shadow: true,
    });
    expect(scanRes.shadow).toBeDefined();
    expect(scanRes.shadow!.complete).toBe(true);
    expect(scanRes.shadow!.incompleteFiles).toEqual([]);
    expect(scanRes.shadow!.skippedFiles).toContain('src/globals.css');

    // Inline fallback parity when CSS + valid TS + syntax-broken TS are batched together
    fs.writeFileSync(path.join(workspace, 'src/broken.ts'), 'export const bad = ;\n', 'utf-8');
    const loaded = loadRulePack(resolveDefaultShadowRulePackPath());
    expect(loaded.ok).toBe(true);

    const files = [
      makeDiscoveredFile(workspace, 'src/globals.css'),
      makeDiscoveredFile(workspace, 'src/clean.ts'),
      makeDiscoveredFile(workspace, 'src/broken.ts'),
    ];
    const batches: WorkerBatchTask[] = [{ batchId: 0, files, verbose: false }];

    const workerPool = new WorkerPool(1, undefined, { shadowPack: loaded.pack! });
    const inlinePool = new WorkerPool(
      1,
      path.join(os.tmpdir(), 'nonexistent-worker-006a-css.js'),
      { shadowPack: loaded.pack! }
    );

    let workerBatch: LocalWorkerBatchResult;
    let inlineBatch: LocalWorkerBatchResult;

    try {
      await workerPool.initialize();
      [workerBatch] = (await workerPool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await workerPool.terminate();
    }

    try {
      await inlinePool.initialize();
      [inlineBatch] = (await inlinePool.executeBatches(batches)) as LocalWorkerBatchResult[];
    } finally {
      await inlinePool.terminate();
    }

    expect(workerBatch.errors.some((e) => e.file.endsWith('globals.css'))).toBe(false);
    expect(inlineBatch.errors.some((e) => e.file.endsWith('globals.css'))).toBe(false);
    expect(workerBatch.shadowResult!.skippedFiles).toEqual(['src/globals.css']);
    expect(inlineBatch.shadowResult!.skippedFiles).toEqual(['src/globals.css']);
    expect(workerBatch.shadowResult!.incompleteFiles.map((f) => [f.file, f.reason])).toEqual([
      ['src/broken.ts', 'PARSE_ERROR'],
    ]);
    expect(inlineBatch.shadowResult!.incompleteFiles.map((f) => [f.file, f.reason])).toEqual([
      ['src/broken.ts', 'PARSE_ERROR'],
    ]);
  }, 15000);

  it('excludes type-only imports from ARCH-001 circular dependency detection while keeping runtime cycles', async () => {
    const workspace = makeTempDir('antislop-006a-arch-');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });

    // Pure type-only and mixed one-way runtime cycle (A -> B type-only, B -> A runtime)
    fs.writeFileSync(
      path.join(workspace, 'src/a.ts'),
      "import type { BType } from './b';\nimport { type CType } from './c';\nexport interface AType { b?: BType; c?: CType }\nexport const aVal = 1;\n",
      'utf-8'
    );
    fs.writeFileSync(
      path.join(workspace, 'src/b.ts'),
      "import { aVal } from './a';\nexport interface BType { ok: boolean }\nexport const bVal = aVal + 1;\n",
      'utf-8'
    );
    fs.writeFileSync(
      path.join(workspace, 'src/c.ts'),
      "import type { AType } from './a';\nexport interface CType { a?: AType }\n",
      'utf-8'
    );

    const typeOnlyScan = await runScanPipeline({ targetPath: workspace, concurrency: 1 });
    expect(typeOnlyScan.issues.filter((i) => i.ruleId === 'ARCH-001')).toHaveLength(0);

    // Real runtime circular dependency still triggers ARCH-001
    fs.writeFileSync(
      path.join(workspace, 'src/runtimeA.ts'),
      "import { runtimeB } from './runtimeB';\nexport const runtimeA = () => runtimeB;\n",
      'utf-8'
    );
    fs.writeFileSync(
      path.join(workspace, 'src/runtimeB.ts'),
      "import { runtimeA } from './runtimeA';\nexport const runtimeB = () => runtimeA;\n",
      'utf-8'
    );

    const mixedScan = await runScanPipeline({ targetPath: workspace, concurrency: 1 });
    const cycles = mixedScan.issues.filter((i) => i.ruleId === 'ARCH-001');
    expect(cycles).toHaveLength(1);
    expect(cycles[0].message).toContain('runtimeA');
    expect(cycles[0].message).toContain('runtimeB');
  });

  it('prevents unsafe auto-removal of legitimate logging and CLI output in ARTIFACT-001', () => {
    // 1. CLI entrypoint with shebang / commander + reporter + logger do not emit ARTIFACT-001 or autofix
    const cliCode = [
      '#!/usr/bin/env node',
      "import { Command } from 'commander';",
      'export function runCli(output: string) {',
      '  console.log(output);',
      '  console.error("fatal error");',
      '}',
      'export { Command };',
    ].join('\n');
    const cliAst = parseSource(cliCode, 'src/cli.ts').ast!;
    const cliIssues = executeRules(cliAst, cliCode, 'src/cli.ts', buildLineMap(cliCode));
    expect(cliIssues.filter((i) => i.ruleId === 'ARTIFACT-001')).toHaveLength(0);

    const reporterCode = 'export function render() {\n  console.log("Summary output");\n}\n';
    const reporterAst = parseSource(reporterCode, 'src/reporter/terminal.ts').ast!;
    expect(
      executeRules(reporterAst, reporterCode, 'src/reporter/terminal.ts', buildLineMap(reporterCode)).filter(
        (i) => i.ruleId === 'ARTIFACT-001'
      )
    ).toHaveLength(0);

    // 2. Normal module: operational logging (error/warn/info) skipped; catch-block & general output never auto-deleted; debug calls retain safe autofix
    const appWorkspace = makeTempDir('antislop-006a-artifact1-');
    const appPath = path.join(appWorkspace, 'service.ts');
    const appCode = [
      'export function startServer(port: number) {',
      '  console.info("starting");',
      '  console.warn("low memory");',
      '  console.error("fatal");',
      '  console.log("Server listening on port", port);',
      '  console.log("debug state", port);',
      '  console.debug("trace value", port);',
      '  try {',
      '    return port;',
      '  } catch (err) {',
      '    console.log(err);',
      '    return 0;',
      '  }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(appPath, appCode, 'utf-8');

    const appAst = parseSource(appCode, appPath).ast!;
    const appIssues = executeRules(appAst, appCode, 'service.ts', buildLineMap(appCode));
    const art1 = appIssues.filter((i) => i.ruleId === 'ARTIFACT-001');

    // error/warn/info are not flagged as debugging artifacts
    expect(art1.some((i) => i.message.includes('console.error'))).toBe(false);
    expect(art1.some((i) => i.message.includes('console.warn'))).toBe(false);
    expect(art1.some((i) => i.message.includes('console.info'))).toBe(false);

    // Automatic console statement removal is disabled to preserve potential side effects
    const fixRes = applyFixesToWorkspace(art1, appWorkspace);
    expect(fixRes.fixesApplied).toBe(0);
    const updated = fs.readFileSync(appPath, 'utf-8');
    expect(updated).toBe(appCode);
  });
});
