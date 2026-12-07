import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderTerminalReport } from '../src/reporter/terminal';
import { sumCliStageDurations, type CliStageSummary } from '../src/reporter/hybrid';

const PACKAGE_ROOT = path.resolve(__dirname, '..');

describe('RELEASE-001: standalone npm package preparation', () => {
  it('uses a synchronized standalone manifest and preserves executable names', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf-8'));
    expect(pkg.name).toBe('@anti-slop/npm-package');
    expect(pkg.version).toBe('0.3.1');
    const cliSource = fs.readFileSync(path.join(PACKAGE_ROOT, 'src', 'cli.ts'), 'utf-8');
    expect(cliSource).toContain(`.version('${pkg.version}')`);
    const readme = fs.readFileSync(path.join(PACKAGE_ROOT, 'README.md'), 'utf-8');
    expect(readme).toContain('npm install -g @sahil390/antislop-dev');
    expect(readme).toContain('| JavaScript / TypeScript');
    expect(pkg.bin).toEqual({
      'anti-slop': './dist/cli.js',
      antislop: './dist/cli.js',
    });
    expect(pkg.dependencies['@anti-slop/shared']).toBeUndefined();
    expect(pkg.engines.node).toBe('>=20');
  });

  it('stages the scoped public name while preserving version and executable aliases', () => {
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-release-stage-'));
    try {
      execFileSync(
        process.execPath,
        [path.join(PACKAGE_ROOT, 'scripts', 'stage-release.cjs'), stagingDir],
        { cwd: PACKAGE_ROOT, encoding: 'utf-8' }
      );
      const stagedPackage = JSON.parse(
        fs.readFileSync(path.join(stagingDir, 'package.json'), 'utf-8')
      );
      expect(stagedPackage.name).toBe('@sahil390/antislop-dev');
      expect(stagedPackage.version).toBe('0.3.1');
      expect(stagedPackage.bin).toEqual({
        'anti-slop': './dist/cli.js',
        antislop: './dist/cli.js',
      });
      expect(fs.readFileSync(path.join(stagingDir, 'README.md'), 'utf-8')).toContain(
        'npm install -g @sahil390/antislop-dev'
      );
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  });

  it('contains required standalone CLI, AI, rule and validation assets', () => {
    const required = [
      'dist/cli.js',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/workers/worker.js',
      'dist/validation/run-command-tree.cjs',
      'dist/rules/contextual-kb004.json',
      'dist/rules/structural-v0.2.json',
      'dist/ai/refactor-prompt.json',
      'dist/extension-ai/gemini-client.js',
    ];
    for (const rel of required) {
      expect(fs.existsSync(path.join(PACKAGE_ROOT, rel)), rel).toBe(true);
    }
  });

  it('contains vendored shared declarations and no credentials', () => {
    const packageJson = fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf-8');
    expect(packageJson).not.toMatch(/AIza[A-Za-z0-9_-]{20,}|AS_LIVE_|SUPABASE_SERVICE_ROLE_KEY/);
    expect(fs.existsSync(path.join(
      PACKAGE_ROOT,
      'dist',
      'node_modules',
      '@anti-slop',
      'shared',
      'package.json'
    ))).toBe(true);
    expect(fs.existsSync(path.join(
      PACKAGE_ROOT,
      'dist',
      'node_modules',
      '@anti-slop',
      'shared',
      'index.d.ts'
    ))).toBe(true);
    expect(fs.existsSync(path.join(
      PACKAGE_ROOT,
      'dist',
      'node_modules',
      '@anti-slop',
      'shared',
      'index.js'
    ))).toBe(true);
  });

  it('reports discovered and locally analyzed files with the sum of executed stages', () => {
    const stages: CliStageSummary = {
      compile: { status: 'completed', durationMs: 120 },
      local: { status: 'completed', durationMs: 450 },
      ai: { status: 'failed', durationMs: 80 },
    };
    const coverage = {
      discoveredFiles: 9,
      locallyAnalyzedFiles: 6,
      localUnsupportedFiles: 2,
      localSkippedFiles: 0,
      localFailedFiles: 1,
      aiEligibleFiles: 7,
      aiAnalyzedFiles: 0,
      aiUnsupportedFiles: 2,
      aiSkippedFiles: 0,
      aiNotRequestedFiles: 7,
      aiFailedFiles: 0,
      discoveryIgnoredFiles: 3,
      deterministicAvailable: true,
      files: [],
    };
    const output: string[] = [];
    const originalLog = console.log;
    console.log = (...values: unknown[]) => output.push(values.join(' '));
    try {
      renderTerminalReport([], 9, sumCliStageDurations(stages), undefined, undefined, {
        stages,
        coverage,
      });
    } finally {
      console.log = originalLog;
    }

    expect(sumCliStageDurations(stages)).toBe(650);
    expect(output.join('\n')).toContain(
      'Scanned 9 discovered files (6 locally analyzed) in 650ms'
    );
  });
});
