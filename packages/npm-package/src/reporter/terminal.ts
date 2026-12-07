import pc from 'picocolors';
import type {
  CodebaseMetrics,
  SlopIssue,
  SlopCategory,
  SlopSeverity,
  SlopScoreBreakdown,
} from '@anti-slop/shared';
import type { AiScanReport } from '../ai';
import type { CodeValidationReport } from '../validation';
import type { ShadowScanReport } from '../workers/shadow-contracts';
import type { ScanCoverage } from '../analysis/coverage';
import {
  readCodeSnippetLines,
  type CliStageSummary,
  type GroupedHybridFinding,
  type GroupedHybridReport,
  type StageStatusEntry,
} from './hybrid';

const CATEGORY_LABELS: Record<SlopCategory, string> = {
  artifact: 'Artifact Debris',
  logic: 'Logic Bloat',
  security: 'Security Risk',
  'tailwind-css': 'Tailwind CSS',
  component: 'React Anti-Pattern',
  architecture: 'Architecture Violation',
};

function getCategoryLabel(category: SlopCategory): string {
  return CATEGORY_LABELS[category] || category;
}

export interface TerminalRenderOptions {
  readonly targetPath?: string;
  readonly groupedReport?: GroupedHybridReport;
  readonly aiFallbackWarning?: string;
  readonly localSkipped?: boolean;
  readonly stages?: CliStageSummary;
  readonly aiCoverage?: AiScanReport['coverage'];
  readonly coverage?: ScanCoverage;
}

function formatStageStatusTag(entry: StageStatusEntry): string {
  switch (entry.status) {
    case 'completed':
      return pc.green(pc.bold('COMPLETED'));
    case 'partial':
      return pc.yellow(pc.bold('PARTIAL'));
    case 'failed':
      return pc.red(pc.bold('FAILED'));
    case 'skipped':
      return pc.dim('SKIPPED');
    case 'not_authorized':
      return pc.yellow('NOT AUTHORIZED');
    case 'not_configured':
      return pc.dim('NOT CONFIGURED');
  }
}

function renderSnippetLinesTerminal(
  file: string,
  line: number,
  endLine: number | undefined,
  border: string,
  targetPath?: string,
  sourceCache?: Map<string, readonly string[] | null>
): string[] {
  const snippetLines = readCodeSnippetLines(
    file,
    line,
    endLine,
    targetPath,
    sourceCache
  );
  if (snippetLines.length === 0) {
    return [];
  }

  const out: string[] = [];
  for (const s of snippetLines) {
    const num = String(s.lineNumber).padStart(4, ' ');
    if (s.isHighlighted) {
      out.push(
        `  ${border}  ${pc.red('>')} ${pc.bold(pc.cyan(num))} ${pc.dim('│')} ${pc.bold(s.text)}`
      );
    } else {
      out.push(`  ${border}    ${pc.dim(`${num} │ ${s.text}`)}`);
    }
  }
  return out;
}

function renderIssueBlock(
  issue: SlopIssue,
  targetPath?: string,
  sourceCache?: Map<string, readonly string[] | null>
): string {
  const isError = issue.severity === 'error';
  const isInfo = issue.severity === 'info' || issue.severity === 'hint';
  const icon = isError ? pc.red('✖') : isInfo ? pc.cyan('ℹ') : pc.yellow('⚠');
  const colorize = isError ? pc.red : isInfo ? pc.cyan : pc.yellow;
  const label = colorize(pc.bold(`[${issue.ruleId} · ${getCategoryLabel(issue.category)}]`));

  const colSuffix = issue.location.column ? `:${issue.location.column}` : '';
  const fileRef = `${issue.location.file}:${issue.location.line}${colSuffix}`;
  const coloredFileRef = colorize(fileRef);
  const border = colorize('│');
  const fixBadge = issue.fix ? pc.green(' [auto-fixable]') : '';

  const lines: string[] = [];
  lines.push(`  ${border}  ${icon} ${label} ${coloredFileRef}${fixBadge}`);
  lines.push(...renderSnippetLinesTerminal(issue.location.file, issue.location.line, issue.location.endLine, border, targetPath, sourceCache));
  lines.push(`  ${border}  ${pc.dim(issue.message)}`);

  if (issue.remediationSuggestion) {
    lines.push(`  ${border}  ${pc.dim(pc.italic('→ ' + issue.remediationSuggestion))}`);
  }

  return lines.join('\n');
}

function renderGroupedFindingBlock(
  finding: GroupedHybridFinding,
  targetPath?: string,
  sourceCache?: Map<string, readonly string[] | null>
): string {
  const lowerSev = finding.severity.toLowerCase();
  const isError = lowerSev === 'error' || lowerSev === 'critical' || lowerSev === 'high';
  const isInfo = lowerSev === 'info' || lowerSev === 'low' || lowerSev === 'hint';
  const icon = isError ? pc.red('✖') : isInfo ? pc.cyan('ℹ') : pc.yellow('⚠');
  const colorize = isError ? pc.red : isInfo ? pc.cyan : pc.yellow;
  const border = colorize('│');

  const colSuffix = finding.column ? `:${finding.column}` : '';
  const fileRef = finding.locationApproximate
    ? `~${finding.file}:${finding.line}${colSuffix} (approx)`
    : `${finding.file}:${finding.line}${colSuffix}`;
  const lines: string[] = [];

  if (finding.primarySource === 'ai') {
    const skillName = finding.aiNotes[0]?.skillName || 'Gemini AI';
    const label = pc.cyan(pc.bold(`[AI · ${skillName}]`));
    lines.push(`  ${border}  ${icon} ${label} ${pc.cyan(fileRef)}`);
    if (!finding.locationApproximate) {
      lines.push(
        ...renderSnippetLinesTerminal(
          finding.file,
          finding.line,
          finding.endLine,
          border,
          targetPath,
          sourceCache
        )
      );
    }
    lines.push(`  ${border}  ${pc.cyan('AI:')} ${pc.bold(finding.title)} — ${finding.explanation}`);
    if (finding.suggestion) {
      lines.push(`  ${border}  ${pc.dim(pc.italic(`→ ${finding.suggestion}`))}`);
    }
    return lines.join('\n');
  }

  const catLabel = finding.category
    ? getCategoryLabel(finding.category as SlopCategory)
    : 'Analysis';
  const ruleBadge = colorize(pc.bold(`[${finding.ruleId || 'LOCAL'} · ${catLabel}]`));
  const fixBadge = finding.fixable ? pc.green(' [auto-fixable]') : '';
  const mergedBadge = finding.kind === 'merged' ? pc.cyan(' [Local + AI]') : '';

  lines.push(`  ${border}  ${icon} ${ruleBadge} ${colorize(fileRef)}${fixBadge}${mergedBadge}`);
  lines.push(...renderSnippetLinesTerminal(finding.file, finding.line, finding.endLine, border, targetPath, sourceCache));
  lines.push(`  ${border}  ${pc.dim(finding.explanation)}`);
  if (finding.suggestion) {
    lines.push(`  ${border}  ${pc.dim(pc.italic(`→ ${finding.suggestion}`))}`);
  }

  for (const note of finding.aiNotes) {
    lines.push(
      `  ${border}  ${pc.cyan(pc.bold('AI:'))} ${note.pattern} (${pc.dim(note.skillName)}) — ${note.description}`
    );
    if (note.suggestion) {
      lines.push(`  ${border}  ${pc.cyan('AI Suggestion:')} ${pc.italic(note.suggestion)}`);
    }
  }

  return lines.join('\n');
}

function formatGradeBadge(score: SlopScoreBreakdown): string {
  const label = `Slop Index: ${score.slopIndex}/100 (Grade ${score.grade})`;
  if (score.slopIndex <= 10) return pc.green(pc.bold(label));
  if (score.slopIndex <= 45) return pc.yellow(pc.bold(label));
  return pc.red(pc.bold(label));
}

/**
 * Render the full terminal scan report to stdout.
 */
export function renderTerminalReport(
  issues: SlopIssue[],
  totalFiles: number,
  durationMs: number,
  score?: SlopScoreBreakdown,
  metrics?: CodebaseMetrics,
  options?: TerminalRenderOptions
): void {
  const sourceCache = new Map<string, readonly string[] | null>();

  console.log('');
  console.log(
    pc.bold(
      options?.coverage
        ? `Scanned ${options.coverage.discoveredFiles} discovered files (${options.coverage.locallyAnalyzedFiles} locally analyzed) in ${durationMs}ms`
        : `Scanned ${totalFiles} files in ${durationMs}ms`
    )
  );

  if (options?.localSkipped) {
    console.log(pc.yellow(pc.bold('  Slop Index: N/A (Local detection skipped)')));
  } else if (options?.coverage && !options.coverage.deterministicAvailable) {
    console.log(
      pc.yellow(pc.bold('  Slop Index: N/A (No eligible JavaScript/TypeScript AST files analyzed)'))
    );
  } else {
    if (score) {
      console.log(`  ${formatGradeBadge(score)}`);
    }
    if (metrics && score) {
      console.log(
        pc.dim(
          `  Functions: ${metrics.functionCount} · Avg Complexity: ${metrics.avgCyclomaticComplexity} · Max Depth: ${metrics.maxNestingDepth} · Clones: ${metrics.duplicateBlockCount} · Auto-fixable: ${metrics.fixableIssueCount}`
        )
      );
    }
  }
  if (options?.coverage) {
    const coverage = options.coverage;
    console.log(
      pc.dim(
        `  Coverage: Discovered ${coverage.discoveredFiles} · Local ${coverage.locallyAnalyzedFiles} analyzed, ${coverage.localUnsupportedFiles} unsupported, ${coverage.localSkippedFiles} skipped, ${coverage.localFailedFiles} failed · AI ${coverage.aiAnalyzedFiles} analyzed/${coverage.aiEligibleFiles} eligible, ${coverage.aiUnsupportedFiles} unsupported, ${coverage.aiSkippedFiles} skipped, ${coverage.aiNotRequestedFiles} not requested, ${coverage.aiFailedFiles} failed · Ignored ${coverage.discoveryIgnoredFiles}`
      )
    );
  }
  if (options?.stages) {
    const stageRows: Array<[string, StageStatusEntry]> = [
      ['Compile', options.stages.compile],
      ['Local  ', options.stages.local],
      ['AI     ', options.stages.ai],
    ];
    console.log('');
    console.log(pc.bold('  Pipeline Stages:'));
    for (const [label, entry] of stageRows) {
      const detail = entry.detail ? pc.dim(` — ${entry.detail}`) : '';
      const dur = entry.durationMs > 0 ? pc.dim(` (${entry.durationMs}ms)`) : '';
      console.log(`    ${label} ${formatStageStatusTag(entry)}${dur}${detail}`);
    }
  }
  if (options?.aiCoverage) {
    const cov = options.aiCoverage;
    console.log(
      pc.cyan(
        `  AI Coverage: ${cov.successfulFiles}/${cov.selectedFiles} succeeded (${cov.coveragePercent}%) · Attempted: ${cov.attemptedFiles} · Failed: ${cov.failedFiles} · Skipped: ${cov.skippedFiles} · Eligible: ${cov.totalEligibleFiles}`
      )
    );
    if (cov.stoppedReason) {
      console.log(pc.yellow(`  AI Stopped Early: ${cov.stoppedReason}`));
    }
  }
  if (options?.aiFallbackWarning) {
    console.log(`  ${pc.yellow(`⚠ ${options.aiFallbackWarning}`)}`);
  }
  console.log('');

  if (options?.groupedReport) {
    const grouped = options.groupedReport;
    if (grouped.totalUniqueCount === 0) {
      const uncoveredFiles = options.coverage?.files.filter(
        (file) => file.localStatus !== 'analyzed' && file.aiStatus !== 'analyzed'
      ).length ?? 0;
      if (
        options.localSkipped ||
        options.aiFallbackWarning ||
        !options.coverage?.deterministicAvailable ||
        uncoveredFiles > 0
      ) {
        console.log(pc.yellow(pc.bold('• No issues reported across executed stages.')));
      } else {
        console.log(pc.green(pc.bold('✔ No issues found — your code looks clean!')));
      }
      console.log('');
      return;
    }

    console.log(
      pc.bold(
        `Found ${grouped.totalUniqueCount} unique finding${grouped.totalUniqueCount === 1 ? '' : 's'}`
      ) +
        pc.dim(
          ` (${grouped.rawLocalCount} local · ${grouped.aiOnlyCount} AI-only · ${grouped.mergedCount} merged local+AI)`
        )
    );
    console.log('');

    for (const item of grouped.findings) {
      console.log(renderGroupedFindingBlock(item, options.targetPath, sourceCache));
      console.log('');
    }

    console.log(pc.dim('────────────────────────────────────────────────────'));
    console.log('');
    console.log(pc.dim(`Completed in ${durationMs}ms`));

    const fixableCount = issues.filter((i) => Boolean(i.fix)).length;
    if (fixableCount > 0) {
      console.log('');
      console.log(
        `  Run with ${pc.bold(pc.green('--fix'))} to deterministically resolve ${pc.bold(String(fixableCount))} issue${fixableCount !== 1 ? 's' : ''} locally (0 AI calls).`
      );
    }
    console.log('');
    return;
  }

  if (issues.length === 0) {
    const uncoveredFiles = options?.coverage?.files.filter(
      (file) => file.localStatus !== 'analyzed' && file.aiStatus !== 'analyzed'
    ).length ?? 0;
    if (
      options?.localSkipped ||
      options?.aiFallbackWarning ||
      !options?.coverage?.deterministicAvailable ||
      uncoveredFiles > 0
    ) {
      console.log(pc.yellow(pc.bold('• No issues reported; analysis coverage is incomplete.')));
    } else {
      console.log(pc.green(pc.bold('✔ No issues found — your code looks clean!')));
    }
    console.log('');
    return;
  }

  const sorted = [...issues].sort((a, b) => {
    const severityOrder: Record<SlopSeverity, number> = {
      error: 0,
      warning: 1,
      info: 2,
      hint: 3,
    };
    const severityDiff = severityOrder[a.severity] - severityOrder[b.severity];
    if (severityDiff !== 0) return severityDiff;
    return a.location.file.localeCompare(b.location.file);
  });

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info' || i.severity === 'hint').length;

  const summaryParts: string[] = [];
  if (errorCount > 0) summaryParts.push(pc.red(pc.bold(`${errorCount} error${errorCount !== 1 ? 's' : ''}`)));
  if (warningCount > 0) summaryParts.push(pc.yellow(pc.bold(`${warningCount} warning${warningCount !== 1 ? 's' : ''}`)));
  if (infoCount > 0) summaryParts.push(pc.cyan(pc.bold(`${infoCount} info`)));

  console.log(
    pc.bold(`Found ${issues.length} issue${issues.length !== 1 ? 's' : ''} requiring attention:`) +
      ` (${summaryParts.join(', ')})`
  );
  console.log('');

  for (const issue of sorted) {
    console.log(renderIssueBlock(issue, options?.targetPath, sourceCache));
    console.log('');
  }

  console.log(pc.dim('────────────────────────────────────────────────────'));
  console.log('');
  console.log(pc.dim(`Completed in ${durationMs}ms`));

  const fixableCount = issues.filter((i) => Boolean(i.fix)).length;
  if (fixableCount > 0) {
    console.log('');
    console.log(
      `  Run with ${pc.bold(pc.green('--fix'))} to deterministically resolve ${pc.bold(String(fixableCount))} issue${fixableCount !== 1 ? 's' : ''} locally (0 AI calls).`
    );
  }
  console.log('');
}

/**
 * Render experimental declarative shadow-mode results in a separate terminal section.
 */
export function renderShadowTerminalReport(shadow: ShadowScanReport): void {
  console.log(pc.dim('────────────────────────────────────────────────────'));
  console.log(
    pc.magenta(
      pc.bold(
        `Shadow Mode (${shadow.packId}@${shadow.packVersion}) [experimental · excluded from score/gates]`
      )
    )
  );
  console.log(
    pc.dim(
      `  Evaluated: ${shadow.evaluatedFilesCount} · Findings: ${shadow.findings.length} · Suppressed: ${shadow.suppressedFindings.length} · Skipped: ${shadow.skippedFiles.length} · Complete: ${shadow.complete ? 'yes' : 'no'}`
    )
  );
  console.log('');

  if (!shadow.complete || shadow.incompleteFiles.length > 0) {
    console.log(
      pc.yellow(
        pc.bold(
          `⚠ Incomplete shadow analysis (${shadow.incompleteFiles.length} file${shadow.incompleteFiles.length === 1 ? '' : 's'}) — do not treat as clean:`
        )
      )
    );
    for (const inc of shadow.incompleteFiles) {
      console.log(pc.yellow(`  • ${inc.file} [${inc.reason}]: ${inc.message}`));
    }
    console.log('');
  }

  if (shadow.findings.length === 0) {
    if (shadow.complete) {
      console.log(pc.dim('  No experimental shadow findings.'));
      console.log('');
    }
    return;
  }

  for (const finding of shadow.findings) {
    console.log(renderIssueBlock(finding));
    console.log('');
  }
}

/**
 * Render pre-scan project validation results in a separate terminal section with
 * plain-English explanations, preserved original errors, and actionable suggestions.
 */
export function renderValidationTerminalReport(validation: CodeValidationReport): void {
  console.log(pc.dim('────────────────────────────────────────────────────'));
  const badge = validation.passed ? pc.green(pc.bold('PASSED')) : pc.red(pc.bold('FAILED'));
  console.log(
    pc.bold(`Code Validation: ${badge}`) +
      pc.dim(
        ` (${validation.passedCommands}/${validation.totalCommands} commands passed · ${validation.durationMs}ms${
          validation.timedOutCommands > 0 ? ` · ${validation.timedOutCommands} timed out` : ''
        })`
      )
  );
  console.log('');

  if (validation.totalCommands === 0) {
    console.log(pc.dim('  No project-local compiler, build, or test commands were detected.'));
    console.log('');
    return;
  }

  for (const cmdRes of validation.results) {
    const icon = cmdRes.passed ? pc.green('✔') : pc.red('✖');
    const meta = cmdRes.timedOut
      ? `TIMED OUT after ${cmdRes.durationMs}ms`
      : `exit ${cmdRes.exitCode ?? 'null'} · ${cmdRes.durationMs}ms`;
    console.log(`  ${icon} ${pc.bold(cmdRes.command)} ${pc.dim(`(${meta})`)}`);

    for (const diag of cmdRes.diagnostics) {
      const loc = diag.file
        ? `${diag.file}${diag.line !== undefined ? `:${diag.line}` : ''}${
            diag.column !== undefined ? `:${diag.column}` : ''
          }`
        : undefined;
      const prefix = loc ? pc.cyan(loc) + ' ' : '';
      const codeTag = diag.code ? pc.yellow(`[${diag.code}] `) : '';
      console.log(`    ${codeTag}${prefix}${diag.plainEnglish}`);
      console.log(`      ${pc.dim(`Original: ${diag.originalMessage}`)}`);
      console.log(`      ${pc.dim(pc.italic(`→ ${diag.suggestion}`))}`);
    }
  }
  console.log('');
}

/**
 * Render optional AI hotspot audit results in a separate terminal section, preserving
 * deterministic offline scoring and gate separation.
 */
export function renderAiTerminalReport(ai: AiScanReport): void {
  console.log(pc.dim('────────────────────────────────────────────────────'));
  console.log(
    pc.cyan(
      pc.bold(
        `AI Slop Audit (${ai.configuredModel ? `configured ${ai.configuredModel}` : ai.model}${ai.actualModel ? ` · successful ${ai.actualModel}` : ''} · ${ai.mode} · excluded from deterministic score)`
      )
    )
  );
  console.log(
    pc.dim(
      `  Hotspots selected: ${ai.hotspotFiles.length} · Analyzed: ${ai.analyzedFiles.length} · Findings: ${ai.findings.length} · Skills: ${ai.selectedSkills.join(', ')} · ${ai.durationMs}ms`
    )
  );
  if (ai.coverage) {
    const cov = ai.coverage;
    console.log(
      pc.dim(
        `  Coverage: ${cov.successfulFiles}/${cov.selectedFiles} (${cov.coveragePercent}%) · Attempted: ${cov.attemptedFiles} · Failed: ${cov.failedFiles} · Skipped: ${cov.skippedFiles} · Eligible: ${cov.totalEligibleFiles}`
      )
    );
    if (cov.stoppedReason) {
      console.log(pc.yellow(`  ⚠ ${cov.stoppedReason}`));
    }
  }
  console.log('');

  if (ai.hotspotFiles.length === 0) {
    console.log(pc.dim('  No AST hotspots exceeded the threshold — 0 Gemini calls made.'));
    console.log('');
    return;
  }

  for (const err of ai.errors) {
    console.log(pc.yellow(`  ⚠ ${err.file}: ${err.error}`));
  }
  if (ai.errors.length > 0) {
    console.log('');
  }

  if (ai.findings.length === 0) {
    console.log(pc.dim('  No AI slop findings reported across inspected hotspots.'));
    console.log('');
    return;
  }

  for (const finding of ai.findings) {
    const loc = finding.lineRange
      ? `~${finding.file}:${finding.lineRange.start}${
          finding.lineRange.end && finding.lineRange.end !== finding.lineRange.start
            ? `-${finding.lineRange.end}`
            : ''
        } (approx)`
      : `~${finding.file} (approx)`;
    const sevColor =
      finding.severity === 'critical' || finding.severity === 'high'
        ? pc.red
        : finding.severity === 'medium'
          ? pc.yellow
          : pc.cyan;
    console.log(
      `  ${sevColor(`[${finding.severity.toUpperCase()}]`)} ${pc.bold(finding.pattern)} ${pc.dim(`(${finding.skillName})`)}`
    );
    console.log(`    ${pc.cyan(loc)}`);
    if (finding.description) {
      console.log(`    ${finding.description}`);
    }
    if (finding.suggestion) {
      console.log(`    ${pc.dim(pc.italic(`→ ${finding.suggestion}`))}`);
    }
    console.log('');
  }
}
