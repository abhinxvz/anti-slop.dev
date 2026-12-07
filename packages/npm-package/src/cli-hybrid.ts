import { performance } from 'node:perf_hooks';
import path from 'node:path';
import readline from 'node:readline/promises';
import type {
  AiDebtAttribution,
  CodebaseMetrics,
  MaintenanceImpact,
  OutputFormat,
} from '@anti-slop/shared';
import type { ShadowScanOptions, PipelineResult } from './orchestrator';
import { runScanPipeline } from './orchestrator';
import { discoverFiles } from './discovery';
import { cliFileTypeRegistry } from './discovery/file-types';
import { buildScanCoverage, createEmptySlopScore } from './analysis/coverage';
import { loadProjectConfig } from './config/loader';
import {
  readPersistentAiConsent,
  readProjectCommandAuthorization,
  requireAiConsent,
  runAiHotspotAnalysis,
  writePersistentAiConsent,
  writeProjectCommandAuthorization,
  type AiProgressEvent,
  type AiScanReport,
} from './ai';
import { resolveValidationCommands, runCodeValidation } from './validation';
import {
  redactCredentials,
  type CliStageSummary,
  type StageStatusEntry,
} from './reporter/hybrid';
import { logger } from './utils/logger';

export type PipelineStageName = 'compile' | 'local' | 'ai';

const ALL_STAGE_NAMES: readonly PipelineStageName[] = ['compile', 'local', 'ai'];

export interface CliHybridScanOptions extends Omit<ShadowScanOptions, 'format'> {
  readonly format?: OutputFormat | 'html';
  readonly offline?: boolean;
  readonly saveAiConsent?: boolean;
  readonly revokeAiConsent?: boolean;
  readonly saveValidationAuth?: boolean;
  readonly revokeValidationAuth?: boolean;
  readonly skip?: string | readonly string[];
  readonly skipStages?: ReadonlySet<PipelineStageName>;
  readonly deep?: boolean;
  readonly showProgress?: boolean;
  readonly htmlReport?: boolean;
}

export interface CliHybridScanOutcome {
  readonly result: PipelineResult;
  readonly aiFallbackWarning?: string;
  readonly localSkipped: boolean;
  readonly stages: CliStageSummary;
}

export function isCiEnvironment(): boolean {
  return (
    process.env.CI === 'true' ||
    process.env.CI === '1' ||
    process.env.GITHUB_ACTIONS === 'true' ||
    process.env.CONTINUOUS_INTEGRATION === 'true'
  );
}

/**
 * Parse `-s, --skip` stage specs supporting single stages (`compile`, `local`, `ai`)
 * and combinations (`compile+ai`, `compile,ai`, or multiple CLI arguments).
 * Rejects unknown stage names and skipping all three stages at once.
 */
export function parseSkipStages(
  rawSkip?: string | readonly string[]
): Set<PipelineStageName> {
  const skipped = new Set<PipelineStageName>();
  if (rawSkip === undefined) {
    return skipped;
  }

  const rawItems = Array.isArray(rawSkip) ? rawSkip : [rawSkip];
  if (rawItems.length === 0) {
    return skipped;
  }

  let sawAnyToken = false;
  for (const item of rawItems) {
    const parts = String(item)
      .split(/[+,]/)
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0);
    for (const token of parts) {
      sawAnyToken = true;
      if (!ALL_STAGE_NAMES.includes(token as PipelineStageName)) {
        throw new Error(
          `Invalid --skip stage "${token}". Valid stages are: compile, local, ai.`
        );
      }
      skipped.add(token as PipelineStageName);
    }
  }

  if (!sawAnyToken) {
    throw new Error(
      'Invalid empty --skip value. Valid stages are: compile, local, ai.'
    );
  }

  if (ALL_STAGE_NAMES.every((stage) => skipped.has(stage))) {
    throw new Error(
      'Cannot skip all three pipeline stages (compile, local, ai).'
    );
  }

  return skipped;
}

function hasConfiguredGeminiApiKey(explicitKey?: string): boolean {
  return Boolean(
    (explicitKey && explicitKey.trim().length > 0) ||
      (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0) ||
      (process.env.GOOGLE_API_KEY && process.env.GOOGLE_API_KEY.trim().length > 0)
  );
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function writeLiveProgress(enabled: boolean, message: string): void {
  if (!enabled) return;
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // Non-fatal if stderr is closed
  }
}

function buildEmptyLocalBaseline(
  discovery: Awaited<ReturnType<typeof discoverFiles>>,
  projectConfig: ReturnType<typeof loadProjectConfig>['config'],
  durationMs: number,
  validation?: PipelineResult['validation']
): PipelineResult {
  const emptyMetrics: CodebaseMetrics = {
    totalLines: 0,
    codeLines: 0,
    commentLines: 0,
    functionCount: 0,
    avgCyclomaticComplexity: 0,
    maxCyclomaticComplexity: 0,
    maxNestingDepth: 0,
    duplicateBlockCount: 0,
    narratorCommentCount: 0,
    fixableIssueCount: 0,
    architectureViolationCount: 0,
  };
  const emptyAttribution: AiDebtAttribution = {
    aiAttributedCommits: [],
    aiDebtScore: 0,
    signals: {
      narratorComments: 0,
      unusedSpeculativeImports: 0,
      clonedHelpers: 0,
      placeholderStubs: 0,
      defensiveEmptyCatches: 0,
    },
  };
  const emptyImpact: MaintenanceImpact = {
    newIssuesCount: 0,
    preExistingIssuesCount: 0,
    estimatedDebtHours: 0,
    annualMaintenanceHours: 0,
    riskLevel: 'low',
  };
  return {
    discovery,
    coverage: buildScanCoverage(discovery.files, [], {
      localSkipped: true,
      discoveryIgnoredFiles: discovery.ignoredCount,
    }),
    batchResults: [],
    issues: [],
    totalProcessedFiles: discovery.totalCount,
    totalDurationMs: durationMs,
    metrics: emptyMetrics,
    score: null,
    projectConfig,
    aiAttribution: emptyAttribution,
    maintenanceImpact: emptyImpact,
    gateResult: null,
    diffScoped: false,
    ...(validation ? { validation } : {}),
  };
}

async function promptInteractiveAiConsent(): Promise<{
  consented: boolean;
  persist: boolean;
}> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await rl.question(
      'Gemini API key detected. Run bounded AI audit on hotspots/clean samples? [y/N]: '
    );
    const consented = /^y(?:es)?$/i.test(answer.trim());
    if (!consented) {
      return { consented: false, persist: false };
    }
    const saveAnswer = await rl.question(
      'Remember AI consent for future CLI scans? [y/N]: '
    );
    const persist = /^y(?:es)?$/i.test(saveAnswer.trim());
    return { consented: true, persist };
  } catch {
    return { consented: false, persist: false };
  } finally {
    rl.close();
  }
}

/**
 * CLI hybrid scan orchestrator:
 * 1. Compile / Validation stage: runs authorized project-local build, typecheck, test, or JS/TS checks
 *    using per-project persistent command authorization (strictly separate from AI consent), continuing
 *    subsequent stages even when validation fails.
 * 2. Local AST & declarative rule stage (unless skipped via `--skip local`).
 * 3. Gemini AI hotspot / `--deep` / AI-only audit when API key and explicit/persisted consent exist
 *    (unless skipped via `--skip ai` or `--offline`), preserving partial results on quota exhaustion.
 */
export async function executeCliHybridScan(
  options: CliHybridScanOptions
): Promise<CliHybridScanOutcome> {
  const resolvedTarget = path.resolve(process.cwd(), options.targetPath || '.');
  const skipStages = options.skipStages
    ? new Set(options.skipStages)
    : parseSkipStages(options.skip);

  // Separate persistence stores: validation command auth (per-project) vs AI consent (user-level).
  if (options.revokeValidationAuth) {
    writeProjectCommandAuthorization(resolvedTarget, false);
  }
  if (options.saveValidationAuth) {
    writeProjectCommandAuthorization(resolvedTarget, true);
  }

  if (options.revokeAiConsent) {
    writePersistentAiConsent(false);
  }
  if (options.aiConsent && options.saveAiConsent) {
    writePersistentAiConsent(true);
  }

  const persistentCommandAuth = readProjectCommandAuthorization(resolvedTarget);
  const effectiveCommandAuth =
    Boolean(options.authorizeCommands) ||
    Boolean(options.saveValidationAuth) ||
    persistentCommandAuth.authorized;

  const persistentAiConsent = readPersistentAiConsent();
  let effectiveConsent = Boolean(options.aiConsent) || persistentAiConsent.consented;

  const isHumanFormat =
    !options.format || options.format === 'terminal' || options.format === 'html';
  const showProgress =
    options.showProgress !== undefined ? options.showProgress : isHumanFormat && !options.dryRun;

  // Fail fast before any side effects when explicit `--ai` lacks consent (unless offline/skipped/dry-run).
  if (options.ai && !options.offline && !options.dryRun && !skipStages.has('ai')) {
    requireAiConsent(effectiveConsent);
  }

  const { config: projectConfig } = loadProjectConfig(resolvedTarget, options.configPath);

  // Stage 1: Compile / Validation
  let validationResult: PipelineResult['validation'];
  let compileStage: StageStatusEntry;
  if (skipStages.has('compile')) {
    compileStage = {
      status: 'skipped',
      durationMs: 0,
      detail: 'Skipped via --skip compile',
    };
    writeLiveProgress(showProgress, '[1/3 compile] Skipped via --skip');
  } else if (options.dryRun) {
    compileStage = {
      status: 'skipped',
      durationMs: 0,
      detail: 'Skipped in dry-run mode',
    };
  } else {
    const resolvedCmds = resolveValidationCommands(
      resolvedTarget,
      projectConfig,
      options.validateCommands
    );

    if (options.validate && !effectiveCommandAuth) {
      throw new Error(
        'Code validation requires explicit authorization before executing project commands (pass --authorize-validation or authorizeCommands: true).'
      );
    }

    if (resolvedCmds.commands.length === 0) {
      if (options.validate && effectiveCommandAuth) {
        validationResult = runCodeValidation({
          targetPath: resolvedTarget,
          projectConfig,
          authorized: true,
          commands: options.validateCommands,
          timeoutMs: options.validateTimeoutMs,
        });
      }
      compileStage = {
        status: 'not_configured',
        durationMs: 0,
        detail: 'No build, typecheck, or JS/TS validation commands configured/discovered',
      };
      writeLiveProgress(
        showProgress,
        '[1/3 compile] Not configured (no build/typecheck/validation steps found)'
      );
    } else if (!effectiveCommandAuth) {
      compileStage = {
        status: 'not_authorized',
        durationMs: 0,
        detail: `${resolvedCmds.commands.length} validation command(s) pending authorization (--authorize-validation)`,
      };
      writeLiveProgress(
        showProgress,
        `[1/3 compile] Not authorized (${resolvedCmds.commands.length} command(s) ready; pass --authorize-validation to execute)`
      );
    } else {
      const compileStart = performance.now();
      writeLiveProgress(
        showProgress,
        `[1/3 compile] Running ${resolvedCmds.commands.length} validation command(s): ${resolvedCmds.commands.join(' | ')}`
      );
      validationResult = runCodeValidation({
        targetPath: resolvedTarget,
        projectConfig,
        authorized: true,
        commands: options.validateCommands,
        timeoutMs: options.validateTimeoutMs,
      });
      const compileMs = validationResult.durationMs || Math.round(performance.now() - compileStart);
      if (validationResult.passed) {
        compileStage = {
          status: 'completed',
          durationMs: compileMs,
          detail: `${validationResult.passedCommands}/${validationResult.totalCommands} command(s) passed`,
        };
        writeLiveProgress(
          showProgress,
          `[1/3 compile] Completed (${compileStage.detail}, ${formatElapsed(compileMs)})`
        );
      } else {
        const timeoutNote =
          validationResult.timedOutCommands > 0
            ? `, ${validationResult.timedOutCommands} timed out`
            : '';
        compileStage = {
          status: 'failed',
          durationMs: compileMs,
          detail: `${validationResult.failedCommands}/${validationResult.totalCommands} command(s) failed${timeoutNote}`,
        };
        writeLiveProgress(
          showProgress,
          `[1/3 compile] Failed (${compileStage.detail}, ${formatElapsed(compileMs)}) — continuing remaining stages`
        );
      }
    }
  }

  // Stage 2: Local AST / Declarative Scanning
  const localSkipped = skipStages.has('local');
  let baseResult: PipelineResult;
  let localStage: StageStatusEntry;

  if (localSkipped) {
    const discoveryStart = performance.now();
    const discovery = await discoverFiles(
      {
        ...options,
        format: options.format === 'html' ? 'terminal' : options.format,
        ignorePatterns: [
          ...(projectConfig.ignore ?? []),
          ...(options.ignorePatterns ?? []),
        ],
      },
      cliFileTypeRegistry
    );
    const discoveryMs = Math.round(performance.now() - discoveryStart);
    baseResult = buildEmptyLocalBaseline(
      discovery,
      projectConfig,
      discoveryMs,
      validationResult
    );
    localStage = {
      status: 'skipped',
      durationMs: discoveryMs,
      detail: `Skipped via --skip local (${discovery.totalCount} eligible file(s) discovered)`,
    };
    writeLiveProgress(
      showProgress,
      `[2/3 local] Skipped via --skip local (${discovery.totalCount} file(s) discovered)`
    );
  } else {
    const localStart = performance.now();
    writeLiveProgress(showProgress, `[2/3 local] Scanning ${options.targetPath || '.'}...`);
    const localOptions: ShadowScanOptions = {
      ...options,
      format: options.format === 'html' ? 'terminal' : options.format,
      validate: false,
      ai: false,
    };
    const scanned = await runScanPipeline(localOptions);
    baseResult = validationResult ? { ...scanned, validation: validationResult } : scanned;
    const localMs = baseResult.totalDurationMs || Math.round(performance.now() - localStart);
    localStage = options.dryRun
      ? {
          status: 'skipped',
          durationMs: localMs,
          detail: 'Skipped in dry-run mode',
        }
      : {
          status: 'completed',
          durationMs: localMs,
          detail: `${baseResult.totalProcessedFiles} file(s), ${baseResult.issues.length} issue(s)`,
        };
    if (!options.dryRun) {
      writeLiveProgress(
        showProgress,
        `[2/3 local] Completed (${localStage.detail}, ${formatElapsed(localMs)})`
      );
    }
  }

  // Stage 3: Gemini AI Audit
  if (skipStages.has('ai')) {
    writeLiveProgress(showProgress, '[3/3 ai] Skipped via --skip ai');
    return {
      result: {
        ...baseResult,
        coverage: buildScanCoverage(baseResult.discovery.files, baseResult.batchResults, {
          localSkipped,
          aiSkipped: true,
          discoveryIgnoredFiles: baseResult.discovery.ignoredCount,
        }),
      },
      localSkipped,
      stages: {
        compile: compileStage,
        local: localStage,
        ai: {
          status: 'skipped',
          durationMs: 0,
          detail: 'Skipped via --skip ai',
        },
      },
    };
  }

  if (options.dryRun || options.offline) {
    const detail = options.dryRun ? 'Skipped in dry-run mode' : 'Disabled via --offline';
    if (!options.dryRun) {
      writeLiveProgress(showProgress, `[3/3 ai] Skipped (${detail})`);
    }
    return {
      result: {
        ...baseResult,
        coverage: buildScanCoverage(baseResult.discovery.files, baseResult.batchResults, {
          localSkipped,
          aiSkipped: true,
          discoveryIgnoredFiles: baseResult.discovery.ignoredCount,
        }),
      },
      localSkipped,
      stages: {
        compile: compileStage,
        local: localStage,
        ai: {
          status: 'skipped',
          durationMs: 0,
          detail,
        },
      },
    };
  }

  const keyPresent = hasConfiguredGeminiApiKey(options.aiApiKey);

  if (
    !options.ai &&
    !effectiveConsent &&
    !options.revokeAiConsent &&
    keyPresent &&
    isHumanFormat &&
    !isCiEnvironment() &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY)
  ) {
    const interactive = await promptInteractiveAiConsent();
    effectiveConsent = interactive.consented;
    if (interactive.consented && interactive.persist) {
      writePersistentAiConsent(true);
    }
  }

  const explicitAiRequested = Boolean(options.ai);
  const autoHybridEnabled = Boolean(keyPresent && effectiveConsent);
  if (!explicitAiRequested && !autoHybridEnabled) {
    const aiStage: StageStatusEntry = !keyPresent
      ? {
          status: 'not_configured',
          durationMs: 0,
          detail: 'Gemini API key not configured (run antislop config set-key or set GEMINI_API_KEY for CI)',
        }
      : {
          status: 'not_authorized',
          durationMs: 0,
          detail: 'AI upload consent not granted (pass --ai-consent / --save-ai-consent)',
        };
    writeLiveProgress(showProgress, `[3/3 ai] ${aiStage.status === 'not_configured' ? 'Not configured' : 'Not authorized'} (${aiStage.detail})`);
    return {
      result: {
        ...baseResult,
        coverage: buildScanCoverage(baseResult.discovery.files, baseResult.batchResults, {
          localSkipped,
          aiSkipped: true,
          discoveryIgnoredFiles: baseResult.discovery.ignoredCount,
        }),
      },
      localSkipped,
      stages: {
        compile: compileStage,
        local: localStage,
        ai: aiStage,
      },
    };
  }

  if (explicitAiRequested && !keyPresent) {
    throw new Error(
      'Gemini API key is not configured. Run "antislop config set-key" or set GEMINI_API_KEY for CI. Create a key at https://aistudio.google.com/app/apikey.'
    );
  }

  const maxFiles = options.aiMaxFiles ?? 5;
  const maxCleanFiles = maxFiles <= 1 ? 0 : 2;
  const handleAiProgress = (event: AiProgressEvent) => {
    if (!showProgress) return;
    if (event.phase === 'start') {
      const scope = [
        options.deep ? 'deep coverage' : 'bounded',
        localSkipped ? 'AI-only' : 'hybrid',
      ].join(', ');
      writeLiveProgress(
        true,
        `[3/3 ai] Analyzing ${event.total} file(s) (${scope})...`
      );
      return;
    }
    if (event.phase === 'retry') {
      writeLiveProgress(
        true,
        `  [ai ${event.completed}/${event.total}] Retrying ${event.file ?? 'current file'}: ${event.message ?? 'transient failure'} (${formatElapsed(event.elapsedMs)})`
      );
      return;
    }
    if (event.phase === 'file') {
      if (event.status === 'running') {
        writeLiveProgress(
          true,
          `  [ai ${event.completed}/${event.total}] Inspecting ${event.file ?? ''} (${formatElapsed(event.elapsedMs)})`
        );
      } else {
        const tag = event.status === 'ok' ? 'Done' : event.status === 'skipped' ? 'Skipped' : 'Error';
        const suffix = event.message ? ` — ${event.message}` : '';
        writeLiveProgress(
          true,
          `  [ai ${event.completed}/${event.total}] ${tag} ${event.file ?? ''}${suffix} (${formatElapsed(event.elapsedMs)})`
        );
      }
      return;
    }
    if (event.phase === 'done') {
      writeLiveProgress(
        true,
        `[3/3 ai] Finished (${event.completed}/${event.total}, ${formatElapsed(event.elapsedMs)})`
      );
    }
  };

  let aiReport: AiScanReport;
  const aiStageStart = performance.now();
  try {
    aiReport = await runAiHotspotAnalysis({
      consent: effectiveConsent,
      discoveredFiles: baseResult.discovery.files,
      localIssues: baseResult.issues,
      localScore: baseResult.score ?? createEmptySlopScore(),
      skills: options.aiSkills,
      category: options.aiCategory,
      model: options.aiModel,
      apiKey: options.aiApiKey,
      maxFiles,
      maxCleanFiles,
      deep: Boolean(options.deep),
      localSkipped,
      localAnalysisUnavailable: !baseResult.coverage.deterministicAvailable,
      onProgress: handleAiProgress,
      logger: options.verbose ? (msg) => logger.warn(msg) : undefined,
    });
  } catch (err: unknown) {
    const msg = redactCredentials(err instanceof Error ? err.message : String(err), [
      options.aiApiKey,
      process.env.GEMINI_API_KEY,
      process.env.GOOGLE_API_KEY,
    ]);
    if (explicitAiRequested && /^Unknown AI (?:skill|skill category)/i.test(msg)) {
      throw err;
    }
    writeLiveProgress(showProgress, `[3/3 ai] Failed (${msg})`);
    return {
      result: {
        ...baseResult,
        coverage: buildScanCoverage(baseResult.discovery.files, baseResult.batchResults, {
          localSkipped,
          aiFailed: true,
          discoveryIgnoredFiles: baseResult.discovery.ignoredCount,
        }),
      },
      aiFallbackWarning: `Gemini AI unavailable (${msg}); continuing with offline AST results.`,
      localSkipped,
      stages: {
        compile: compileStage,
        local: localStage,
        ai: {
          status: 'failed',
          durationMs: Math.round(performance.now() - aiStageStart),
          detail: msg,
        },
      },
    };
  }

  const cov = aiReport.coverage ?? {
    totalEligibleFiles: baseResult.discovery.totalCount,
    selectedFiles: aiReport.hotspotFiles.length,
    attemptedFiles: aiReport.hotspotFiles.length,
    successfulFiles: aiReport.analyzedFiles.length,
    failedFiles: aiReport.errors.length,
    skippedFiles: 0,
    coveragePercent:
      aiReport.hotspotFiles.length > 0
        ? Math.round((aiReport.analyzedFiles.length / aiReport.hotspotFiles.length) * 100)
        : 0,
    deep: Boolean(options.deep),
    localBypassed: localSkipped,
  };
  let aiStage: StageStatusEntry;
  if (cov.selectedFiles === 0) {
    aiStage = {
      status: 'completed',
      durationMs: aiReport.durationMs,
      detail: '0 eligible source files for AI analysis',
    };
  } else if (cov.successfulFiles === 0 && cov.failedFiles > 0) {
    aiStage = {
      status: 'failed',
      durationMs: aiReport.durationMs,
      detail: cov.stoppedReason || aiReport.errors[0]?.error || 'All AI file analyses failed',
    };
  } else if (
    cov.failedFiles > 0 ||
    cov.quotaExhausted ||
    cov.unexpectedPartial ||
    (cov.deep && cov.skippedFiles > 0)
  ) {
    aiStage = {
      status: 'partial',
      durationMs: aiReport.durationMs,
      detail: `${cov.successfulFiles}/${cov.selectedFiles} succeeded (${cov.coveragePercent}%)${cov.stoppedReason ? ` — ${cov.stoppedReason}` : ''}`,
    };
  } else {
    aiStage = {
      status: 'completed',
      durationMs: aiReport.durationMs,
      detail: `${cov.successfulFiles}/${cov.selectedFiles} succeeded (${cov.coveragePercent}%)`,
    };
  }

  // Surface a graceful offline fallback note if all AI file calls failed (or partial quota warning)
  const aiFallbackWarning =
    aiReport.errors.length > 0 && aiReport.analyzedFiles.length === 0
      ? `Gemini AI failed for all inspected files (${aiReport.errors[0].error}); ${localSkipped ? 'showing AI failure summary.' : 'showing offline AST results.'}`
      : cov.quotaExhausted
        ? `Gemini AI quota/rate-limit hit (${cov.successfulFiles}/${cov.selectedFiles} analyzed); preserving partial AI findings.`
        : cov.stoppedReason && cov.successfulFiles > 0
          ? `Gemini AI stopped after ${cov.successfulFiles}/${cov.selectedFiles} files: ${cov.stoppedReason}; preserving partial AI findings and local results.`
        : undefined;

  return {
    result: {
      ...baseResult,
      coverage: buildScanCoverage(baseResult.discovery.files, baseResult.batchResults, {
        localSkipped,
        aiReport,
        discoveryIgnoredFiles: baseResult.discovery.ignoredCount,
      }),
      ai: aiReport,
    },
    ...(aiFallbackWarning ? { aiFallbackWarning } : {}),
    localSkipped,
    stages: {
      compile: compileStage,
      local: localStage,
      ai: aiStage,
    },
  };
}
