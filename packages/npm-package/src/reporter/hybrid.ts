import fs from 'node:fs';
import path from 'node:path';
import type { SlopIssue } from '@anti-slop/shared';
import type { AiSkillFinding } from '../ai';

import type { CodeValidationReport } from '../validation';

export type PipelineStageStatus =
  | 'completed'
  | 'partial'
  | 'failed'
  | 'skipped'
  | 'not_authorized'
  | 'not_configured';

export interface StageStatusEntry {
  readonly status: PipelineStageStatus;
  readonly durationMs: number;
  readonly detail?: string;
}

export interface CliStageSummary {
  readonly compile: StageStatusEntry;
  readonly local: StageStatusEntry;
  readonly ai: StageStatusEntry;
}

export function sumCliStageDurations(stages: CliStageSummary): number {
  return stages.compile.durationMs + stages.local.durationMs + stages.ai.durationMs;
}

export interface HybridAiNote {
  readonly skillName: string;
  readonly skillCategory: string;
  readonly severity: string;
  readonly pattern: string;
  readonly description: string;
  readonly suggestion: string;
  readonly lineRange?: { start: number; end: number };
  readonly locationApproximate?: boolean;
}

export interface GroupedHybridFinding {
  readonly id: string;
  readonly kind: 'merged' | 'local-only' | 'ai-only';
  readonly primarySource: 'local' | 'ai';
  readonly file: string;
  readonly line: number;
  readonly endLine?: number;
  readonly column?: number;
  readonly endColumn?: number;
  readonly locationApproximate: boolean;
  readonly severity: string;
  readonly title: string;
  readonly ruleId?: string;
  readonly category?: string;
  readonly explanation: string;
  readonly suggestion: string;
  readonly fixable: boolean;
  readonly aiNotes: readonly HybridAiNote[];
}

export interface GroupedHybridReport {
  readonly findings: readonly GroupedHybridFinding[];
  readonly mergedCount: number;
  readonly localOnlyCount: number;
  readonly aiOnlyCount: number;
  readonly totalUniqueCount: number;
  readonly rawLocalCount: number;
  readonly rawAiCount: number;
}

export interface SnippetLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly isHighlighted: boolean;
}

export interface GroupHybridOptions {
  readonly targetPath?: string;
}

const LINE_PROXIMITY_TOLERANCE = 2;

const SEMANTIC_TOPIC_PATTERNS: ReadonlyArray<{
  readonly topic: string;
  readonly pattern: RegExp;
}> = [
  {
    topic: 'clone-duplication',
    pattern: /\b(?:clone-001|structural clone|code clone|copied function|duplicated block|copy-paste block)\b/i,
  },
  {
    topic: 'nested-ternary',
    pattern: /\b(?:logic-001|nested ternary|nested conditional|conditional expression)\b/i,
  },
  {
    topic: 'error-swallow',
    pattern: /\b(?:logic-002|empty catch|swallow(?:s|ing)? (?:error|exception)s?|silent error|suppressed? exception|ignored catch)\b/i,
  },
  {
    topic: 'dead-code',
    pattern: /\b(?:artifact-003|logic-003|unused (?:import|variable|parameter|binding)|unreachable code|dead code|dead branch)\b/i,
  },
  {
    topic: 'debugger',
    pattern: /\b(?:artifact-002|debugger statement|leftover debugger)\b/i,
  },
  {
    topic: 'console-log',
    pattern: /\b(?:artifact-001|console\.|console log|debug statement|debug log)\b/i,
  },
  {
    topic: 'narrator-comment',
    pattern: /\b(?:artifact-006|narrator comment|explanatory comment|obvious comment|excessive comment|restating comment)\b/i,
  },
  {
    topic: 'duplicate-switch-case',
    pattern: /\b(?:logic-007|duplicate switch|duplicate case)\b/i,
  },
  {
    topic: 'constant-condition',
    pattern: /\b(?:logic-008|constant condition|always true|always false)\b/i,
  },
  {
    topic: 'identical-branches',
    pattern: /\b(?:logic-009|identical branch|same branch)\b/i,
  },
  {
    topic: 'duplicate-key',
    pattern: /\b(?:logic-010|duplicate key|duplicate property)\b/i,
  },
  {
    topic: 'high-complexity',
    pattern: /\b(?:logic-004|cyclomatic complexity|high complexity|complex function|god function)\b/i,
  },
  {
    topic: 'excessive-nesting',
    pattern: /\b(?:logic-005|nesting depth|deep(?:ly)? nested)\b/i,
  },
  {
    topic: 'over-defensive-null',
    pattern: /\b(?:over-defensive|defensive null|unnecessary null check|safety theater)\b/i,
  },
  {
    topic: 'security',
    pattern: /\b(?:security-\d+|xss|sql injection|command injection|path traversal|hardcoded (?:secret|credential|password|token|api[_\s-]?key)|placeholder secret|insecure eval)\b/i,
  },
  {
    topic: 'react-hooks-jsx',
    pattern: /\b(?:react-\d+|useeffect|dependency array|missing key|inline handler|children prop)\b/i,
  },
  {
    topic: 'tailwind-conflict',
    pattern: /\b(?:tailwind-001|conflicting tailwind|conflicting css class)\b/i,
  },
  {
    topic: 'tailwind-duplicate',
    pattern: /\b(?:tailwind-002|duplicate tailwind|duplicate class)\b/i,
  },
];

const IGNORED_CODE_IDENTIFIERS = new Set([
  'useEffect',
  'useState',
  'className',
  'TypeScript',
  'JavaScript',
  'ChatGPT',
  'GitHub',
  'AntiSlop',
]);

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function extractSemanticTopics(text: string): Set<string> {
  const topics = new Set<string>();
  for (const entry of SEMANTIC_TOPIC_PATTERNS) {
    if (entry.pattern.test(text)) {
      topics.add(entry.topic);
    }
  }
  return topics;
}

/**
 * Extract likely source symbol names (backticked, camelCase, snake_case, multi-hump PascalCase)
 * so unrelated functions/variables are never falsely merged across nearby lines.
 */
function extractMentionedSymbols(text: string): Set<string> {
  const out = new Set<string>();

  for (const match of text.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]{2,})(?:\(\))?`/g)) {
    const sym = match[1];
    if (!IGNORED_CODE_IDENTIFIERS.has(sym)) {
      out.add(sym);
    }
  }

  for (const match of text.matchAll(/\b([a-z]+[A-Z][A-Za-z0-9]*)\b/g)) {
    const sym = match[1];
    if (!IGNORED_CODE_IDENTIFIERS.has(sym)) {
      out.add(sym);
    }
  }

  for (const match of text.matchAll(/\b([a-z][a-z0-9]*_[a-z0-9_]+)\b/g)) {
    out.add(match[1]);
  }

  return out;
}

function resolveSnippetBaseDir(targetPath?: string): string {
  if (!targetPath) {
    return process.cwd();
  }
  const resolved = path.resolve(process.cwd(), targetPath);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return path.dirname(resolved);
    }
  } catch {
    // fallback to resolved directory
  }
  return resolved;
}

function loadFileLinesCached(
  file: string,
  targetPath: string | undefined,
  sourceCache: Map<string, readonly string[] | null>
): readonly string[] | null {
  const baseDir = resolveSnippetBaseDir(targetPath);
  const candidatePath = path.isAbsolute(file) ? file : path.resolve(baseDir, file);

  let fileLines = sourceCache.get(candidatePath);
  if (fileLines === undefined) {
    try {
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        fileLines = fs.readFileSync(candidatePath, 'utf-8').split(/\r?\n/);
      } else {
        fileLines = null;
      }
    } catch {
      fileLines = null;
    }
    sourceCache.set(candidatePath, fileLines);
  }
  return fileLines;
}

const CORROBORATION_STOPWORDS = new Set([
  'this',
  'that',
  'with',
  'from',
  'into',
  'when',
  'where',
  'which',
  'your',
  'code',
  'file',
  'line',
  'should',
  'avoid',
  'using',
  'used',
  'have',
  'pattern',
  'detected',
  'issue',
  'warning',
  'error',
  'missing',
  'check',
  'high',
  'medium',
  'low',
  'slop',
  'handler',
  'function',
  'variable',
  'object',
  'string',
  'number',
  'value',
  'runtime',
  'logic',
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAiLocationApproximate(
  ai: AiSkillFinding,
  fileLines: readonly string[] | null
): boolean {
  const start = ai.lineRange?.start;
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 1) {
    return true;
  }
  if (!fileLines) {
    // Source file unavailable on disk; treat single-line claim with valid range carefully.
    return false;
  }
  if (start > fileLines.length) {
    return true;
  }

  const end =
    typeof ai.lineRange?.end === 'number' && ai.lineRange.end >= start
      ? Math.min(fileLines.length, ai.lineRange.end)
      : start;

  const winStart = Math.max(0, start - 1 - 2);
  const winEnd = Math.min(fileLines.length, end + 2);
  const localWindow = fileLines.slice(winStart, winEnd).join('\n');
  const claimedWindow = fileLines.slice(start - 1, end).join('\n');
  if (!claimedWindow.trim()) {
    return true;
  }
  if (/^\s*(?:\/\/|\/\*|\*)/.test(claimedWindow) && !/\b(comment|todo|fixme|narrator)\b/i.test(`${ai.pattern} ${ai.description}`)) {
    return true;
  }
  if (/^\s*import\b/m.test(claimedWindow)) {
    const aiSymbols = extractMentionedSymbols(`${ai.pattern} ${ai.description}`);
    if (aiSymbols.size === 0 ||
      !Array.from(aiSymbols).some((sym) => new RegExp(`\\b${escapeRegExp(sym)}\\b`).test(localWindow))) {
      return true;
    }
  }
  if (/^\s*export\b/m.test(claimedWindow)) {
    const aiCombined = `${ai.pattern} ${ai.description}`;
    const hasVerifiedConstruct =
      /\bcatch|exception|throw|try|ternary|conditional|comment|todo|fixme|narrator\b/i.test(aiCombined) &&
      /\bcatch\b|\?|\/\/|\/\*|\btodo\b|\bnarrator\b/i.test(localWindow);
    const hasExplicitSymbol = Array.from(extractMentionedSymbols(aiCombined)).some(
      (sym) => new RegExp(`\\b${escapeRegExp(sym)}\\b`).test(localWindow)
    );
    if (!hasVerifiedConstruct && !hasExplicitSymbol) {
      return true;
    }
  }
  const mentioned = extractMentionedSymbols(`${ai.pattern} ${ai.description}`);

  // 1. Explicit symbol names must appear inside the claimed source window.
  if (mentioned.size > 0) {
    const anySymbolNearLine = Array.from(mentioned).some((sym) =>
      new RegExp(`\\b${escapeRegExp(sym)}\\b`).test(localWindow)
    );
    return !anySymbolNearLine;
  }

  // 2. Without explicit symbol names, require corroborating syntactic/domain tokens near the claimed line.
  const winLower = localWindow.toLowerCase();
  const aiCombined = `${ai.pattern} ${ai.description}`;
  const rawWords = aiCombined.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? [];
  const corroborating = new Set<string>();
  for (const w of rawWords) {
    if (!CORROBORATION_STOPWORDS.has(w)) {
      corroborating.add(w);
    }
  }

  for (const token of corroborating) {
    if (winLower.includes(token)) {
      return false;
    }
  }

  // Check common JS/TS construct clues when AI phrases differ from literal AST keywords
  if (/\bternary|conditional\b/i.test(aiCombined) && localWindow.includes('?')) {
    return false;
  }
  if (/\bswallow|catch|exception\b/i.test(aiCombined) && /\bcatch\b/.test(winLower)) {
    return false;
  }
  if (/\bcomment|todo|fixme|narrator\b/i.test(aiCombined) && /(?:\/\/|\/\*)/.test(localWindow)) {
    return false;
  }

  return true;
}

function haveCompatibleSourceIdentity(
  local: SlopIssue,
  ai: AiSkillFinding,
  fileLines: readonly string[] | null
): boolean {
  const aiSymbols = extractMentionedSymbols(`${ai.pattern} ${ai.description}`);
  if (aiSymbols.size === 0) {
    return true;
  }

  const localText = `${local.message} ${local.explanation} ${local.remediationSuggestion ?? ''}`;
  const localTextSymbols = extractMentionedSymbols(localText);

  let localSourceWindow = '';
  if (fileLines && fileLines.length > 0) {
    const startIdx = Math.max(0, local.location.line - 1 - 1);
    const endIdx = Math.min(
      fileLines.length,
      (local.location.endLine ?? local.location.line) + 1
    );
    localSourceWindow = fileLines.slice(startIdx, endIdx).join('\n');
  }

  const fullFileText = fileLines ? fileLines.join('\n') : '';

  for (const sym of aiSymbols) {
    if (localTextSymbols.has(sym)) {
      continue;
    }
    if (localSourceWindow && new RegExp(`\\b${sym}\\b`).test(localSourceWindow)) {
      continue;
    }
    // AI explicitly named a symbol present in local text/file or unrelated to local's target span.
    if (localTextSymbols.size > 0 || (fullFileText && new RegExp(`\\b${sym}\\b`).test(fullFileText)) || localSourceWindow) {
      return false;
    }
  }

  return true;
}

function shareSemanticMeaning(local: SlopIssue, ai: AiSkillFinding): boolean {
  const localText = `${local.ruleId} ${local.category} ${local.message} ${local.explanation} ${local.remediationSuggestion ?? ''}`;
  const aiText = `${ai.skillCategory} ${ai.pattern} ${ai.description} ${ai.suggestion}`;

  const localTopics = extractSemanticTopics(localText);
  const aiTopics = extractSemanticTopics(aiText);
  for (const topic of localTopics) {
    if (aiTopics.has(topic)) {
      return true;
    }
  }
  return false;
}

function locationsMatch(local: SlopIssue, ai: AiSkillFinding): boolean {
  const aiStart = ai.lineRange?.start;
  if (typeof aiStart !== 'number' || !Number.isFinite(aiStart) || aiStart < 1) {
    return false;
  }
  const aiEnd =
    typeof ai.lineRange?.end === 'number' && ai.lineRange.end >= aiStart
      ? ai.lineRange.end
      : aiStart;
  const localStart = Math.max(1, local.location.line);
  const localEnd =
    typeof local.location.endLine === 'number' && local.location.endLine >= localStart
      ? local.location.endLine
      : localStart;

  return (
    aiStart <= localEnd + LINE_PROXIMITY_TOLERANCE &&
    aiEnd >= Math.max(1, localStart - LINE_PROXIMITY_TOLERANCE)
  );
}

function severityWeight(sev: string): number {
  const lower = sev.toLowerCase();
  if (lower === 'critical' || lower === 'error') return 0;
  if (lower === 'high') return 1;
  if (lower === 'warning' || lower === 'medium') return 2;
  return 3;
}

/**
 * Group local deterministic findings with optional AI skill findings by file, verified location,
 * matching semantics, and compatible source identity without hiding unrelated issues or double-counting.
 */
export function groupHybridFindings(
  localIssues: readonly SlopIssue[],
  aiFindings: readonly AiSkillFinding[] = [],
  options?: GroupHybridOptions
): GroupedHybridReport {
  const sourceCache = new Map<string, readonly string[] | null>();
  const aiNotesByLocalIdx = new Map<number, HybridAiNote[]>();
  const matchedAiIndices = new Set<number>();
  const aiApproxFlags = new Map<number, boolean>();

  for (let aiIdx = 0; aiIdx < aiFindings.length; aiIdx++) {
    const ai = aiFindings[aiIdx];
    const aiFile = normalizePath(ai.file);
    const fileLines = loadFileLinesCached(aiFile, options?.targetPath, sourceCache);
    const approx = isAiLocationApproximate(ai, fileLines);
    aiApproxFlags.set(aiIdx, approx);

    // Do not merge unverified approximate AI findings into arbitrary local findings at guessed lines.
    if (approx) {
      continue;
    }

    let bestLocalIdx = -1;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (let locIdx = 0; locIdx < localIssues.length; locIdx++) {
      const local = localIssues[locIdx];
      if (normalizePath(local.location.file) !== aiFile) {
        continue;
      }
      if (!locationsMatch(local, ai)) {
        continue;
      }
      if (!shareSemanticMeaning(local, ai)) {
        continue;
      }
      if (!haveCompatibleSourceIdentity(local, ai, fileLines)) {
        continue;
      }

      const aiStart = ai.lineRange?.start ?? local.location.line;
      const dist = Math.abs(local.location.line - aiStart);
      if (dist < bestDistance) {
        bestDistance = dist;
        bestLocalIdx = locIdx;
      }
    }

    if (bestLocalIdx >= 0) {
      matchedAiIndices.add(aiIdx);
      const list = aiNotesByLocalIdx.get(bestLocalIdx) ?? [];
      list.push({
        skillName: ai.skillName,
        skillCategory: ai.skillCategory,
        severity: ai.severity,
        pattern: ai.pattern,
        description: ai.description,
        suggestion: ai.suggestion,
        lineRange: ai.lineRange,
        locationApproximate: false,
      });
      aiNotesByLocalIdx.set(bestLocalIdx, list);
    }
  }

  const grouped: GroupedHybridFinding[] = [];
  let mergedCount = 0;
  let localOnlyCount = 0;
  let aiOnlyCount = 0;

  for (let i = 0; i < localIssues.length; i++) {
    const local = localIssues[i];
    const aiNotes = aiNotesByLocalIdx.get(i) ?? [];
    const kind = aiNotes.length > 0 ? 'merged' : 'local-only';
    if (kind === 'merged') {
      mergedCount += 1;
    } else {
      localOnlyCount += 1;
    }

    grouped.push({
      id: local.id || `local-${i}`,
      kind,
      primarySource: 'local',
      file: normalizePath(local.location.file),
      line: local.location.line,
      ...(local.location.endLine !== undefined ? { endLine: local.location.endLine } : {}),
      ...(local.location.column !== undefined ? { column: local.location.column } : {}),
      ...(local.location.endColumn !== undefined
        ? { endColumn: local.location.endColumn }
        : {}),
      locationApproximate: false,
      severity: local.severity,
      title: `[${local.ruleId}] ${local.message}`,
      ruleId: local.ruleId,
      category: local.category,
      explanation: local.explanation || local.message,
      suggestion: local.remediationSuggestion || '',
      fixable: Boolean(local.fix),
      aiNotes,
    });
  }

  for (let aiIdx = 0; aiIdx < aiFindings.length; aiIdx++) {
    if (matchedAiIndices.has(aiIdx)) {
      continue;
    }
    const ai = aiFindings[aiIdx];
    const approx = aiApproxFlags.get(aiIdx) ?? true;
    aiOnlyCount += 1;
    const clampedLine =
      ai.lineRange?.start && ai.lineRange.start >= 1 ? ai.lineRange.start : 1;

    grouped.push({
      id: `ai-${aiIdx}`,
      kind: 'ai-only',
      primarySource: 'ai',
      file: normalizePath(ai.file),
      line: clampedLine,
      ...(ai.lineRange?.end && ai.lineRange.end >= clampedLine
        ? { endLine: ai.lineRange.end }
        : {}),
      locationApproximate: approx,
      severity: ai.severity,
      title: ai.pattern,
      category: ai.skillCategory,
      explanation: ai.description,
      suggestion: ai.suggestion,
      fixable: false,
      aiNotes: [
        {
          skillName: ai.skillName,
          skillCategory: ai.skillCategory,
          severity: ai.severity,
          pattern: ai.pattern,
          description: ai.description,
          suggestion: ai.suggestion,
          lineRange: ai.lineRange,
          locationApproximate: approx,
        },
      ],
    });
  }

  grouped.sort((a, b) => {
    const sevDiff = severityWeight(a.severity) - severityWeight(b.severity);
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) return fileDiff;
    if (a.line !== b.line) return a.line - b.line;
    return a.title.localeCompare(b.title);
  });

  return {
    findings: grouped,
    mergedCount,
    localOnlyCount,
    aiOnlyCount,
    totalUniqueCount: grouped.length,
    rawLocalCount: localIssues.length,
    rawAiCount: aiFindings.length,
  };
}

function escapeXml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Format a grouped finding using the CLI's AI-readable `<slop-issue>` XML schema,
 * retaining labeled AI observations without embedding raw source code or credentials.
 */
export function formatGroupedFindingForAi(finding: GroupedHybridFinding): string {
  const idAttr = finding.ruleId || finding.title;
  const sourceAttr =
    finding.kind === 'merged'
      ? 'local+ai'
      : finding.kind === 'ai-only'
        ? 'ai'
        : 'local';

  const attrs = [
    `id="${escapeXml(idAttr)}"`,
    `file="${escapeXml(finding.file)}"`,
    `line="${finding.line}"`,
    `severity="${escapeXml(finding.severity)}"`,
    `source="${sourceAttr}"`,
    ...(finding.locationApproximate ? ['approximate="true"'] : []),
    ...(finding.category ? [`category="${escapeXml(finding.category)}"`] : []),
    ...(finding.fixable ? ['fixable="true"'] : []),
  ].join(' ');

  const lines = [
    `<slop-issue ${attrs}>`,
    `  <description>${escapeXml(finding.explanation || finding.title)}</description>`,
    `  <suggested-action>${escapeXml(finding.suggestion || 'Review and address this issue.')}</suggested-action>`,
  ];

  if (finding.kind === 'merged') {
    for (const note of finding.aiNotes) {
      const noteText = `AI: ${note.pattern} — ${note.description}${
        note.suggestion ? ` | AI Suggestion: ${note.suggestion}` : ''
      }`;
      lines.push(
        `  <ai-observation skill="${escapeXml(note.skillName)}">${escapeXml(noteText)}</ai-observation>`
      );
    }
  } else if (finding.kind === 'ai-only' && finding.aiNotes[0]) {
    lines.push(
      `  <ai-observation skill="${escapeXml(finding.aiNotes[0].skillName)}">AI: ${escapeXml(finding.aiNotes[0].pattern)}</ai-observation>`
    );
  }

  lines.push('</slop-issue>');
  return lines.join('\n');
}

export const AI_COPY_PRESERVATION_INSTRUCTIONS =
  'Fix the reported issues while preserving existing runtime behavior, public API signatures/exports, and intentional safety mechanisms (validation, authorization, consent, error guards, and existing tests).';

/**
 * Redact common token/key/credential substrings before exporting diagnostic text for AI.
 */
export function redactCredentials(
  text: string,
  knownCredentials: readonly (string | undefined)[] = []
): string {
  let redacted = String(text)
    .replace(
      /\b(?:AIza[0-9A-Za-z_-]{10,}|as_live_[0-9A-Za-z_-]+|ghp_[0-9A-Za-z]+|sk-[0-9A-Za-z_-]{12,}|sb_(?:publishable|secret)_[0-9A-Za-z_-]+)\b/g,
      '[REDACTED_KEY]'
    )
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      '[REDACTED_JWT]'
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(
      /(\b[A-Za-z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD)\b\s*[=:]\s*)(["']?)[^\s"';,]+\2/gi,
      '$1[REDACTED]'
    );
  for (const credential of knownCredentials) {
    if (credential && credential.length >= 8) {
      redacted = redacted.split(credential).join('[REDACTED_KEY]');
    }
  }
  return redacted;
}

/**
 * Format compact, credential-free `<instructions>` + optional `<validation-diagnostics>`
 * preamble for Copy-for-AI exports.
 */
export function buildAiCopyContextPreamble(
  validation?: CodeValidationReport,
  fileFilter?: string
): string {
  const parts = [
    `<instructions>${escapeXml(AI_COPY_PRESERVATION_INSTRUCTIONS)}</instructions>`,
  ];

  if (validation && !validation.passed) {
    const normalizedFilter = fileFilter ? normalizePath(fileFilter) : undefined;
    const diags = validation.diagnostics.filter((d) => {
      if (!normalizedFilter) return true;
      return d.file ? normalizePath(d.file) === normalizedFilter : true;
    });

    if (diags.length > 0) {
      const diagXml = diags
        .slice(0, 12)
        .map((d) => {
          const attrs = [
            ...(d.code ? [`code="${escapeXml(d.code)}"`] : []),
            ...(d.file ? [`file="${escapeXml(d.file)}"`] : []),
            ...(d.line !== undefined ? [`line="${d.line}"`] : []),
          ].join(' ');
          const text = redactCredentials(
            `${d.plainEnglish} (Original: ${d.originalMessage}) | Fix: ${d.suggestion}`
          );
          return `  <diagnostic ${attrs}>${escapeXml(text)}</diagnostic>`;
        })
        .join('\n');
      parts.push(`<validation-diagnostics count="${diags.length}">\n${diagXml}\n</validation-diagnostics>`);
    }
  }

  return parts.join('\n\n');
}

export interface SnippetWindowOptions {
  readonly contextBefore?: number;
  readonly contextAfter?: number;
  readonly maxLines?: number;
}

/**
 * Read bounded 1-based context lines around an affected line range for terminal/HTML snippet display.
 */
export function readCodeSnippetLines(
  file: string,
  line: number,
  endLine?: number,
  targetPath?: string,
  sourceCache?: Map<string, readonly string[] | null>,
  windowOpts?: SnippetWindowOptions
): SnippetLine[] {
  const cache = sourceCache ?? new Map<string, readonly string[] | null>();
  const fileLines = loadFileLinesCached(file, targetPath, cache);

  if (!fileLines || fileLines.length === 0 || line < 1 || line > fileLines.length) {
    return [];
  }

  const before = windowOpts?.contextBefore ?? 1;
  const after = windowOpts?.contextAfter ?? 1;
  const maxLines = windowOpts?.maxLines ?? 5;

  const clampedStart = Math.min(fileLines.length, Math.max(1, line));
  const clampedEnd = Math.min(
    fileLines.length,
    Math.max(clampedStart, endLine && endLine >= clampedStart ? endLine : clampedStart)
  );
  const windowStart = Math.max(1, clampedStart - before);
  const rawWindowEnd = Math.min(fileLines.length, clampedEnd + after);
  const windowEnd = Math.min(rawWindowEnd, windowStart + Math.max(1, maxLines) - 1);

  const out: SnippetLine[] = [];
  for (let ln = windowStart; ln <= windowEnd; ln++) {
    out.push({
      lineNumber: ln,
      text: fileLines[ln - 1] ?? '',
      isHighlighted: ln >= clampedStart && ln <= clampedEnd,
    });
  }
  return out;
}
