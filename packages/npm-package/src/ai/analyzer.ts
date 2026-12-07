import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import type {
  DiscoveredFile,
  SlopIssue,
  SlopScoreBreakdown,
} from '@anti-slop/shared';
import {
  loadExtensionAiModules,
  type ExtensionFinding,
  type ExtensionSkillAnalysisResult,
  type ExtensionSkillManager,
  type ExtensionSkillResult,
} from './extension-loader';
import {
  configureCliVscodeRuntime,
  createCliExtensionContext,
} from './vscode-adapter';
import { redactCredentials } from '../reporter/hybrid';
import { AI_ANALYZABLE_EXTENSIONS } from '../discovery/file-types';
import { resolveRuleLanguage } from '../knowledge/eligibility';

export const DEFAULT_AI_MAX_HOTSPOTS = 5;
export const HOTSPOT_SLOP_INDEX_THRESHOLD = 20;

export interface AiSkillFinding extends ExtensionFinding {
  readonly file: string;
  readonly skillName: string;
  readonly skillCategory: string;
}

export interface AiHotspotFileReport {
  readonly file: string;
  readonly localIssueCount: number;
  readonly overallScore: number;
  readonly results: readonly ExtensionSkillResult[];
  readonly findings: readonly AiSkillFinding[];
}

export interface AiScanError {
  readonly file: string;
  readonly error: string;
}

export interface AiCoverageMetrics {
  readonly totalEligibleFiles: number;
  readonly selectedFiles: number;
  readonly attemptedFiles: number;
  readonly successfulFiles: number;
  readonly failedFiles: number;
  readonly skippedFiles: number;
  readonly coveragePercent: number;
  readonly deep: boolean;
  readonly localBypassed: boolean;
  readonly quotaExhausted?: boolean;
  readonly stoppedReason?: string;
  readonly unexpectedPartial?: boolean;
}

export interface AiProgressEvent {
  readonly phase: 'start' | 'file' | 'retry' | 'done';
  readonly file?: string;
  readonly completed: number;
  readonly total: number;
  readonly status?: 'running' | 'ok' | 'error' | 'skipped';
  readonly message?: string;
  readonly elapsedMs: number;
}

export interface AiScanReport {
  readonly consented: boolean;
  readonly model: string;
  readonly configuredModel?: string;
  readonly actualModel?: string;
  readonly mode: 'unified' | 'skills' | 'category';
  readonly selectedSkills: readonly string[];
  readonly hotspotFiles: readonly string[];
  readonly cleanSampleFiles?: readonly string[];
  readonly analyzedFiles: readonly AiHotspotFileReport[];
  readonly findings: readonly AiSkillFinding[];
  readonly errors: readonly AiScanError[];
  readonly coverage?: AiCoverageMetrics;
  readonly durationMs: number;
}

export interface RunAiHotspotAnalysisOptions {
  readonly consent?: boolean;
  readonly discoveredFiles: readonly DiscoveredFile[];
  readonly localIssues: readonly SlopIssue[];
  readonly localScore: SlopScoreBreakdown;
  readonly skills?: readonly string[];
  readonly category?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly maxFiles?: number;
  /** Optional bounded sample count of clean files to audit alongside hotspots (default: 0). */
  readonly maxCleanFiles?: number;
  /** Inspect every eligible source file (including clean files), ignoring bounded limits. */
  readonly deep?: boolean;
  /** True when local detection stage was skipped, enabling AI-only selection without local hotspots. */
  readonly localSkipped?: boolean;
  /** True when local detection ran but no JS/TS AST candidates were available. */
  readonly localAnalysisUnavailable?: boolean;
  readonly pacingMs?: number;
  readonly logger?: (message: string) => void;
  readonly onProgress?: (event: AiProgressEvent) => void;
  /** Per-request SDK HTTP timeout (default 60 seconds). */
  readonly requestTimeoutMs?: number;
  /** Overall cancellation deadline per file (default 90 seconds). */
  readonly fileTimeoutMs?: number;
}

export function requireAiConsent(consent?: boolean): void {
  if (consent !== true) {
    throw new Error(
      'AI analysis requires explicit consent before sending source code to Google Gemini (pass --ai-consent or aiConsent: true).'
    );
  }
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

export interface SelectedHotspot {
  readonly file: DiscoveredFile;
  readonly localIssueCount: number;
}

/**
 * Select hotspot files from existing local deterministic AST results, mirroring the
 * VS Code extension's hotspot threshold (`localIssues.length > 0 || slopIndex >= 20`).
 */
export function selectAiHotspots(
  discoveredFiles: readonly DiscoveredFile[],
  localIssues: readonly SlopIssue[],
  localScore: SlopScoreBreakdown,
  maxFiles: number = DEFAULT_AI_MAX_HOTSPOTS
): SelectedHotspot[] {
  const limit =
    typeof maxFiles === 'number' && Number.isFinite(maxFiles) && maxFiles > 0
      ? Math.floor(maxFiles)
      : DEFAULT_AI_MAX_HOTSPOTS;

  const statsByFile = new Map<string, { issues: number; errors: number }>();
  for (const issue of localIssues) {
    const rel = normalizePath(issue.location.file);
    const curr = statsByFile.get(rel) ?? { issues: 0, errors: 0 };
    curr.issues += 1;
    if (issue.severity === 'error') {
      curr.errors += 1;
    }
    statsByFile.set(rel, curr);
  }

  const withIssues: Array<SelectedHotspot & { errorCount: number }> = [];
  for (const file of discoveredFiles) {
    const rel = normalizePath(file.relativePath);
    const st = statsByFile.get(rel);
    if (st && st.issues > 0) {
      withIssues.push({
        file,
        localIssueCount: st.issues,
        errorCount: st.errors,
      });
    }
  }

  withIssues.sort((a, b) => {
    if (b.errorCount !== a.errorCount) return b.errorCount - a.errorCount;
    if (b.localIssueCount !== a.localIssueCount) {
      return b.localIssueCount - a.localIssueCount;
    }
    return a.file.relativePath.localeCompare(b.file.relativePath);
  });

  if (withIssues.length > 0) {
    return withIssues
      .slice(0, limit)
      .map(({ file, localIssueCount }) => ({ file, localIssueCount }));
  }

  // Match extension workspace triage threshold (`slopIndex >= 20`) when aggregate complexity/clones
  // triggered high Slop Index without per-file AST findings.
  if (localScore.slopIndex >= HOTSPOT_SLOP_INDEX_THRESHOLD && discoveredFiles.length > 0) {
    return [...discoveredFiles]
      .sort((a, b) => b.sizeBytes - a.sizeBytes)
      .slice(0, limit)
      .map((file) => ({ file, localIssueCount: 0 }));
  }

  return [];
}

/**
 * Select bounded targets combining local hotspots with optional clean source files
 * (used by CLI hybrid scanning; preserves hotspot-only defaults when maxCleanFiles <= 0).
 */
export function selectHybridAiTargets(
  discoveredFiles: readonly DiscoveredFile[],
  localIssues: readonly SlopIssue[],
  localScore: SlopScoreBreakdown,
  maxFiles: number = DEFAULT_AI_MAX_HOTSPOTS,
  maxCleanFiles: number = 0,
  modeOpts?: {
    readonly deep?: boolean;
    readonly localSkipped?: boolean;
    readonly localAnalysisUnavailable?: boolean;
  }
): { targets: SelectedHotspot[]; hotspotPaths: string[]; cleanPaths: string[] } {
  const limit =
    typeof maxFiles === 'number' && Number.isFinite(maxFiles) && maxFiles > 0
      ? Math.floor(maxFiles)
      : DEFAULT_AI_MAX_HOTSPOTS;
  const cleanLimit =
    typeof maxCleanFiles === 'number' && Number.isFinite(maxCleanFiles) && maxCleanFiles > 0
      ? Math.floor(maxCleanFiles)
      : 0;

  if (modeOpts?.deep) {
    const allHotspots = modeOpts.localSkipped
      ? []
      : selectAiHotspots(
          discoveredFiles,
          localIssues,
          localScore,
          discoveredFiles.length || limit
        );
    const hotspotRelSet = new Set(allHotspots.map((h) => normalizePath(h.file.relativePath)));
    const remainingClean = discoveredFiles
      .filter((f) => !hotspotRelSet.has(normalizePath(f.relativePath)))
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .map((file) => ({ file, localIssueCount: 0 }));

    return {
      targets: [...allHotspots, ...remainingClean],
      hotspotPaths: allHotspots.map((h) => h.file.relativePath),
      cleanPaths: remainingClean.map((c) => c.file.relativePath),
    };
  }

  if (modeOpts?.localSkipped) {
    const boundedClean = [...discoveredFiles]
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .slice(0, limit)
      .map((file) => ({ file, localIssueCount: 0 }));
    return {
      targets: boundedClean,
      hotspotPaths: [],
      cleanPaths: boundedClean.map((c) => c.file.relativePath),
    };
  }

  if (modeOpts?.localAnalysisUnavailable) {
    const bounded = [...discoveredFiles]
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .slice(0, limit)
      .map((file) => ({ file, localIssueCount: 0 }));
    return {
      targets: bounded,
      hotspotPaths: [],
      cleanPaths: bounded.map((file) => file.file.relativePath),
    };
  }

  if (cleanLimit === 0) {
    const hotspots = selectAiHotspots(discoveredFiles, localIssues, localScore, limit);
    return {
      targets: hotspots,
      hotspotPaths: hotspots.map((h) => h.file.relativePath),
      cleanPaths: [],
    };
  }

  const allHotspots = selectAiHotspots(
    discoveredFiles,
    localIssues,
    localScore,
    discoveredFiles.length || limit
  );
  const hotspotRelSet = new Set(allHotspots.map((h) => normalizePath(h.file.relativePath)));
  const cleanCandidates = discoveredFiles
    .filter((f) => !hotspotRelSet.has(normalizePath(f.relativePath)))
    .sort((a, b) => {
      const localSupportOrder =
        Number(resolveRuleLanguage(a.relativePath) !== null) -
        Number(resolveRuleLanguage(b.relativePath) !== null);
      return localSupportOrder || a.relativePath.localeCompare(b.relativePath);
    });

  const cleanBudget =
    cleanCandidates.length > 0
      ? Math.min(cleanLimit, cleanCandidates.length, limit)
      : 0;
  const hotspotBudget = Math.max(0, limit - (allHotspots.length > 0 && cleanBudget > 0 ? Math.min(cleanBudget, Math.max(1, Math.floor(limit / 3))) : cleanBudget));

  const chosenHotspots = allHotspots.slice(0, hotspotBudget);
  const remaining = Math.max(0, limit - chosenHotspots.length);
  const chosenClean = cleanCandidates.slice(0, Math.min(cleanLimit, remaining)).map((file) => ({
    file,
    localIssueCount: 0,
  }));

  // If clean candidates didn't fill the remaining budget, top up with additional hotspots
  const stillRemaining = Math.max(0, limit - chosenHotspots.length - chosenClean.length);
  const extraHotspots = allHotspots.slice(
    chosenHotspots.length,
    chosenHotspots.length + stillRemaining
  );
  const finalHotspots = [...chosenHotspots, ...extraHotspots];

  return {
    targets: [...finalHotspots, ...chosenClean],
    hotspotPaths: finalHotspots.map((h) => h.file.relativePath),
    cleanPaths: chosenClean.map((c) => c.file.relativePath),
  };
}

function resolveSkillSelection(
  skillManager: ExtensionSkillManager,
  requestedSkills?: readonly string[],
  requestedCategory?: string
): {
  mode: 'unified' | 'skills' | 'category';
  resolvedNames: string[];
  category?: string;
} {
  const available = skillManager.getAvailableSkills();

  if (requestedCategory && requestedCategory.trim().length > 0) {
    const target = requestedCategory.trim();
    const categories = skillManager.getCategories();
    const matchedCat = categories.find(
      (c) => c.toLowerCase() === target.toLowerCase()
    );
    if (!matchedCat) {
      throw new Error(
        `Unknown AI skill category "${target}". Available categories: ${categories.join(', ')}`
      );
    }
    const inCategory = available
      .filter((s) => s.category === matchedCat)
      .map((s) => s.name);
    return {
      mode: 'category',
      resolvedNames: inCategory,
      category: matchedCat,
    };
  }

  const trimmed = (requestedSkills ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (
    trimmed.length === 0 ||
    (trimmed.length === 1 && trimmed[0].toLowerCase() === 'unified')
  ) {
    return {
      mode: 'unified',
      resolvedNames: ['Unified AI Slop Detector'],
    };
  }

  if (trimmed.some((s) => s.toLowerCase() === 'all')) {
    return {
      mode: 'skills',
      resolvedNames: available
        .filter((s) => s.name !== 'Unified AI Slop Detector')
        .map((s) => s.name),
    };
  }

  const resolvedNames: string[] = [];
  const seen = new Set<string>();
  for (const token of trimmed) {
    const lower = token.toLowerCase();
    const exact = available.find((s) => s.name.toLowerCase() === lower);
    const byCategory = available.find((s) => s.category.toLowerCase() === lower);
    const bySubstring = available.filter((s) =>
      s.name.toLowerCase().includes(lower)
    );
    const match =
      exact ??
      byCategory ??
      (bySubstring.length === 1 ? bySubstring[0] : undefined);

    if (!match) {
      throw new Error(
        `Unknown AI skill "${token}". Available skills: ${available.map((s) => s.name).join(', ')}`
      );
    }
    if (!seen.has(match.name)) {
      seen.add(match.name);
      resolvedNames.push(match.name);
    }
  }

  return {
    mode: 'skills',
    resolvedNames,
  };
}

type AiRequestFailureCategory =
  | 'quota'
  | 'authentication'
  | 'model_unavailable'
  | 'service_unavailable'
  | 'timeout'
  | 'network'
  | 'other';

function classifyAiRequestFailure(message: string): AiRequestFailureCategory {
  if (/(?:429|RESOURCE_EXHAUSTED|quota exhausted|rate limit)/i.test(message)) {
    return 'quota';
  }
  if (/(?:API_KEY_INVALID|INVALID_ARGUMENT|key \(invalid, revoked|401|403|PERMISSION_DENIED)/i.test(message)) {
    return 'authentication';
  }
  if (/(?:models unavailable|model unavailable|404|NOT_FOUND)/i.test(message)) {
    return 'model_unavailable';
  }
  if (/(?:temporarily unavailable|503|UNAVAILABLE)/i.test(message)) {
    return 'service_unavailable';
  }
  if (/(?:timed out|timeout|deadline|AbortError|ABORT_ERR)/i.test(message)) {
    return 'timeout';
  }
  if (/(?:network request failed|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|connection reset|TLS)/i.test(message)) {
    return 'network';
  }
  return 'other';
}

/**
 * Run optional consent-gated Gemini AI analysis on selected hotspot/clean files,
 * reusing the compiled VS Code extension's GeminiService, SkillManager, models, and 7 skills.
 */
export async function runAiHotspotAnalysis(
  options: RunAiHotspotAnalysisOptions
): Promise<AiScanReport> {
  requireAiConsent(options.consent);

  const start = performance.now();
  const { geminiClient, skills } = loadExtensionAiModules();

  let currentFile = '';
  let currentCompleted = 0;
  let lastRetryNotice: string | undefined;
  let pendingFallbackModel: string | undefined;
  let stickyFallbackModel: string | undefined;
  let totalSelected = 0;

  const forwardRetryOrLog = (msg: string) => {
    const safeMessage = redactCredentials(msg, [
      options.apiKey,
      process.env.GEMINI_API_KEY,
      process.env.GOOGLE_API_KEY,
    ]);
    options.logger?.(safeMessage);
    if (lastRetryNotice === safeMessage) return;
    lastRetryNotice = safeMessage;
    const fallbackMatch = safeMessage.match(/Switching to ([^\s]+) pool/i);
    if (fallbackMatch?.[1]) {
      pendingFallbackModel = fallbackMatch[1];
    }
    options.onProgress?.({
      phase: 'retry',
      file: currentFile,
      completed: currentCompleted,
      total: totalSelected,
      message: safeMessage,
      elapsedMs: Math.round(performance.now() - start),
    });
  };

  configureCliVscodeRuntime({
    geminiApiKey: options.apiKey,
    model: options.model,
    logger: forwardRetryOrLog,
  });

  const context = createCliExtensionContext();
  const geminiService = geminiClient.GeminiService.getInstance(context);
  const initialized = await geminiService.ensureInitialized();
  if (!initialized) {
    throw new Error(
      'Gemini API key is not configured. Run "antislop config set-key" or set GEMINI_API_KEY for CI. Create a key at https://aistudio.google.com/app/apikey.'
    );
  }

  const { key } = await geminiService.getApiKey();
  const configuredModel = geminiService.getActiveModelName();
  let activeModel = configuredModel;
  const skillManager = new skills.SkillManager(key || '', activeModel, geminiService);
  const selection = resolveSkillSelection(
    skillManager,
    options.skills,
    options.category
  );

  const deep = Boolean(options.deep);
  const localSkipped = Boolean(options.localSkipped);
  const localAnalysisUnavailable = Boolean(options.localAnalysisUnavailable);
  const aiEligibleFiles = options.discoveredFiles.filter((file) =>
    AI_ANALYZABLE_EXTENSIONS.has(file.extension.toLowerCase())
  );
  const { targets: hotspots, hotspotPaths, cleanPaths } = selectHybridAiTargets(
    aiEligibleFiles,
    options.localIssues,
    options.localScore,
    options.maxFiles,
    options.maxCleanFiles ?? 0,
    { deep, localSkipped, localAnalysisUnavailable }
  );

  const totalEligibleFiles = aiEligibleFiles.length;
  totalSelected = hotspots.length;
  const analyzedFiles: AiHotspotFileReport[] = [];
  const allFindings: AiSkillFinding[] = [];
  const errors: AiScanError[] = [];
  let attemptedFiles = 0;
  let successfulFiles = 0;
  let failedFiles = 0;
  let quotaExhausted = false;
  let stoppedReason: string | undefined;
  let unexpectedPartial = false;
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : 60_000;
  const fileTimeoutMs =
    typeof options.fileTimeoutMs === 'number' && options.fileTimeoutMs > 0
      ? options.fileTimeoutMs
      : 90_000;

  options.onProgress?.({
    phase: 'start',
    completed: 0,
    total: totalSelected,
    elapsedMs: Math.round(performance.now() - start),
  });

  for (let i = 0; i < hotspots.length; i++) {
    const hotspot = hotspots[i];
    const relPath = hotspot.file.relativePath;
    currentFile = relPath;
    currentCompleted = i;
    pendingFallbackModel = undefined;
    lastRetryNotice = undefined;
    if (stickyFallbackModel) {
      skillManager.updateModel(stickyFallbackModel);
    }
    attemptedFiles += 1;

    options.onProgress?.({
      phase: 'file',
      file: relPath,
      completed: i,
      total: totalSelected,
      status: 'running',
      elapsedMs: Math.round(performance.now() - start),
    });

    let code: string;
    try {
      code = fs.readFileSync(hotspot.file.absolutePath, 'utf-8');
    } catch (err) {
      failedFiles += 1;
      const errMsg = redactCredentials(err instanceof Error ? err.message : String(err), [
        options.apiKey,
        process.env.GEMINI_API_KEY,
        process.env.GOOGLE_API_KEY,
      ]);
      errors.push({ file: relPath, error: errMsg });
      options.onProgress?.({
        phase: 'file',
        file: relPath,
        completed: i + 1,
        total: totalSelected,
        status: 'error',
        message: errMsg,
        elapsedMs: Math.round(performance.now() - start),
      });
      continue;
    }

    const fileController = new AbortController();
    const fileDeadline = setTimeout(() => {
      fileController.abort(new DOMException(
        `AI request exceeded ${fileTimeoutMs}ms for ${relPath}`,
        'TimeoutError'
      ));
    }, fileTimeoutMs);
    const originalGenerateWithRetry = geminiService.generateWithRetry.bind(geminiService);
    geminiService.generateWithRetry = async (
      prompt,
      customModelOrOpts,
      maxRetriesArg,
      onRetryNoticeArg
    ) => {
      const boundedOpts =
        typeof customModelOrOpts === 'object'
          ? {
              ...customModelOrOpts,
              abortSignal: fileController.signal,
              requestTimeoutMs,
            }
          : {
              customModel: customModelOrOpts,
              maxRetries: maxRetriesArg,
              onRetryNotice: onRetryNoticeArg,
              abortSignal: fileController.signal,
              requestTimeoutMs,
            };
      return originalGenerateWithRetry(prompt, boundedOpts);
    };

    try {
      let skillAnalysis: ExtensionSkillAnalysisResult;
      if (selection.mode === 'unified') {
        skillAnalysis = await skillManager.analyzeUnified(
          code,
          relPath,
          forwardRetryOrLog
        );
      } else if (selection.mode === 'category' && selection.category) {
        skillAnalysis = await skillManager.analyzeByCategory(
          selection.category,
          code,
          relPath
        );
      } else {
        skillAnalysis = await skillManager.analyzeWithAllSkills(
          code,
          relPath,
          selection.resolvedNames
        );
      }

      const fileFindings: AiSkillFinding[] = [];
      for (const sr of skillAnalysis.results) {
        for (const f of sr.findings) {
          const annotated: AiSkillFinding = {
            ...f,
            file: relPath,
            skillName: sr.skillName,
            skillCategory: sr.category,
          };
          fileFindings.push(annotated);
          allFindings.push(annotated);
        }
      }

      analyzedFiles.push({
        file: relPath,
        localIssueCount: hotspot.localIssueCount,
        overallScore: skillAnalysis.overallScore,
        results: skillAnalysis.results,
        findings: fileFindings,
      });
      if (pendingFallbackModel) {
        stickyFallbackModel = pendingFallbackModel;
        activeModel = pendingFallbackModel;
        skillManager.updateModel(pendingFallbackModel);
      } else {
        const successfulModel = geminiService.getActiveModelName();
        if (successfulModel) {
          activeModel = successfulModel;
        }
      }
      successfulFiles += 1;
      clearTimeout(fileDeadline);
      geminiService.generateWithRetry = originalGenerateWithRetry;

      options.onProgress?.({
        phase: 'file',
        file: relPath,
        completed: i + 1,
        total: totalSelected,
        status: 'ok',
        elapsedMs: Math.round(performance.now() - start),
      });

      if (options.pacingMs && options.pacingMs > 0 && i < hotspots.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, options.pacingMs));
      }
    } catch (err) {
      failedFiles += 1;
      clearTimeout(fileDeadline);
      geminiService.generateWithRetry = originalGenerateWithRetry;
      const errMsg = err instanceof Error ? err.message : String(err);
      errors.push({
        file: relPath,
        error: errMsg,
      });
      options.onProgress?.({
        phase: 'file',
        file: relPath,
        completed: i + 1,
        total: totalSelected,
        status: 'error',
        message: errMsg,
        elapsedMs: Math.round(performance.now() - start),
      });

      const failureCategory = classifyAiRequestFailure(errMsg);
      if (
        failureCategory === 'quota' ||
        failureCategory === 'authentication' ||
        failureCategory === 'model_unavailable' ||
        failureCategory === 'service_unavailable'
      ) {
        stoppedReason = stoppedReason || errMsg;
      } else {
        unexpectedPartial = true;
        stoppedReason = stoppedReason || errMsg;
      }
      if (failureCategory === 'quota') {
        quotaExhausted = true;
        stoppedReason = errMsg;
        break;
      }
      if (
        failureCategory === 'authentication' ||
        failureCategory === 'model_unavailable' ||
        failureCategory === 'service_unavailable'
      ) {
        break;
      }
    }
  }

  const skippedFiles = Math.max(0, totalEligibleFiles - attemptedFiles);
  const coveragePercent =
    totalEligibleFiles > 0
      ? Number(((successfulFiles / totalEligibleFiles) * 100).toFixed(1))
      : 0;
  const durationMs = Math.round(performance.now() - start);

  options.onProgress?.({
    phase: 'done',
    completed: successfulFiles,
    total: totalSelected,
    elapsedMs: durationMs,
  });

  return {
    consented: true,
    model: activeModel,
    configuredModel,
    actualModel: activeModel,
    mode: selection.mode,
    selectedSkills: selection.resolvedNames,
    hotspotFiles: hotspotPaths,
    ...(cleanPaths.length > 0 ? { cleanSampleFiles: cleanPaths } : {}),
    analyzedFiles,
    findings: allFindings,
    errors,
    coverage: {
      totalEligibleFiles,
      selectedFiles: totalSelected,
      attemptedFiles,
      successfulFiles,
      failedFiles,
      skippedFiles,
      coveragePercent,
      deep,
      localBypassed: localSkipped,
      ...(quotaExhausted ? { quotaExhausted } : {}),
      ...(stoppedReason ? { stoppedReason } : {}),
      ...(unexpectedPartial ? { unexpectedPartial } : {}),
    },
    durationMs,
  };
}
