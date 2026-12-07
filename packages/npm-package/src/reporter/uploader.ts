import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DASHBOARD_URL,
  resolveEffectiveBearerToken,
  validateDashboardUrl,
  type SlopCategory,
  type SlopIssue,
  type SlopSeverity,
} from '@anti-slop/shared';
import type { PipelineResult } from '../orchestrator';
import { loadStoredAuthSession, saveStoredAuthSession } from '../auth/store';
import { logger } from '../utils/logger';
import {
  redactCredentials,
  type CliStageSummary,
  type GroupedHybridReport,
} from './hybrid';

export { DEFAULT_DASHBOARD_URL };
const MAX_UPLOAD_ISSUES = 2000;
const MAX_UPLOAD_BYTES = 900_000;

export interface UploadScanOptions {
  targetPath: string;
  projectName?: string;
  dashboardUrl: string;
  token: string;
  issues: SlopIssue[];
  totalFiles: number;
  durationMs: number;
  vibeScore?: number;
  metadata?: Record<string, unknown>;
}

export interface UploadScanResponse {
  scanRunId: string;
  projectId: string;
  issueCount: number;
  status: string;
}

function resolveProjectRoot(targetPath: string): string {
  const resolved = path.resolve(targetPath || '.');
  try {
    if (fs.statSync(resolved).isFile()) {
      return path.dirname(resolved);
    }
  } catch {
    // fallback to resolved directory
  }
  return resolved;
}

function readGitValue(cwd: string, args: string[]): string | undefined {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function parseRepoSlug(remoteUrl: string | undefined): string | undefined {
  if (!remoteUrl) return undefined;
  const trimmed = remoteUrl.trim().replace(/\.git$/i, '');
  const sshMatch = trimmed.match(/^[^@]+@[^:]+:(.+)$/);
  if (sshMatch?.[1]) return sshMatch[1];
  try {
    const parsed = new URL(trimmed);
    const slug = parsed.pathname.replace(/^\/+/, '');
    return slug || undefined;
  } catch {
    return undefined;
  }
}

function normalizeRelativeFile(filePath: string, repoRoot: string): string {
  if (!filePath) return 'unknown';
  const normalized = path.isAbsolute(filePath)
    ? path.relative(repoRoot, filePath) || path.basename(filePath)
    : filePath;
  return normalized.replace(/\\/g, '/');
}

function compactIssue(issue: SlopIssue, repoRoot: string) {
  return {
    ruleId: issue.ruleId,
    category: issue.category,
    severity: issue.severity,
    message: redactCredentials(issue.message),
    explanation: redactCredentials(issue.explanation),
    location: {
      file: normalizeRelativeFile(issue.location.file, repoRoot),
      line: issue.location.line,
      column: issue.location.column,
      ...(issue.location.endLine !== undefined ? { endLine: issue.location.endLine } : {}),
    },
    ...(issue.codeSnippet ? { codeSnippet: redactCredentials(issue.codeSnippet).slice(0, 800) } : {}),
    ...(issue.remediationSuggestion
      ? { remediationSuggestion: redactCredentials(issue.remediationSuggestion).slice(0, 1000) }
      : {}),
    ...(issue.introducedInDiff !== undefined ? { introducedInDiff: issue.introducedInDiff } : {}),
    ...(issue.source ? { source: issue.source } : {}),
  };
}

function prioritizeIssues(issues: SlopIssue[]): SlopIssue[] {
  if (issues.length <= MAX_UPLOAD_ISSUES) return issues;
  const severityWeight = (s: string) =>
    s === 'error' ? 0 : s === 'warning' ? 1 : 2;
  return [...issues]
    .sort((a, b) => {
      const diffDelta = Number(Boolean(b.introducedInDiff)) - Number(Boolean(a.introducedInDiff));
      if (diffDelta !== 0) return diffDelta;
      return severityWeight(a.severity) - severityWeight(b.severity);
    })
    .slice(0, MAX_UPLOAD_ISSUES);
}

export async function uploadScanToDashboard(
  options: UploadScanOptions
): Promise<UploadScanResponse> {
  const baseUrl = validateDashboardUrl(options.dashboardUrl);
  const projectRoot = resolveProjectRoot(options.targetPath);
  const gitRoot = readGitValue(projectRoot, ['rev-parse', '--show-toplevel']);
  const repoRoot = gitRoot || projectRoot;
  const projectName =
    options.projectName?.trim() || path.basename(repoRoot) || 'workspace';
  const branch = readGitValue(projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'main';
  const commitSha = readGitValue(projectRoot, ['rev-parse', '--short', 'HEAD']);
  const repoSlug = parseRepoSlug(
    readGitValue(projectRoot, ['remote', 'get-url', 'origin'])
  );

  const errorCount = options.issues.filter((i) => i.severity === 'error').length;
  const warningCount = options.issues.filter((i) => i.severity === 'warning').length;
  const infoCount = options.issues.filter(
    (i) => i.severity === 'info' || i.severity === 'hint'
  ).length;

  let compactIssues = prioritizeIssues(options.issues).map((issue) =>
    compactIssue(issue, repoRoot)
  );

  const buildPayload = (issuesSlice: typeof compactIssues) =>
    JSON.stringify({
      source: 'cli',
      projectName,
      ...(repoSlug ? { repoSlug } : {}),
      branch,
      commitSha,
      totalFiles: options.totalFiles,
      durationMs: options.durationMs,
      issueCount: options.issues.length,
      errorCount,
      warningCount,
      infoCount,
      ...(options.vibeScore !== undefined ? { vibeScore: options.vibeScore } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
      issues: issuesSlice,
    });

  let serializedBody = buildPayload(compactIssues);
  while (
    Buffer.byteLength(serializedBody, 'utf8') > MAX_UPLOAD_BYTES &&
    compactIssues.length > 0
  ) {
    compactIssues = compactIssues.slice(0, Math.floor(compactIssues.length * 0.75));
    serializedBody = buildPayload(compactIssues);
  }

  const response = await fetch(`${baseUrl}/api/scans/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.token}`,
    },
    body: serializedBody,
    signal: AbortSignal.timeout(15_000),
  });

  const data = (await response.json().catch(() => ({}))) as Partial<UploadScanResponse> & {
    error?: string;
  };

  if (!response.ok || !data.scanRunId) {
    throw new Error(data.error || `Dashboard sync failed with HTTP ${response.status}`);
  }

  return {
    scanRunId: data.scanRunId,
    projectId: data.projectId ?? '',
    issueCount: data.issueCount ?? options.issues.length,
    status: data.status ?? 'warning',
  };
}

export interface PipelineUploadOptions {
  readonly upload?: string | boolean;
  readonly dashboardUrl?: string;
  readonly token?: string;
  readonly project?: string;
  readonly pr?: number;
  readonly offline?: boolean;
  readonly localSkipped?: boolean;
  readonly stages?: CliStageSummary;
}

function normalizeUploadCategory(raw?: string): SlopCategory {
  const lower = (raw || '').trim().toLowerCase();
  if (
    lower === 'artifact' ||
    lower === 'logic' ||
    lower === 'security' ||
    lower === 'tailwind-css' ||
    lower === 'component' ||
    lower === 'architecture'
  ) {
    return lower;
  }
  if (lower.includes('sec')) return 'security';
  if (lower.includes('arch')) return 'architecture';
  if (lower.includes('react') || lower.includes('ui') || lower.includes('component')) {
    return 'component';
  }
  if (lower.includes('tailwind') || lower.includes('css')) return 'tailwind-css';
  if (lower.includes('artifact') || lower.includes('debris')) return 'artifact';
  return 'logic';
}

function normalizeUploadSeverity(raw: string): SlopSeverity {
  const lower = raw.trim().toLowerCase();
  if (lower === 'error' || lower === 'critical' || lower === 'high') return 'error';
  if (lower === 'warning' || lower === 'medium') return 'warning';
  return 'info';
}

export function buildDashboardUploadIssues(
  result: PipelineResult,
  groupedReport?: GroupedHybridReport
): SlopIssue[] {
  if (!groupedReport) {
    return result.issues;
  }
  const extraAiIssues: SlopIssue[] = groupedReport.findings
    .filter((f) => f.kind === 'ai-only')
    .map((f) => ({
      id: f.id,
      ruleId: f.ruleId || 'AI-AUDIT',
      category: normalizeUploadCategory(f.category),
      severity: normalizeUploadSeverity(f.severity),
      message: f.title,
      explanation: f.explanation,
      location: {
        file: f.file,
        line: Math.max(1, f.line),
        column: Math.max(1, f.column ?? 1),
        ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
      },
      ...(f.suggestion ? { remediationSuggestion: f.suggestion } : {}),
      source: 'ai' as const,
    }));

  return [...result.issues, ...extraAiIssues];
}

/**
 * Upload pipeline scan results once to the AntiSlop dashboard when authorized,
 * respecting `--offline`, `--no-upload`, origin-matching for stored credentials,
 * and omitting fake zero scores when local detection was skipped.
 */
export async function uploadPipelineResult(
  targetPath: string,
  result: PipelineResult,
  opts: PipelineUploadOptions,
  groupedReport?: GroupedHybridReport
): Promise<UploadScanResponse | null> {
  if (opts.offline || opts.upload === false) return null;

  const storedSession = loadStoredAuthSession();
  const explicitToken = opts.token || process.env.ANTISLOP_TOKEN;
  const shouldAutoUpload =
    Boolean(opts.upload) ||
    Boolean(opts.dashboardUrl) ||
    Boolean(storedSession) ||
    Boolean(explicitToken);
  if (!shouldAutoUpload) return null;

  const rawDashboardUrl =
    typeof opts.upload === 'string'
      ? opts.upload
      : opts.dashboardUrl ||
        process.env.ANTISLOP_DASHBOARD_URL ||
        storedSession?.dashboardUrl ||
        DEFAULT_DASHBOARD_URL;
  const dashboardUrl = validateDashboardUrl(rawDashboardUrl);

  let sessionForTarget = storedSession;
  if (storedSession && !explicitToken) {
    const storedOrigin = new URL(validateDashboardUrl(storedSession.dashboardUrl)).origin;
    const targetOrigin = new URL(dashboardUrl).origin;
    if (storedOrigin !== targetOrigin) {
      logger.warn(
        `Refusing to send stored Supabase credentials from ${storedOrigin} to mismatched dashboard origin ${targetOrigin}. Pass --token or run "antislop auth login --dashboard-url ${targetOrigin}".`
      );
      sessionForTarget = null;
    }
  }

  const token = await resolveEffectiveBearerToken(
    sessionForTarget,
    explicitToken,
    sessionForTarget ? saveStoredAuthSession : undefined
  );

  if (!token) {
    logger.warn(
      `Skipping dashboard upload: run "antislop auth login" or set ANTISLOP_TOKEN (or generate a token at ${dashboardUrl.replace(/\/+$/, '')}/dashboard/cli).`
    );
    return null;
  }

  const uploadIssues = buildDashboardUploadIssues(result, groupedReport);
  const compileMs = opts.stages?.compile.durationMs ?? result.validation?.durationMs ?? 0;
  const localMs = opts.localSkipped ? 0 : result.totalDurationMs;
  const aiMs = result.ai?.durationMs ?? 0;
  const totalDurationMs = compileMs + localMs + aiMs;
  const score = result.score;
  const gateResult = result.gateResult;
  const deterministicAvailable =
    result.coverage.deterministicAvailable && score !== null && gateResult !== null;

  const uploaded = await uploadScanToDashboard({
    targetPath,
    projectName: opts.project,
    dashboardUrl,
    token,
    issues: uploadIssues,
    totalFiles: result.totalProcessedFiles,
    durationMs: totalDurationMs,
    ...(deterministicAvailable && !opts.localSkipped && score && gateResult
      ? { vibeScore: Number((score.slopIndex / 100).toFixed(4)) }
      : {}),
    metadata: {
      localSkipped: Boolean(opts.localSkipped),
      deterministicAnalysis: deterministicAvailable && !opts.localSkipped
        ? 'available'
        : 'unavailable',
      coverage: {
        discoveredFiles: result.coverage.discoveredFiles,
        locallyAnalyzedFiles: result.coverage.locallyAnalyzedFiles,
        localUnsupportedFiles: result.coverage.localUnsupportedFiles,
        localSkippedFiles: result.coverage.localSkippedFiles,
        localFailedFiles: result.coverage.localFailedFiles,
        aiEligibleFiles: result.coverage.aiEligibleFiles,
        aiAnalyzedFiles: result.coverage.aiAnalyzedFiles,
        aiUnsupportedFiles: result.coverage.aiUnsupportedFiles,
        aiSkippedFiles: result.coverage.aiSkippedFiles,
        aiNotRequestedFiles: result.coverage.aiNotRequestedFiles,
        aiFailedFiles: result.coverage.aiFailedFiles,
        discoveryIgnoredFiles: result.coverage.discoveryIgnoredFiles,
      },
      ...(deterministicAvailable && !opts.localSkipped && score && gateResult
        ? {
            slopIndex: score.slopIndex,
            grade: score.grade,
            gatePassed: gateResult.passed,
            aiDebtScore: result.aiAttribution.aiDebtScore,
            estimatedDebtHours: result.maintenanceImpact.estimatedDebtHours,
            annualMaintenanceHours: result.maintenanceImpact.annualMaintenanceHours,
            architectureViolations: result.metrics.architectureViolationCount ?? 0,
            newIssuesCount: result.maintenanceImpact.newIssuesCount,
            fixableCount: result.metrics.fixableIssueCount,
          }
        : {}),
      ...(opts.stages ? { stages: opts.stages } : {}),
      ...(result.ai
        ? {
            aiFindingsCount: result.ai.findings.length,
            aiCoverage: result.ai.coverage,
          }
        : {}),
      ...(opts.pr ? { prNumber: opts.pr } : {}),
    },
  });

  const cleanBase = dashboardUrl
    .replace(/\/+$/, '')
    .replace(/\/api\/scans(?:\/ingest)?$/i, '');
  logger.success(
    `Synced ${uploaded.issueCount} issue(s) to audit queue: ${cleanBase}/dashboard/reports/${uploaded.scanRunId}`
  );
  return uploaded;
}
