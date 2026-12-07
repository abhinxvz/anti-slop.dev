import fs from 'node:fs';
import path from 'node:path';
import type {
  AiDebtAttribution,
  CodebaseMetrics,
  MaintenanceImpact,
  QualityGateResult,
  SlopIssue,
  SlopScoreBreakdown,
} from '@anti-slop/shared';
import type { AiScanReport } from '../ai';
import type { CodeValidationReport } from '../validation';
import type { ScanCoverage } from '../analysis/coverage';
import {
  buildAiCopyContextPreamble,
  formatGroupedFindingForAi,
  groupHybridFindings,
  readCodeSnippetLines,
  redactCredentials,
  type CliStageSummary,
  type GroupedHybridFinding,
  type GroupedHybridReport,
  type SnippetLine,
  type StageStatusEntry,
} from './hybrid';

export interface HtmlReportInput {
  readonly targetPath: string;
  readonly totalFiles: number;
  readonly durationMs: number;
  readonly compileDurationMs?: number;
  readonly localDurationMs?: number;
  readonly aiDurationMs?: number;
  readonly localSkipped?: boolean;
  readonly stages?: CliStageSummary;
  readonly score: SlopScoreBreakdown | null;
  readonly metrics: CodebaseMetrics;
  readonly issues: readonly SlopIssue[];
  readonly gateResult?: QualityGateResult | null;
  readonly maintenanceImpact?: MaintenanceImpact;
  readonly aiAttribution?: AiDebtAttribution;
  readonly validation?: CodeValidationReport;
  readonly ai?: AiScanReport;
  readonly aiFallbackWarning?: string;
  readonly groupedReport?: GroupedHybridReport;
  readonly coverage?: ScanCoverage;
}

const MAX_VALIDATION_STREAM_CHARS = 8000;

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createSafeFileAnchor(filePath: string, index: number): string {
  const sanitized = filePath
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `file-${index}-${sanitized || 'item'}`;
}

function getScoreTheme(slopIndex: number): {
  textClass: string;
  badgeClass: string;
} {
  if (slopIndex >= 70) {
    return { textClass: 'score-bad', badgeClass: 'badge-red' };
  }
  if (slopIndex >= 40) {
    return { textClass: 'score-warn', badgeClass: 'badge-amber' };
  }
  return { textClass: 'score-good', badgeClass: 'badge-green' };
}

function normalizeSeverityBucket(severity: string): 'error' | 'warning' | 'info' {
  const lower = severity.toLowerCase();
  if (lower === 'error' || lower === 'critical' || lower === 'high') return 'error';
  if (lower === 'warning' || lower === 'medium') return 'warning';
  return 'info';
}

function getSeverityClasses(severity: string): { badge: string; border: string } {
  const bucket = normalizeSeverityBucket(severity);
  if (bucket === 'error') return { badge: 'badge-red', border: 'sev-error' };
  if (bucket === 'warning') return { badge: 'badge-amber', border: 'sev-warning' };
  return { badge: 'badge-cyan', border: 'sev-info' };
}

function renderSnippetLineText(
  line: SnippetLine,
  finding: GroupedHybridFinding
): string {
  const raw = line.text;
  if (
    !line.isHighlighted ||
    finding.line !== line.lineNumber ||
    !finding.column ||
    finding.column < 1 ||
    finding.column > raw.length + 1
  ) {
    return escapeHtml(raw);
  }

  const startIdx = Math.max(0, finding.column - 1);
  const endCol =
    finding.endLine && finding.endLine !== finding.line
      ? raw.length
      : finding.endColumn && finding.endColumn > finding.column
        ? Math.min(raw.length, finding.endColumn - 1)
        : Math.min(raw.length, startIdx + 1);

  if (endCol <= startIdx) {
    return escapeHtml(raw);
  }

  const prefix = escapeHtml(raw.slice(0, startIdx));
  const hit = escapeHtml(raw.slice(startIdx, endCol));
  const suffix = escapeHtml(raw.slice(endCol));
  return `${prefix}<mark class="code-hit">${hit}</mark>${suffix}`;
}

function renderSnippetBlockHtml(
  lines: readonly SnippetLine[],
  finding: GroupedHybridFinding
): string {
  if (lines.length === 0) {
    return '';
  }
  const rows = lines
    .map((line) => {
      const cls = line.isHighlighted ? 'code-line is-hit' : 'code-line';
      const marker = line.isHighlighted ? '&gt;' : ' ';
      return `<div class="${cls}"><span class="line-no">${marker} ${line.lineNumber}</span><span class="line-code">${renderSnippetLineText(line, finding)}</span></div>`;
    })
    .join('');

  return `<pre class="snippet mono">${rows}</pre>`;
}

function renderCodeContextHtml(
  finding: GroupedHybridFinding,
  targetPath: string,
  sourceCache: Map<string, readonly string[] | null>
): string {
  if (finding.locationApproximate) {
    return '<div class="muted mono approx-note">Approximate AI location — snippet omitted until verified against exact source lines.</div>';
  }

  const shortLines = readCodeSnippetLines(
    finding.file,
    finding.line,
    finding.endLine,
    targetPath,
    sourceCache,
    { contextBefore: 1, contextAfter: 1, maxLines: 5 }
  );
  if (shortLines.length === 0) {
    return '';
  }

  const expandedLines = readCodeSnippetLines(
    finding.file,
    finding.line,
    finding.endLine,
    targetPath,
    sourceCache,
    { contextBefore: 8, contextAfter: 8, maxLines: 17 }
  );

  const shortHtml = renderSnippetBlockHtml(shortLines, finding);
  const expandToggle =
    expandedLines.length > shortLines.length
      ? `<details class="code-expand"><summary class="mono link-summary">Expand surrounding context (${expandedLines.length} lines)</summary>${renderSnippetBlockHtml(expandedLines, finding)}</details>`
      : '';

  return `${shortHtml}${expandToggle}`;
}

function truncateStream(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.length <= MAX_VALIDATION_STREAM_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_VALIDATION_STREAM_CHARS)}\n... [truncated ${trimmed.length - MAX_VALIDATION_STREAM_CHARS} chars]`;
}

function renderValidationSection(validation?: CodeValidationReport): string {
  if (!validation) {
    return `
    <section class="card" id="validation-section">
      <h2>
        <span>Code Validation</span>
        <span class="badge mono">NOT EXECUTED</span>
      </h2>
      <div class="muted">Project compiler, build, and test validation was not executed (pass <span class="mono">--validate --authorize-validation</span> to enable pre-scan checks).</div>
    </section>`;
  }

  const statusBadge = validation.passed
    ? '<span class="badge mono badge-green">PASSED</span>'
    : '<span class="badge mono badge-red">FAILED</span>';

  const commandBlocks =
    validation.results.length === 0
      ? '<div class="muted mono">No project-local compiler, build, or test commands were detected.</div>'
      : validation.results
          .map((res) => {
            const cmdBadge = res.passed
              ? '<span class="badge mono badge-green">OK · exit 0</span>'
              : res.timedOut
                ? '<span class="badge mono badge-red">TIMEOUT</span>'
                : `<span class="badge mono badge-red">EXIT ${res.exitCode ?? 'null'}</span>`;

            const diagHtml = res.diagnostics
              .map((d) => {
                const loc = d.file
                  ? `${d.file}${d.line !== undefined ? `:${d.line}` : ''}${d.column !== undefined ? `:${d.column}` : ''}`
                  : '';
                return `
                  <div class="val-diag">
                    <div class="val-diag-head">
                      ${d.code ? `<span class="badge mono badge-amber">${escapeHtml(d.code)}</span>` : ''}
                      ${loc ? `<span class="mono muted">${escapeHtml(loc)}</span>` : ''}
                      <span>${escapeHtml(redactCredentials(d.plainEnglish))}</span>
                    </div>
                    <div class="muted mono val-orig">Original: ${escapeHtml(redactCredentials(d.originalMessage))}</div>
                    <div class="issue-fix mono">→ ${escapeHtml(redactCredentials(d.suggestion))}</div>
                  </div>`;
              })
              .join('');

            const stdoutText = redactCredentials(truncateStream(res.stdout));
            const stderrText = redactCredentials(truncateStream(res.stderr));
            const streamBlocks = [
              stdoutText
                ? `<details class="stream-block"><summary class="mono muted">stdout (${res.stdout.length} chars)</summary><pre class="snippet mono">${escapeHtml(stdoutText)}</pre></details>`
                : '',
              stderrText
                ? `<details class="stream-block"><summary class="mono muted">stderr (${res.stderr.length} chars)</summary><pre class="snippet mono">${escapeHtml(stderrText)}</pre></details>`
                : '',
            ]
              .filter(Boolean)
              .join('');

            return `
              <div class="val-cmd-card ${res.passed ? 'sev-info' : 'sev-error'}">
                <div class="issue-header">
                  <span class="issue-title mono">${escapeHtml(res.command)}</span>
                  <div class="pill-row">
                    ${cmdBadge}
                    <span class="muted mono">${res.durationMs}ms</span>
                  </div>
                </div>
                ${diagHtml}
                ${streamBlocks}
              </div>`;
          })
          .join('');

  return `
    <section class="card" id="validation-section">
      <h2>
        <span>Code Validation (${validation.passedCommands}/${validation.totalCommands} passed · ${validation.durationMs}ms)</span>
        ${statusBadge}
      </h2>
      <div class="issue-list">${commandBlocks}</div>
    </section>`;
}

function formatStageBadgeHtml(entry: StageStatusEntry): string {
  switch (entry.status) {
    case 'completed':
      return '<span class="badge mono badge-green">COMPLETED</span>';
    case 'partial':
      return '<span class="badge mono badge-amber">PARTIAL</span>';
    case 'failed':
      return '<span class="badge mono badge-red">FAILED</span>';
    case 'skipped':
      return '<span class="badge mono">SKIPPED</span>';
    case 'not_authorized':
      return '<span class="badge mono badge-amber">NOT AUTHORIZED</span>';
    case 'not_configured':
      return '<span class="badge mono">NOT CONFIGURED</span>';
  }
}

function renderPipelineStagesSection(stages?: CliStageSummary): string {
  if (!stages) {
    return '';
  }

  const stageItems: Array<[string, StageStatusEntry]> = [
    ['1. Compile / Validation', stages.compile],
    ['2. Local AST Detection', stages.local],
    ['3. Gemini AI Audit', stages.ai],
  ];

  const cards = stageItems
    .map(
      ([label, entry]) => `
        <div class="stat-card">
          <div class="issue-header" style="margin-bottom:6px;">
            <span class="stat-label mono">${escapeHtml(label)}</span>
            ${formatStageBadgeHtml(entry)}
          </div>
          <div class="muted mono" style="font-size:12px;">${escapeHtml(entry.detail || entry.status)}${entry.durationMs > 0 ? ` · ${entry.durationMs}ms` : ''}</div>
        </div>`
    )
    .join('');

  return `<section class="grid-audit">${cards}</section>`;
}

function renderAuditSummaryCards(input: HtmlReportInput): string {
  // 1. Quality Gate & Maintenance Impact
  const gateUnavailable = !input.score || input.coverage?.deterministicAvailable === false;
  const gateBadge = input.localSkipped
    ? '<span class="badge mono badge-amber">LOCAL SKIPPED</span>'
    : gateUnavailable
      ? '<span class="badge mono badge-amber">NOT AVAILABLE</span>'
    : input.gateResult
      ? input.gateResult.passed
        ? '<span class="badge mono badge-green">PASSED</span>'
        : '<span class="badge mono badge-red">FAILED</span>'
      : '<span class="badge mono">NOT EVALUATED</span>';

  const gateRows = input.localSkipped
    ? '<div class="muted">Quality gate &amp; deterministic local score omitted because local detection was skipped.</div>'
    : gateUnavailable
      ? '<div class="muted">Quality gate unavailable: no eligible JavaScript/TypeScript AST files were analyzed.</div>'
    : input.gateResult && input.gateResult.checks.length > 0
      ? `<table class="compact-table">
          <thead><tr><th>Check</th><th>Actual</th><th>Limit</th><th>Status</th></tr></thead>
          <tbody>
            ${input.gateResult.checks
              .map(
                (c) => `<tr>
                  <td class="mono">${escapeHtml(c.name)}</td>
                  <td class="mono">${escapeHtml(String(c.actual))}</td>
                  <td class="mono">${escapeHtml(String(c.threshold))}</td>
                  <td><span class="badge mono ${c.passed ? 'badge-green' : 'badge-red'}">${c.passed ? 'PASS' : 'FAIL'}</span></td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>`
      : '<div class="muted">No quality gate thresholds triggered.</div>';

  const maintHtml =
    !input.localSkipped && !gateUnavailable && input.maintenanceImpact
      ? `<div class="kv-grid mono">
        <div><span class="muted">Risk</span> <strong>${escapeHtml(input.maintenanceImpact.riskLevel.toUpperCase())}</strong></div>
        <div><span class="muted">Est. Debt</span> <strong>${input.maintenanceImpact.estimatedDebtHours}h</strong></div>
        <div><span class="muted">Annual</span> <strong>${input.maintenanceImpact.annualMaintenanceHours}h/yr</strong></div>
        <div><span class="muted">New Issues</span> <strong>${input.maintenanceImpact.newIssuesCount}</strong></div>
        ${input.aiAttribution ? `<div><span class="muted">AI Debt Score</span> <strong>${input.aiAttribution.aiDebtScore}/100</strong></div>` : ''}
      </div>`
      : gateUnavailable && !input.localSkipped
        ? '<div class="muted">Maintenance estimates unavailable without locally analyzed files.</div>'
        : '';

  // 2. Architecture & Codebase Metrics
  const archViolations = input.metrics.architectureViolationCount ?? 0;
  const metricsHtml = input.localSkipped
    ? '<div class="muted">AST complexity &amp; clone metrics unavailable when local detection is skipped.</div>'
    : gateUnavailable
      ? '<div class="muted">AST complexity &amp; clone metrics unavailable: no eligible JavaScript/TypeScript files were analyzed.</div>'
      : `
    <div class="kv-grid mono">
      <div><span class="muted">Arch Violations</span> <strong>${archViolations}</strong></div>
      <div><span class="muted">Clones</span> <strong>${input.metrics.duplicateBlockCount}</strong></div>
      <div><span class="muted">Functions</span> <strong>${input.metrics.functionCount}</strong></div>
      <div><span class="muted">Avg Complexity</span> <strong>${input.metrics.avgCyclomaticComplexity}</strong></div>
      <div><span class="muted">Max Complexity</span> <strong>${input.metrics.maxCyclomaticComplexity}</strong></div>
      <div><span class="muted">Max Nesting</span> <strong>${input.metrics.maxNestingDepth}</strong></div>
      <div><span class="muted">Narrator Comments</span> <strong>${input.metrics.narratorCommentCount}</strong></div>
      <div><span class="muted">Fixable Local</span> <strong>${input.metrics.fixableIssueCount}</strong></div>
    </div>`;

  // 3. AI Coverage & Errors
  const aiStage = input.stages?.ai;
  const aiStatusBadge = input.aiFallbackWarning
    ? '<span class="badge mono badge-amber">PARTIAL / FALLBACK</span>'
    : aiStage
      ? `${formatStageBadgeHtml(aiStage)}${input.ai ? ` <span class="badge mono badge-cyan">${escapeHtml(input.ai.model)}</span>` : ''}`
      : input.ai
        ? `<span class="badge mono badge-cyan">${escapeHtml(input.ai.model)}</span>`
        : '<span class="badge mono">NOT RUN</span>';

  const cov = input.ai?.coverage;
  const aiBody = input.ai
    ? `<div class="kv-grid mono">
        <div><span class="muted">Mode</span> <strong>${escapeHtml(input.ai.mode)}${cov?.deep ? ' (deep)' : ''}${cov?.localBypassed ? ' (AI-only)' : ''}</strong></div>
        <div><span class="muted">Skills</span> <strong>${escapeHtml(input.ai.selectedSkills.join(', '))}</strong></div>
        <div><span class="muted">Selected</span> <strong>${cov?.selectedFiles ?? input.ai.hotspotFiles.length}</strong></div>
        <div><span class="muted">Attempted</span> <strong>${cov?.attemptedFiles ?? input.ai.hotspotFiles.length}</strong></div>
        <div><span class="muted">Succeeded</span> <strong>${cov?.successfulFiles ?? input.ai.analyzedFiles.length}</strong></div>
        <div><span class="muted">Failed / Skipped</span> <strong>${cov ? `${cov.failedFiles} / ${cov.skippedFiles}` : `${input.ai.errors.length} / 0`}</strong></div>
        <div><span class="muted">Coverage</span> <strong>${cov ? `${cov.coveragePercent}%` : '—'}</strong></div>
        <div><span class="muted">Clean Sampled</span> <strong>${(input.ai.cleanSampleFiles ?? []).length}</strong></div>
        <div><span class="muted">AI Findings</span> <strong>${input.ai.findings.length}</strong></div>
        <div><span class="muted">AI Duration</span> <strong>${input.ai.durationMs}ms</strong></div>
      </div>
      ${
        cov?.stoppedReason
          ? `<div class="muted mono" style="margin-top:6px;">⚠ ${escapeHtml(cov.stoppedReason)}</div>`
          : ''
      }
      ${
        input.ai.errors.length > 0
          ? `<div class="ai-errors">${input.ai.errors
              .map(
                (e) =>
                  `<div class="muted mono">⚠ ${escapeHtml(e.file)}: ${escapeHtml(e.error)}</div>`
              )
              .join('')}</div>`
          : ''
      }`
    : aiStage
      ? `<div class="muted">${escapeHtml(aiStage.detail || aiStage.status)}</div>`
      : '<div class="muted">Offline-only scan completed with 0 AI network calls.</div>';

  return `
    <div class="grid-audit">
      <section class="card">
        <h2><span>Quality Gate &amp; Debt</span>${gateBadge}</h2>
        ${maintHtml}
        ${gateRows}
      </section>
      <section class="card">
        <h2><span>Architecture &amp; Complexity</span><span class="badge mono">${input.localSkipped ? 'SKIPPED' : gateUnavailable ? 'UNAVAILABLE' : `${input.metrics.codeLines} LOC`}</span></h2>
        ${metricsHtml}
      </section>
      <section class="card">
        <h2><span>AI Audit Coverage</span>${aiStatusBadge}</h2>
        ${aiBody}
      </section>
    </div>`;
}

function renderCoverageSection(coverage?: ScanCoverage): string {
  if (!coverage) return '';
  const rows = coverage.files.slice(0, 100).map((file) => `
    <tr>
      <td class="mono">${escapeHtml(file.file)}</td>
      <td>${escapeHtml(file.localStatus)}</td>
      <td>${escapeHtml(file.aiStatus)}</td>
    </tr>`).join('');
  return `<section class="card">
    <h2>Language Coverage</h2>
    <p class="muted mono">Discovered ${coverage.discoveredFiles} · Local: ${coverage.locallyAnalyzedFiles} analyzed, ${coverage.localUnsupportedFiles} unsupported, ${coverage.localSkippedFiles} skipped, ${coverage.localFailedFiles} failed · AI: ${coverage.aiAnalyzedFiles} analyzed, ${coverage.aiEligibleFiles} eligible, ${coverage.aiUnsupportedFiles} unsupported, ${coverage.aiSkippedFiles} skipped, ${coverage.aiNotRequestedFiles} not requested, ${coverage.aiFailedFiles} failed · Discovery ignored ${coverage.discoveryIgnoredFiles}</p>
    <div class="table-wrap"><table class="compact-table">
      <thead><tr><th>File</th><th>Deterministic</th><th>AI</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${coverage.files.length > 100 ? `<p class="muted">Showing first 100 of ${coverage.files.length} files; JSON report contains the full list.</p>` : ''}
  </section>`;
}

function renderFindingCard(
  finding: GroupedHybridFinding,
  targetPath: string,
  sourceCache: Map<string, readonly string[] | null>
): string {
  const sev = getSeverityClasses(finding.severity);
  const sevBucket = normalizeSeverityBucket(finding.severity);
  const ruleKey = finding.ruleId || finding.title;
  const categoryKey = finding.category || 'general';
  const locText = finding.locationApproximate
    ? `~${finding.file}:${finding.line}${finding.column ? `:${finding.column}` : ''} (approx)`
    : `${finding.file}:${finding.line}${finding.column ? `:${finding.column}` : ''}`;

  const sourceLabel =
    finding.kind === 'merged'
      ? 'Local + AI'
      : finding.kind === 'ai-only'
        ? 'AI'
        : 'Local AST';
  const sourceBadgeCls =
    finding.kind === 'merged'
      ? 'badge-green'
      : finding.kind === 'ai-only'
        ? 'badge-cyan'
        : '';

  const aiBlock =
    finding.kind === 'merged' && finding.aiNotes.length > 0
      ? finding.aiNotes
          .map(
            (note) => `
          <div class="ai-note">
            <div class="ai-note-title mono">AI: ${escapeHtml(note.pattern)} <span class="muted">(${escapeHtml(note.skillName)})</span></div>
            <div class="issue-desc">${escapeHtml(note.description)}</div>
            ${note.suggestion ? `<div class="issue-fix mono">AI Suggestion: ${escapeHtml(note.suggestion)}</div>` : ''}
          </div>`
          )
          .join('')
      : '';

  const snippetHtml = renderCodeContextHtml(finding, targetPath, sourceCache);
  const aiExportXml = escapeHtml(formatGroupedFindingForAi(finding));
  const searchTokens = escapeHtml(
    `${finding.file} ${ruleKey} ${categoryKey} ${finding.title} ${finding.explanation} ${finding.suggestion} ${finding.aiNotes
      .map((n) => `${n.skillName} ${n.pattern} ${n.description} ${n.suggestion}`)
      .join(' ')}`.toLowerCase()
  );

  // Collapsed by default (<details> without `open`). Initially visible summary contains
  // only title, severity, category, source, location, View Details trigger, and Copy for AI button.
  return `
    <details class="issue-item ${sev.border}"
      data-sev="${sevBucket}"
      data-kind="${finding.kind}"
      data-fixable="${finding.fixable ? 'fixable' : 'manual'}"
      data-category="${escapeHtml(categoryKey)}"
      data-rule="${escapeHtml(ruleKey)}"
      data-file="${escapeHtml(finding.file)}"
      data-text="${searchTokens}"
      data-ai-xml="${aiExportXml}">
      <summary class="issue-summary">
        <div class="summary-left">
          <span class="badge mono ${sev.badge}">${escapeHtml(finding.severity.toUpperCase())}</span>
          <span class="badge mono">${escapeHtml(categoryKey)}</span>
          <span class="badge mono ${sourceBadgeCls}">${sourceLabel}</span>
          <span class="issue-title">${finding.kind === 'ai-only' ? 'AI: ' : ''}${escapeHtml(finding.title)}</span>
        </div>
        <div class="summary-right">
          <span class="muted mono loc-label">${escapeHtml(locText)}</span>
          <span class="details-pill mono">View Details</span>
          <button type="button" class="copy-btn mono" data-copy-finding="1" title="Copy finding for AI">📋 Copy for AI</button>
        </div>
      </summary>
      <div class="issue-body">
        <div class="issue-desc">${finding.kind === 'ai-only' ? 'AI: ' : ''}${escapeHtml(finding.explanation)}</div>
        ${finding.suggestion ? `<div class="issue-fix mono">→ ${escapeHtml(finding.suggestion)}</div>` : ''}
        ${aiBlock}
        ${snippetHtml}
      </div>
    </details>`;
}

const STANDALONE_HTML_CSS = `
  :root {
    --bg: #0A0A0B;
    --card: #121214;
    --card-hover: #18181B;
    --secondary: #1F1F22;
    --fg: #F5F5F4;
    --muted: #A1A1AA;
    --border: #27272A;
    --green: #39FF88;
    --green-dim: rgba(57, 255, 136, 0.12);
    --green-border: rgba(57, 255, 136, 0.3);
    --red: #EF4444;
    --red-dim: rgba(239, 68, 68, 0.15);
    --amber: #F59E0B;
    --amber-dim: rgba(245, 158, 11, 0.15);
    --cyan: #38BDF8;
    --cyan-dim: rgba(56, 189, 248, 0.15);
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  html, body { max-width: 100%; overflow-x: hidden; }
  body {
    margin: 0;
    padding: 20px;
    background-color: var(--bg);
    background-image: radial-gradient(circle at 1px 1px, rgba(255, 255, 255, 0.05) 1px, transparent 0);
    background-size: 24px 24px;
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.5;
  }
  a { color: var(--green); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .container { max-width: 1240px; width: 100%; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; min-width: 0; }
  .container > *, .layout-split > *, .grid-audit > * { min-width: 0; max-width: 100%; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
  .brand { display: inline-flex; align-items: center; gap: 10px; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--green); }
  .brand-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--green); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px; min-width: 0; }
  .hero-card { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; }
  h1 { margin: 0 0 6px 0; font-size: 21px; font-weight: 700; color: var(--fg); word-break: break-word; }
  h2 { margin: 0 0 12px 0; font-size: 14.5px; font-weight: 600; color: var(--fg); display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .muted { color: var(--muted); font-size: 12.5px; }
  .score-ring { display: flex; align-items: baseline; flex-wrap: wrap; gap: 10px; }
  .score-value { font-size: 38px; font-weight: 800; line-height: 1; }
  .score-good { color: var(--green); }
  .score-warn { color: var(--amber); }
  .score-bad { color: var(--red); }
  .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
  .grid-audit { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
  .kv-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 8px 12px; font-size: 12px; margin-bottom: 10px; }
  .stat-card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px; min-width: 0; }
  .stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 4px; }
  .stat-value { font-size: 22px; font-weight: 700; color: var(--fg); }
  .badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--border); background: var(--secondary); color: var(--muted); white-space: nowrap; }
  .badge-green { background: var(--green-dim); border-color: var(--green-border); color: var(--green); }
  .badge-amber { background: var(--amber-dim); border-color: rgba(245, 158, 11, 0.35); color: var(--amber); }
  .badge-red { background: var(--red-dim); border-color: rgba(239, 68, 68, 0.35); color: var(--red); }
  .badge-cyan { background: var(--cyan-dim); border-color: rgba(56, 189, 248, 0.35); color: var(--cyan); }
  .layout-split { display: grid; grid-template-columns: 260px 1fr; gap: 16px; align-items: start; }
  @media (max-width: 900px) { .layout-split { grid-template-columns: 1fr; } .file-nav { position: static !important; max-height: none !important; } }
  .file-nav { position: sticky; top: 16px; max-height: 78vh; overflow: auto; }
  .nav-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
  .nav-link { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 9px; border-radius: 8px; font-size: 12px; color: var(--fg); border: 1px solid transparent; min-width: 0; }
  .nav-link-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .nav-link:hover { background: var(--secondary); border-color: var(--border); text-decoration: none; }
  .file-section { margin-bottom: 14px; border: 1px solid var(--border); border-radius: 10px; background: #0E0E11; min-width: 0; }
  .file-heading { list-style: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 14px; background: var(--secondary); border-radius: 9px; cursor: pointer; font-size: 13px; font-weight: 600; min-width: 0; }
  .file-heading::-webkit-details-marker { display: none; }
  .file-heading-name { overflow-wrap: anywhere; min-width: 0; }
  .file-findings-wrap { padding: 10px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .issue-list { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .issue-item { background: #0B0B0E; border: 1px solid var(--border); border-left-width: 3px; border-radius: 9px; min-width: 0; max-width: 100%; }
  .issue-item.sev-error { border-left-color: var(--red); }
  .issue-item.sev-warning { border-left-color: var(--amber); }
  .issue-item.sev-info { border-left-color: var(--cyan); }
  .issue-summary { list-style: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; cursor: pointer; min-width: 0; }
  .issue-summary::-webkit-details-marker { display: none; }
  .summary-left { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1 1 320px; }
  .summary-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .issue-title { font-weight: 600; font-size: 13px; color: var(--fg); overflow-wrap: anywhere; }
  .loc-label { overflow-wrap: anywhere; font-size: 11.5px; }
  .details-pill { font-size: 11px; color: var(--muted); padding: 2px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--secondary); }
  details.issue-item[open] > .issue-summary .details-pill { color: var(--green); border-color: var(--green-border); }
  .issue-body { padding: 0 12px 12px 12px; border-top: 1px solid #1C1C21; margin-top: 2px; padding-top: 10px; min-width: 0; }
  .issue-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
  .issue-desc { font-size: 12.5px; color: var(--muted); margin-bottom: 8px; overflow-wrap: anywhere; }
  .issue-fix { font-size: 12px; color: var(--green); background: var(--green-dim); border: 1px solid var(--green-border); border-radius: 6px; padding: 7px 10px; margin-bottom: 8px; overflow-wrap: anywhere; }
  .ai-note { margin-top: 8px; margin-bottom: 8px; padding: 9px 11px; border-radius: 8px; background: var(--cyan-dim); border: 1px solid rgba(56, 189, 248, 0.3); }
  .ai-note-title { font-size: 12px; font-weight: 600; color: var(--cyan); margin-bottom: 4px; overflow-wrap: anywhere; }
  .snippet { margin: 8px 0 0 0; padding: 8px 0; background: #070709; border: 1px solid var(--border); border-radius: 8px; overflow-x: auto; max-width: 100%; font-size: 12px; line-height: 1.45; }
  .code-line { display: flex; gap: 10px; padding: 1px 12px; white-space: pre; min-width: max-content; }
  .issue-item.sev-error .code-line.is-hit { background: var(--red-dim); border-left: 2px solid var(--red); }
  .issue-item.sev-warning .code-line.is-hit { background: var(--amber-dim); border-left: 2px solid var(--amber); }
  .issue-item.sev-info .code-line.is-hit { background: var(--cyan-dim); border-left: 2px solid var(--cyan); }
  .issue-item.sev-error mark.code-hit { background: rgba(239, 68, 68, 0.35); color: var(--fg); border-radius: 3px; padding: 0 2px; }
  .issue-item.sev-warning mark.code-hit { background: rgba(245, 158, 11, 0.35); color: var(--fg); border-radius: 3px; padding: 0 2px; }
  .issue-item.sev-info mark.code-hit { background: rgba(56, 189, 248, 0.35); color: var(--fg); border-radius: 3px; padding: 0 2px; }
  .line-no { min-width: 44px; color: var(--muted); user-select: none; }
  .code-expand, .stream-block { margin-top: 8px; }
  .link-summary { font-size: 11.5px; color: var(--green); cursor: pointer; }
  .approx-note { margin-top: 6px; padding: 6px 10px; border-radius: 6px; background: var(--amber-dim); color: var(--amber); font-size: 11.5px; }
  .toolbar { display: flex; flex-direction: column; gap: 10px; margin-bottom: 14px; }
  .toolbar-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .search-input, .filter-select { background: #0A0A0B; border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; color: var(--fg); font-size: 12px; outline: none; max-width: 100%; }
  .search-input { flex: 1 1 200px; min-width: 160px; }
  .filter-select { flex: 0 1 190px; min-width: 130px; }
  .search-input:focus, .filter-select:focus { border-color: var(--green); }
  .pill-row, .filter-pills { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .pill, .copy-btn { padding: 4px 10px; border-radius: 999px; font-size: 11px; border: 1px solid var(--border); background: var(--secondary); color: var(--muted); cursor: pointer; }
  .copy-btn { border-radius: 6px; color: var(--fg); }
  .copy-btn:hover { border-color: var(--green-border); color: var(--green); }
  .pill.active { background: var(--green-dim); border-color: var(--green-border); color: var(--green); }
  .compact-table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 6px; display: block; overflow-x: auto; }
  .compact-table th, .compact-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #1E1E24; }
  .val-cmd-card { background: #0F0F12; border: 1px solid var(--border); border-left-width: 3px; border-radius: 9px; padding: 12px; }
  .val-cmd-card.sev-error { border-left-color: var(--red); }
  .val-cmd-card.sev-info { border-left-color: var(--green); }
  .val-diag { margin-top: 8px; display: flex; flex-direction: column; gap: 5px; }
  .val-diag-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12.5px; }
  .val-orig { font-size: 11.5px; overflow-wrap: anywhere; }
  .ai-errors { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
  .warn-banner { background: var(--amber-dim); border: 1px solid rgba(245, 158, 11, 0.35); color: var(--amber); border-radius: 10px; padding: 10px 14px; font-size: 13px; overflow-wrap: anywhere; }
  .empty-state { text-align: center; padding: 24px 16px; color: var(--green); background: var(--green-dim); border: 1px dashed var(--green-border); border-radius: 10px; font-size: 13px; }
  .copy-modal { position: fixed; inset: 0; background: rgba(0,0,0,0.72); display: none; align-items: center; justify-content: center; padding: 16px; z-index: 9999; }
  .copy-modal.open { display: flex; }
  .copy-modal-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; max-width: 720px; width: 100%; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
  .copy-modal-textarea { width: 100%; height: 220px; background: #070709; color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-size: 12px; }
`;

const STANDALONE_HTML_SCRIPT = `
(function () {
  var activeSev = 'all';
  var activeKind = 'all';
  var activeFixable = 'all';
  var searchBox = document.getElementById('searchBox');
  var catSelect = document.getElementById('filterCategory');
  var ruleSelect = document.getElementById('filterRule');
  var fileSelect = document.getElementById('filterFile');
  var countLabel = document.getElementById('visibleCountLabel');
  var emptyState = document.getElementById('filterEmptyState');

  function getCards() {
    return document.querySelectorAll('#findingsContainer details.issue-item');
  }

  function applyFilters() {
    var q = searchBox ? searchBox.value.toLowerCase().trim() : '';
    var catVal = catSelect ? catSelect.value : 'all';
    var ruleVal = ruleSelect ? ruleSelect.value : 'all';
    var fileVal = fileSelect ? fileSelect.value : 'all';

    var cards = getCards();
    var visibleCount = 0;

    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var sev = card.getAttribute('data-sev') || '';
      var kind = card.getAttribute('data-kind') || '';
      var fixable = card.getAttribute('data-fixable') || '';
      var cat = card.getAttribute('data-category') || '';
      var rule = card.getAttribute('data-rule') || '';
      var file = card.getAttribute('data-file') || '';
      var text = card.getAttribute('data-text') || '';

      var ok =
        (activeSev === 'all' || sev === activeSev) &&
        (activeKind === 'all' || kind === activeKind) &&
        (activeFixable === 'all' || fixable === activeFixable) &&
        (catVal === 'all' || cat === catVal) &&
        (ruleVal === 'all' || rule === ruleVal) &&
        (fileVal === 'all' || file === fileVal) &&
        (!q || text.indexOf(q) !== -1);

      card.style.display = ok ? '' : 'none';
      if (ok) visibleCount++;
    }

    var sections = document.querySelectorAll('#findingsContainer details.file-section');
    var visibleFiles = 0;
    for (var j = 0; j < sections.length; j++) {
      var sec = sections[j];
      var secFile = sec.getAttribute('data-section-file') || '';
      var secCards = sec.querySelectorAll('details.issue-item');
      var matchesFile = fileVal === 'all' || secFile === fileVal;
      var hasVisibleCard = false;
      for (var k = 0; k < secCards.length; k++) {
        if (secCards[k].style.display !== 'none') {
          hasVisibleCard = true;
          break;
        }
      }
      var isCleanDefault =
        secCards.length === 0 &&
        matchesFile &&
        activeSev === 'all' &&
        activeKind === 'all' &&
        activeFixable === 'all' &&
        catVal === 'all' &&
        ruleVal === 'all' &&
        !q;

      var showSec = matchesFile && (hasVisibleCard || isCleanDefault);
      sec.style.display = showSec ? '' : 'none';
      if (showSec) visibleFiles++;
    }

    if (countLabel) {
      countLabel.textContent = 'Showing ' + visibleCount + ' of ' + cards.length + ' findings (' + visibleFiles + ' file sections)';
    }
    if (emptyState) {
      emptyState.style.display = (cards.length > 0 && visibleCount === 0) ? '' : 'none';
    }
  }

  function resetAllFilters() {
    activeSev = 'all';
    activeKind = 'all';
    activeFixable = 'all';
    if (searchBox) searchBox.value = '';
    if (catSelect) catSelect.value = 'all';
    if (ruleSelect) ruleSelect.value = 'all';
    if (fileSelect) fileSelect.value = 'all';
    var pills = document.querySelectorAll('.pill[data-filter-sev], .pill[data-filter-kind], .pill[data-filter-fixable]');
    for (var p = 0; p < pills.length; p++) {
      var pill = pills[p];
      var isAll =
        pill.getAttribute('data-filter-sev') === 'all' ||
        pill.getAttribute('data-filter-kind') === 'all' ||
        pill.getAttribute('data-filter-fixable') === 'all';
      if (isAll) pill.classList.add('active');
      else pill.classList.remove('active');
    }
    applyFilters();
  }

  function bindPillGroup(attrName, onSelect) {
    var btns = document.querySelectorAll('[' + attrName + ']');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', function () {
        var val = this.getAttribute(attrName) || 'all';
        for (var x = 0; x < btns.length; x++) btns[x].classList.remove('active');
        this.classList.add('active');
        onSelect(val);
        applyFilters();
      });
    }
  }

  bindPillGroup('data-filter-sev', function (v) { activeSev = v; });
  bindPillGroup('data-filter-kind', function (v) { activeKind = v; });
  bindPillGroup('data-filter-fixable', function (v) { activeFixable = v; });

  if (searchBox) searchBox.addEventListener('input', applyFilters);
  if (catSelect) catSelect.addEventListener('change', applyFilters);
  if (ruleSelect) ruleSelect.addEventListener('change', applyFilters);
  if (fileSelect) fileSelect.addEventListener('change', applyFilters);

  var resetBtns = document.querySelectorAll('[data-reset-filters]');
  for (var r = 0; r < resetBtns.length; r++) {
    resetBtns[r].addEventListener('click', resetAllFilters);
  }

  var toggleFilesBtn = document.getElementById('toggleAllFilesBtn');
  if (toggleFilesBtn) {
    toggleFilesBtn.addEventListener('click', function () {
      var secs = document.querySelectorAll('#findingsContainer details.file-section');
      var anyOpen = false;
      for (var i = 0; i < secs.length; i++) { if (secs[i].open) { anyOpen = true; break; } }
      for (var j = 0; j < secs.length; j++) secs[j].open = !anyOpen;
      this.textContent = anyOpen ? 'Expand All Files' : 'Collapse All Files';
    });
  }

  var toggleFindingsBtn = document.getElementById('toggleAllFindingsBtn');
  if (toggleFindingsBtn) {
    toggleFindingsBtn.addEventListener('click', function () {
      var cards = getCards();
      var anyOpen = false;
      for (var i = 0; i < cards.length; i++) { if (cards[i].open) { anyOpen = true; break; } }
      for (var j = 0; j < cards.length; j++) cards[j].open = !anyOpen;
      this.textContent = anyOpen ? 'Expand All Findings' : 'Collapse All Findings';
    });
  }

  function showManualCopyModal(text) {
    var modal = document.getElementById('copyFallbackModal');
    var ta = document.getElementById('copyFallbackTextarea');
    if (modal && ta) {
      ta.value = text;
      modal.classList.add('open');
      ta.focus();
      ta.select();
    }
  }

  var closeModalBtn = document.getElementById('closeCopyModalBtn');
  if (closeModalBtn) {
    closeModalBtn.addEventListener('click', function () {
      var modal = document.getElementById('copyFallbackModal');
      if (modal) modal.classList.remove('open');
    });
  }

  function copyText(text, btn) {
    if (!text) return;
    var originalLabel = btn ? btn.textContent : '';
    var markCopied = function (ok) {
      if (!btn) return;
      btn.textContent = ok ? '✓ Copied' : 'Manual Copy';
      setTimeout(function () { btn.textContent = originalLabel; }, 1600);
    };

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(function () {
        markCopied(true);
      }).catch(function () {
        if (execCommandCopy(text)) markCopied(true);
        else { showManualCopyModal(text); markCopied(false); }
      });
      return;
    }

    if (execCommandCopy(text)) {
      markCopied(true);
    } else {
      showManualCopyModal(text);
      markCopied(false);
    }
  }

  function execCommandCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch (e) {
      return false;
    }
  }

  function buildAiPayloadFromCards(headerLine, cards, preamble) {
    var parts = [headerLine];
    if (preamble) {
      parts.push(preamble);
    }
    var count = 0;
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].style.display === 'none') continue;
      var xml = cards[i].getAttribute('data-ai-xml');
      if (xml) {
        parts.push(xml);
        count++;
      }
    }
    if (count === 0) {
      return parts.join('\\n\\n') + '\\n<!-- No findings match the active filters -->';
    }
    return parts.join('\\n\\n');
  }

  document.addEventListener('click', function (ev) {
    var target = ev.target;
    if (!target || typeof target.closest !== 'function') return;

    var findBtn = target.closest('[data-copy-finding]');
    if (findBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      var card = findBtn.closest('details.issue-item');
      if (card) {
        var cardSec = card.closest('details.file-section');
        var cardPre = cardSec ? cardSec.getAttribute('data-ai-preamble') : '';
        var cardXml = card.getAttribute('data-ai-xml') || '';
        copyText(cardPre ? (cardPre + '\\n\\n' + cardXml) : cardXml, findBtn);
      }
      return;
    }

    var fileBtn = target.closest('[data-copy-file]');
    if (fileBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      var sec = fileBtn.closest('details.file-section');
      if (sec) {
        var fName = sec.getAttribute('data-section-file') || 'file';
        var secCards = sec.querySelectorAll('details.issue-item');
        var secPre = sec.getAttribute('data-ai-preamble') || '';
        copyText(buildAiPayloadFromCards('# AntiSlop AI Export — ' + fName, secCards, secPre), fileBtn);
      }
      return;
    }

    var repBtn = target.closest('[data-copy-report]');
    if (repBtn) {
      ev.preventDefault();
      var allCards = getCards();
      var container = document.getElementById('findingsContainer');
      var repPre = repBtn.getAttribute('data-ai-preamble') || (container ? container.getAttribute('data-ai-preamble') : '') || '';
      copyText(buildAiPayloadFromCards('# AntiSlop AI Export (Filtered Findings)', allCards, repPre), repBtn);
    }
  });

  applyFilters();
})();
`;

/**
 * Generate a self-contained, XSS-safe, offline standalone HTML quality report.
 * Makes zero external requests, executes zero external scripts, and keeps findings collapsed by default.
 */
export function generateHtmlReport(input: HtmlReportInput): string {
  const grouped =
    input.groupedReport ??
    groupHybridFindings(input.issues, input.ai?.findings ?? [], {
      targetPath: input.targetPath,
    });
  const scoreTheme = input.score
    ? getScoreTheme(input.score.slopIndex)
    : { textClass: 'score-good', badgeClass: 'badge-amber' };
  const sourceCache = new Map<string, readonly string[] | null>();

  const aiMs = input.aiDurationMs ?? input.ai?.durationMs ?? 0;
  const compileMs = input.compileDurationMs ?? input.validation?.durationMs ?? 0;
  const localMs = input.localSkipped
    ? 0
    : input.localDurationMs ?? Math.max(0, input.durationMs - aiMs - compileMs);
  const totalMs = input.durationMs;

  const modeBadge = input.aiFallbackWarning
    ? '<span class="badge mono badge-amber">Hybrid → Partial / Fallback</span>'
    : input.localSkipped && input.ai
      ? `<span class="badge mono badge-cyan">AI-Only · Gemini (${escapeHtml(input.ai.model)})</span>`
      : input.localSkipped
        ? '<span class="badge mono badge-amber">Local Skipped</span>'
        : input.ai
          ? `<span class="badge mono badge-cyan">Hybrid · Local + Gemini (${escapeHtml(input.ai.model)})</span>`
          : '<span class="badge mono badge-green">Offline AST Engine</span>';

  const reportAiPreamble = buildAiCopyContextPreamble(input.validation);

  const fallbackBanner = input.aiFallbackWarning
    ? `<div class="warn-banner mono">⚠ ${escapeHtml(input.aiFallbackWarning)}</div>`
    : '';

  const byFile = new Map<string, GroupedHybridFinding[]>();
  const categories = new Set<string>();
  const rules = new Set<string>();

  for (const f of grouped.findings) {
    const list = byFile.get(f.file) ?? [];
    list.push(f);
    byFile.set(f.file, list);
    categories.add(f.category || 'general');
    rules.add(f.ruleId || f.title);
  }

  const cleanInspected = (input.ai?.cleanSampleFiles ?? []).filter(
    (f) => !byFile.has(f.replace(/\\/g, '/'))
  );
  for (const cleanFile of cleanInspected) {
    byFile.set(cleanFile.replace(/\\/g, '/'), []);
  }

  const orderedFiles = Array.from(byFile.keys()).sort((a, b) => a.localeCompare(b));
  const sortedCategories = Array.from(categories).sort((a, b) => a.localeCompare(b));
  const sortedRules = Array.from(rules).sort((a, b) => a.localeCompare(b));

  const navItems: string[] = [];
  const fileSections: string[] = [];

  for (let idx = 0; idx < orderedFiles.length; idx++) {
    const file = orderedFiles[idx];
    const items = byFile.get(file) ?? [];
    const anchor = createSafeFileAnchor(file, idx);
    const hasErr = items.some((i) => normalizeSeverityBucket(i.severity) === 'error');
    const badgeCls =
      items.length === 0 ? 'badge-green' : hasErr ? 'badge-red' : 'badge-amber';

    navItems.push(
      `<li><a class="nav-link mono" href="#${anchor}"><span class="nav-link-name">${escapeHtml(file)}</span><span class="badge ${badgeCls}">${items.length}</span></a></li>`
    );

    const cardsHtml =
      items.length === 0
        ? '<div class="empty-state mono">✔ Inspected — zero local or AI slop findings.</div>'
        : `<div class="issue-list">${items
            .map((item) => renderFindingCard(item, input.targetPath, sourceCache))
            .join('')}</div>`;

    const fileAiPreamble = buildAiCopyContextPreamble(input.validation, file);
    fileSections.push(`
      <details class="file-section" id="${anchor}" data-section-file="${escapeHtml(file)}" data-ai-preamble="${escapeHtml(fileAiPreamble)}" open>
        <summary class="file-heading mono">
          <span class="file-heading-name">${escapeHtml(file)}</span>
          <div class="pill-row">
            <span class="badge ${badgeCls}">${items.length} finding${items.length === 1 ? '' : 's'}</span>
            ${items.length > 0 ? '<button type="button" class="copy-btn mono" data-copy-file="1" title="Copy filtered findings in this file for AI">📋 Copy File for AI</button>' : ''}
          </div>
        </summary>
        <div class="file-findings-wrap">${cardsHtml}</div>
      </details>`);
  }

  const categoryOptions = sortedCategories
    .map((c) => `<option value="${escapeHtml(c)}">Category: ${escapeHtml(c)}</option>`)
    .join('');
  const ruleOptions = sortedRules
    .map((r) => `<option value="${escapeHtml(r)}">${escapeHtml(r)}</option>`)
    .join('');
  const fileOptions = orderedFiles
    .map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`)
    .join('');

  const navPanel = `
    <aside class="card file-nav">
      <h2>Files (${orderedFiles.length})</h2>
      <ul class="nav-list">
        ${navItems.join('') || '<li class="muted mono">No files with findings</li>'}
      </ul>
    </aside>`;

  const findingsPanel = `
    <section class="card">
      <div class="toolbar">
        <div class="issue-header" style="margin-bottom:0;">
          <h2 style="margin:0;">Findings</h2>
          <div class="pill-row">
            <span id="visibleCountLabel" class="muted mono">Showing ${grouped.totalUniqueCount} of ${grouped.totalUniqueCount} findings</span>
            <button type="button" id="toggleAllFilesBtn" class="copy-btn mono">Collapse All Files</button>
            <button type="button" id="toggleAllFindingsBtn" class="copy-btn mono">Expand All Findings</button>
            <button type="button" class="copy-btn mono" data-copy-report="1" data-ai-preamble="${escapeHtml(reportAiPreamble)}" title="Copy all matching findings for AI">📋 Copy Report for AI</button>
          </div>
        </div>
        <div class="toolbar-row">
          <input id="searchBox" class="search-input mono" type="search" placeholder="Search rules, files, messages, AI notes..." />
          <select id="filterCategory" class="filter-select mono" aria-label="Filter by category">
            <option value="all">All Categories</option>
            ${categoryOptions}
          </select>
          <select id="filterRule" class="filter-select mono" aria-label="Filter by rule or pattern">
            <option value="all">All Rules / Patterns</option>
            ${ruleOptions}
          </select>
          <select id="filterFile" class="filter-select mono" aria-label="Filter by file">
            <option value="all">All Files</option>
            ${fileOptions}
          </select>
          <button type="button" id="resetFiltersBtn" data-reset-filters="1" class="copy-btn mono">Reset Filters</button>
        </div>
        <div class="toolbar-row">
          <div class="filter-pills">
            <button type="button" class="pill active mono" data-filter-sev="all">All Severities</button>
            <button type="button" class="pill mono" data-filter-sev="error">Errors</button>
            <button type="button" class="pill mono" data-filter-sev="warning">Warnings</button>
            <button type="button" class="pill mono" data-filter-sev="info">Info</button>
          </div>
          <div class="filter-pills">
            <button type="button" class="pill active mono" data-filter-kind="all">All Sources</button>
            <button type="button" class="pill mono" data-filter-kind="local-only">Local</button>
            <button type="button" class="pill mono" data-filter-kind="merged">Merged</button>
            <button type="button" class="pill mono" data-filter-kind="ai-only">AI-Only</button>
          </div>
          <div class="filter-pills">
            <button type="button" class="pill active mono" data-filter-fixable="all">All Fixability</button>
            <button type="button" class="pill mono" data-filter-fixable="fixable">Auto-Fixable</button>
            <button type="button" class="pill mono" data-filter-fixable="manual">Manual</button>
          </div>
        </div>
      </div>

      <div id="filterEmptyState" class="empty-state mono" style="display:none;margin-bottom:12px;">
        No findings match the active filters.
        <button type="button" data-reset-filters="1" class="copy-btn mono" style="margin-left:8px;">Reset Filters</button>
      </div>

      <div id="findingsContainer" data-ai-preamble="${escapeHtml(reportAiPreamble)}">
        ${
          fileSections.join('') ||
          (input.localSkipped
            ? '<div class="empty-state mono">• Local detection skipped — no findings reported from executed stages.</div>'
            : '<div class="empty-state mono">✔ Clean workspace — zero slop findings detected.</div>')
        }
      </div>
    </section>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AntiSlop Quality Report</title>
  <style>${STANDALONE_HTML_CSS}</style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand mono"><span class="brand-dot"></span> AntiSlop · Quality Report</div>
      <div class="pill-row">
        ${modeBadge}
        <span class="muted mono">${escapeHtml(new Date().toISOString())}</span>
      </div>
    </header>

    ${fallbackBanner}

    <section class="card hero-card">
      <div>
        <div class="mono muted" style="margin-bottom:4px;">TARGET · ${escapeHtml(input.targetPath)}</div>
        <h1>Deterministic Slop Index</h1>
        <div class="score-ring">
          ${
            input.localSkipped
              ? `<span class="score-value mono muted">N/A</span>
                 <span class="badge mono badge-amber">Local Detection Skipped</span>`
              : input.score
                ? `<span class="score-value mono ${scoreTheme.textClass}">${input.score.slopIndex}/100</span>
                   <span class="badge mono ${scoreTheme.badgeClass}">Grade ${escapeHtml(input.score.grade)}</span>`
                : `<span class="score-value mono muted">N/A</span>
                   <span class="badge mono badge-amber">No Eligible AST Files</span>`
          }
          <span class="muted mono">${input.totalFiles} file(s) · ${compileMs > 0 ? `Compile: ${compileMs}ms · ` : ''}Local: ${input.localSkipped ? 'Skipped' : `${localMs}ms`} · AI: ${aiMs}ms · Total: ${totalMs}ms</span>
        </div>
      </div>
      <div class="pill-row">
        <span class="badge mono">Local: ${input.localSkipped ? 'Skipped' : grouped.rawLocalCount}</span>
        <span class="badge mono">AI: ${grouped.rawAiCount}</span>
        <span class="badge mono badge-green">Unique: ${grouped.totalUniqueCount}</span>
        <button type="button" class="copy-btn mono" data-copy-report="1" data-ai-preamble="${escapeHtml(reportAiPreamble)}">📋 Copy Report for AI</button>
      </div>
    </section>

    ${renderPipelineStagesSection(input.stages)}
    ${renderCoverageSection(input.coverage)}

    <section class="grid-4">
      <div class="stat-card"><div class="stat-label mono">Unique Findings</div><div class="stat-value mono">${grouped.totalUniqueCount}</div></div>
      <div class="stat-card"><div class="stat-label mono">Merged Local+AI</div><div class="stat-value mono" style="color:var(--green);">${grouped.mergedCount}</div></div>
      <div class="stat-card"><div class="stat-label mono">AI-Only Findings</div><div class="stat-value mono" style="color:var(--cyan);">${grouped.aiOnlyCount}</div></div>
      <div class="stat-card"><div class="stat-label mono">Fixable Local</div><div class="stat-value mono" style="color:var(--green);">${input.metrics.fixableIssueCount}</div></div>
    </section>

    ${renderAuditSummaryCards(input)}
    ${renderValidationSection(input.validation)}

    <div class="layout-split">
      ${navPanel}
      ${findingsPanel}
    </div>
  </div>

  <div id="copyFallbackModal" class="copy-modal" role="dialog" aria-label="Copy for AI">
    <div class="copy-modal-card">
      <div class="issue-header" style="margin:0;">
        <span class="issue-title mono">Copy for AI (Ctrl+C / Cmd+C)</span>
        <button type="button" id="closeCopyModalBtn" class="copy-btn mono">Close</button>
      </div>
      <textarea id="copyFallbackTextarea" class="copy-modal-textarea mono" readonly></textarea>
    </div>
  </div>

  <script>${STANDALONE_HTML_SCRIPT}</script>
</body>
</html>`;
}

export function writeHtmlReport(
  htmlContent: string,
  outputPath: string = 'antislop-report.html'
): string {
  const resolvedPath = path.resolve(process.cwd(), outputPath);
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(resolvedPath, htmlContent, 'utf-8');
  return resolvedPath;
}
