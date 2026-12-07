import fs from 'node:fs';
import path from 'node:path';
import type { SlopIssue, TextEdit } from '@anti-slop/shared';
import { executeLocalCommand } from '../validation/runner';
import { supportsDeterministicAst } from '../ast/parser';

export interface FixApplicationResult {
  filesModified: number;
  fixesApplied: number;
  modifiedFiles: string[];
  verified?: boolean;
  rolledBack?: boolean;
  verificationError?: string;
}

function splitsSurrogatePair(source: string, index: number): boolean {
  if (index <= 0 || index >= source.length) {
    return false;
  }
  const prev = source.charCodeAt(index - 1);
  const curr = source.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

/**
 * Apply non-overlapping TextEdits to a source string safely.
 * Edits are sorted descending by start offset so earlier offsets remain valid.
 */
export function applyEditsToSource(
  source: string,
  edits: TextEdit[]
): { updatedSource: string; appliedCount: number } {
  if (edits.length === 0) {
    return { updatedSource: source, appliedCount: 0 };
  }

  const valid = edits.filter(
    (e) =>
      Number.isSafeInteger(e.start) &&
      Number.isSafeInteger(e.end) &&
      e.start >= 0 &&
      e.end >= e.start &&
      e.end <= source.length &&
      !splitsSurrogatePair(source, e.start) &&
      !splitsSurrogatePair(source, e.end)
  );

  const ascending = [...valid].sort((a, b) =>
    a.start !== b.start ? a.start - b.start : a.end - b.end
  );

  const nonOverlapping: TextEdit[] = [];
  let lastEnd = -1;
  for (const edit of ascending) {
    if (edit.start >= lastEnd) {
      nonOverlapping.push(edit);
      lastEnd = edit.end;
    }
  }

  let updatedSource = source;
  for (let i = nonOverlapping.length - 1; i >= 0; i--) {
    const edit = nonOverlapping[i];
    updatedSource =
      updatedSource.slice(0, edit.start) +
      edit.replacement +
      updatedSource.slice(edit.end);
  }

  return {
    updatedSource,
    appliedCount: nonOverlapping.length,
  };
}

/**
 * Apply deterministic AST fixes to disk, with optional verification commands + automatic rollback.
 */
export function applyFixesToWorkspace(
  issues: SlopIssue[],
  baseDir: string = process.cwd(),
  verifyCommands: string[] = []
): FixApplicationResult {
  const editsByFile = new Map<string, TextEdit[]>();

  for (const issue of issues) {
    if (!issue.fix) continue;
    const list = editsByFile.get(issue.location.file) || [];
    list.push(issue.fix);
    editsByFile.set(issue.location.file, list);
  }

  let filesModified = 0;
  let fixesApplied = 0;
  const modifiedFiles: string[] = [];
  const backups = new Map<string, string>();

  for (const [relativeFile, edits] of editsByFile.entries()) {
    const absPath = path.isAbsolute(relativeFile)
      ? relativeFile
      : path.resolve(baseDir, relativeFile);

    if (!fs.existsSync(absPath)) continue;
    if (!supportsDeterministicAst(absPath)) {
      throw new Error(
        `Deterministic fixes only support JavaScript/TypeScript source files; refusing to modify "${relativeFile}".`
      );
    }

    const original = fs.readFileSync(absPath, 'utf-8');
    const { updatedSource, appliedCount } = applyEditsToSource(original, edits);

    if (appliedCount > 0 && updatedSource !== original) {
      backups.set(absPath, original);
      fs.writeFileSync(absPath, updatedSource, 'utf-8');
      filesModified++;
      fixesApplied += appliedCount;
      modifiedFiles.push(relativeFile);
    }
  }

  if (filesModified > 0 && verifyCommands.length > 0) {
    for (const cmd of verifyCommands) {
      const verifyResult = executeLocalCommand(cmd, { cwd: baseDir });
      if (!verifyResult.passed) {
        // Verification failed -> roll back all modified files atomically
        for (const [absPath, originalContent] of backups.entries()) {
          fs.writeFileSync(absPath, originalContent, 'utf-8');
        }
        const detail =
          verifyResult.spawnError ||
          verifyResult.stderr.trim() ||
          verifyResult.stdout.trim() ||
          `Command exited with code ${String(verifyResult.exitCode)}`;
        return {
          filesModified: 0,
          fixesApplied: 0,
          modifiedFiles: [],
          verified: false,
          rolledBack: true,
          verificationError: `Verification command "${cmd}" failed: ${detail}`,
        };
      }
    }
    return {
      filesModified,
      fixesApplied,
      modifiedFiles,
      verified: true,
      rolledBack: false,
    };
  }

  return { filesModified, fixesApplied, modifiedFiles };
}
