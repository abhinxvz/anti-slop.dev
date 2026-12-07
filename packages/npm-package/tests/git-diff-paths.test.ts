import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  canonicalizePath,
  toRepoRelative,
  analyzeGitDiffAndAttribution,
  tagDiffIssuesAndImpact,
  type GitDiffContext,
} from '../src/analysis/git-diff.js';
import { runScanPipeline } from '../src/orchestrator.js';
import type { CodebaseMetrics, SlopIssue } from '@anti-slop/shared';

const emptyMetrics: CodebaseMetrics = {
  totalLines: 10,
  codeLines: 8,
  commentLines: 0,
  functionCount: 1,
  avgCyclomaticComplexity: 1,
  maxCyclomaticComplexity: 1,
  maxNestingDepth: 1,
  duplicateBlockCount: 0,
  narratorCommentCount: 0,
  fixableIssueCount: 0,
};

function makeIssue(file: string, line: number = 1): SlopIssue {
  return {
    id: `issue-${file}-${line}`,
    ruleId: 'ARTIFACT-002',
    category: 'artifact',
    severity: 'error',
    message: 'debugger statement left in code',
    explanation: 'test',
    location: { file, line, column: 1, endLine: line, endColumn: 10 },
  };
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir, stdio: 'pipe' });
}

function commitAll(dir: string, message: string): void {
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', message], { cwd: dir, stdio: 'pipe' });
}

describe('Task E: Git path normalization and Windows short/long path canonicalization', () => {
  it('resolves Windows 8.3 short paths and expanded long paths to the same repo-relative path', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-path-'));
    try {
      const subDir = path.join(tmpDir, 'src');
      fs.mkdirSync(subDir, { recursive: true });
      const fileAbs = path.join(subDir, 'handler.ts');
      fs.writeFileSync(fileAbs, 'debugger;\n');

      const realRepoRoot =
        typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(tmpDir)
          : fs.realpathSync(tmpDir);

      // Simulate Git returning expanded long forward-slash path while scanRoot/issueFile use tmpDir (short path on Windows)
      const gitTopLevelForward = realRepoRoot.replace(/\\/g, '/');
      expect(toRepoRelative(fileAbs, tmpDir, gitTopLevelForward)).toBe('src/handler.ts');
      expect(toRepoRelative('src\\handler.ts', tmpDir, gitTopLevelForward)).toBe('src/handler.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles deleted and nonexistent files under an existing directory without crashing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-del-'));
    try {
      const existingSub = path.join(tmpDir, 'src');
      fs.mkdirSync(existingSub, { recursive: true });
      const realRepo = canonicalizePath(tmpDir);

      const deletedRel = toRepoRelative(
        path.join(existingSub, 'nested', 'deleted-file.ts'),
        tmpDir,
        realRepo
      );
      expect(deletedRel).toBe('src/nested/deleted-file.ts');

      // Completely nonexistent path falls back gracefully without throwing
      const nonExistent = canonicalizePath(
        path.join(tmpDir, 'missing-a', 'missing-b', 'file.ts')
      );
      expect(nonExistent).toContain('file.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects paths outside the repository and the repository root itself', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-out-'));
    try {
      const repoDir = path.join(tmpDir, 'repo');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const outsideFile = path.join(outsideDir, 'leak.ts');
      fs.writeFileSync(outsideFile, 'debugger;\n');

      expect(toRepoRelative(outsideFile, repoDir, repoDir)).toBeNull();
      expect(toRepoRelative('../outside/leak.ts', repoDir, repoDir)).toBeNull();
      expect(toRepoRelative('.', repoDir, repoDir)).toBeNull();

      if (process.platform === 'win32') {
        expect(toRepoRelative('D:\\other-drive\\file.ts', repoDir, 'C:\\repo')).toBeNull();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves symlinks or Windows junctions to canonical repository paths', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-sym-'));
    try {
      const realRepo = path.join(tmpDir, 'real-repo');
      const linkRepo = path.join(tmpDir, 'link-repo');
      fs.mkdirSync(path.join(realRepo, 'src'), { recursive: true });
      const targetFile = path.join(realRepo, 'src', 'index.ts');
      fs.writeFileSync(targetFile, 'export const a = 1;\n');

      let linkCreated = false;
      try {
        fs.symlinkSync(
          realRepo,
          linkRepo,
          process.platform === 'win32' ? 'junction' : 'dir'
        );
        linkCreated = true;
      } catch {
        // Skip symlink assertion if environment forbids creating symlinks/junctions
      }

      if (linkCreated) {
        const viaLink = path.join(linkRepo, 'src', 'index.ts');
        expect(toRepoRelative(viaLink, linkRepo, realRepo)).toBe('src/index.ts');
        expect(toRepoRelative(targetFile, realRepo, linkRepo)).toBe('src/index.ts');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caches filesystem canonicalization across multiple issues in tagDiffIssuesAndImpact', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-cache-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'src', 'a.ts'), 'debugger;\n');

      const canonicalRepo = canonicalizePath(tmpDir);
      const gitContext: GitDiffContext = {
        isGitRepo: true,
        diffAvailable: true,
        repoRoot: canonicalRepo,
        changedFiles: new Set(['src/a.ts']),
        changedLinesByFile: new Map([['src/a.ts', new Set([1])]]),
        aiAttributedCommits: [],
      };

      const issues = Array.from({ length: 50 }, (_, idx) => makeIssue('src/a.ts', idx === 0 ? 1 : 2));
      const realpathTarget =
        typeof fs.realpathSync.native === 'function' ? 'native' : 'realpathSync';
      const spy =
        realpathTarget === 'native'
          ? vi.spyOn(fs.realpathSync, 'native')
          : vi.spyOn(fs, 'realpathSync');

      try {
        const res = tagDiffIssuesAndImpact(issues, gitContext, tmpDir, emptyMetrics);
        expect(res.maintenanceImpact.newIssuesCount).toBe(1);
        expect(res.maintenanceImpact.preExistingIssuesCount).toBe(49);
        // Should canonicalize repoRoot, scanRoot, and src/a.ts once each instead of 50+ times
        expect(spy.mock.calls.length).toBeLessThanOrEqual(4);
      } finally {
        spy.mockRestore();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves case sensitivity on non-Windows while handling Windows drive casing appropriately', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-case-'));
    try {
      const canonicalRepo = canonicalizePath(tmpDir);
      const gitContext: GitDiffContext = {
        isGitRepo: true,
        diffAvailable: true,
        repoRoot: canonicalRepo,
        changedFiles: new Set(['src/Component.ts']),
        changedLinesByFile: new Map([['src/Component.ts', new Set([1])]]),
        aiAttributedCommits: [],
      };

      const mismatchedCaseIssue = makeIssue('src/component.ts', 1);
      const res = tagDiffIssuesAndImpact(
        [mismatchedCaseIssue],
        gitContext,
        tmpDir,
        emptyMetrics
      );

      if (process.platform === 'win32') {
        expect(res.issues[0].introducedInDiff).toBe(true);
      } else {
        expect(res.issues[0].introducedInDiff).toBe(false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves git diff context and attributes issues in a real temporary git repo', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-git-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: tmpDir, stdio: 'pipe' });

      fs.writeFileSync(path.join(tmpDir, 'base.ts'), 'export const ok = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'pipe' });

      execFileSync('git', ['checkout', '-b', 'feat'], { cwd: tmpDir, stdio: 'pipe' });
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'src', 'added.ts'), 'debugger;\n');
      execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'feat: add'], { cwd: tmpDir, stdio: 'pipe' });

      const ctx = analyzeGitDiffAndAttribution(tmpDir, 'main', 'HEAD');
      expect(ctx.isGitRepo).toBe(true);
      expect(ctx.changedFiles.has('src/added.ts')).toBe(true);

      const tagged = tagDiffIssuesAndImpact(
        [makeIssue('src/added.ts', 1), makeIssue('../outside.ts', 1)],
        ctx,
        tmpDir,
        emptyMetrics
      );
      expect(tagged.issues[0].introducedInDiff).toBe(true);
      expect(tagged.issues[1].introducedInDiff).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('captures Git diffs larger than the default child-process buffer', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-large-diff-'));
    try {
      initGitRepo(tmpDir);
      const oldLines = Array.from(
        { length: 700 },
        (_, index) => `const value${index} = "${'a'.repeat(1200)}";`
      );
      const newLines = Array.from(
        { length: 700 },
        (_, index) => `const value${index} = "${'b'.repeat(1200)}";`
      );
      fs.writeFileSync(path.join(tmpDir, 'large.ts'), `${oldLines.join('\n')}\n`);
      commitAll(tmpDir, 'baseline');
      execFileSync('git', ['checkout', '-b', 'feature'], { cwd: tmpDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(tmpDir, 'large.ts'), `${newLines.join('\n')}\n`);
      commitAll(tmpDir, 'large change');

      const context = analyzeGitDiffAndAttribution(tmpDir, 'main', 'HEAD');
      expect(context.diffAvailable).toBe(true);
      expect(context.changedFiles.has('large.ts')).toBe(true);
      expect(context.changedLinesByFile.get('large.ts')?.size).toBe(700);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails explicit diff analysis for invalid refs instead of treating it as an empty diff', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-invalid-ref-'));
    try {
      initGitRepo(tmpDir);
      fs.writeFileSync(path.join(tmpDir, 'sample.ts'), 'export const value = 1;\n');
      commitAll(tmpDir, 'baseline');

      expect(() => analyzeGitDiffAndAttribution(tmpDir, 'missing-base', 'HEAD')).toThrow(
        /Explicit PR Git diff analysis failed.*missing-base/i
      );
      await expect(
        runScanPipeline({
          targetPath: tmpDir,
          baseRef: 'missing-base',
          headRef: 'HEAD',
          concurrency: 1,
        })
      ).rejects.toThrow(/Explicit PR Git diff analysis failed.*missing-base/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('distinguishes unchanged files and valid empty PR diffs from changed lines', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antislop-empty-diff-'));
    try {
      initGitRepo(tmpDir);
      fs.writeFileSync(path.join(tmpDir, 'unchanged.ts'), 'debugger;\n');
      fs.writeFileSync(
        path.join(tmpDir, 'changed.ts'),
        'export const first = 1;\nexport const second = 2;\n'
      );
      commitAll(tmpDir, 'baseline');
      execFileSync('git', ['checkout', '-b', 'feature'], { cwd: tmpDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(tmpDir, 'changed.ts'), 'export const first = 1;\ndebugger;\n');
      commitAll(tmpDir, 'change one line');

      const context = analyzeGitDiffAndAttribution(tmpDir, 'main', 'HEAD');
      expect(context.changedFiles.has('changed.ts')).toBe(true);
      expect(context.changedFiles.has('unchanged.ts')).toBe(false);
      expect(context.changedLinesByFile.get('changed.ts')).toEqual(new Set([2]));

      const tagged = tagDiffIssuesAndImpact(
        [
          makeIssue('unchanged.ts', 1),
          makeIssue('changed.ts', 1),
          makeIssue('changed.ts', 2),
        ],
        context,
        tmpDir,
        emptyMetrics
      );
      expect(tagged.issues.map((issue) => issue.introducedInDiff)).toEqual([
        false,
        false,
        true,
      ]);

      const emptyContext = analyzeGitDiffAndAttribution(tmpDir, 'HEAD', 'HEAD');
      expect(emptyContext.diffAvailable).toBe(true);
      expect(emptyContext.changedFiles.size).toBe(0);
      const emptyPipeline = await runScanPipeline({
        targetPath: tmpDir,
        baseRef: 'HEAD',
        headRef: 'HEAD',
        concurrency: 1,
      });
      expect(emptyPipeline.diffScoped).toBe(true);
      expect(emptyPipeline.maintenanceImpact.newIssuesCount).toBe(0);
      expect(emptyPipeline.maintenanceImpact.preExistingIssuesCount).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
