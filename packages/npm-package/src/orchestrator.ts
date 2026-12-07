import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import type {
  AiDebtAttribution,
  AntiSlopProjectConfig,
  CodebaseMetrics,
  FileDiscoveryResult,
  MaintenanceImpact,
  QualityGateResult,
  ScanOptions,
  SlopIssue,
  SlopScoreBreakdown,
  WorkerBatchResult,
} from '@anti-slop/shared';
import { discoverFiles } from './discovery';
import { cliFileTypeRegistry } from './discovery/file-types';
import { createFileBatches, getDefaultConcurrency, WorkerPool } from './workers';
import type {
  LocalWorkerBatchResult,
  ShadowDiagnostic,
  ShadowIncompleteFile,
  ShadowScanReport,
} from './workers/shadow-contracts';
import {
  DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS,
  DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
  loadBundledDefaultKnowledgeRulePack,
  loadRulePack,
  resolveDefaultKnowledgeRulePackPath,
  resolveRuleLanguage,
  selectRulePackRules,
  type RulePack,
  type RuntimeBudgetLimits,
} from './knowledge';
import { logger } from './utils/logger';
import { detectCrossFileClones } from './analysis/clone-detector';
import { auditImports } from './analysis/import-audit';
import { detectArchitectureViolations } from './analysis/architecture';
import {
  analyzeGitDiffAndAttribution,
  tagDiffIssuesAndImpact,
} from './analysis/git-diff';
import { evaluateQualityGate } from './analysis/gate';
import { aggregateCodebaseMetrics, computeSlopScore } from './analysis/metrics';
import {
  buildScanCoverage,
  createEmptySlopScore,
  type ScanCoverage,
} from './analysis/coverage';
import { loadProjectConfig } from './config/loader';
import { applyFixesToWorkspace, type FixApplicationResult } from './fixer/autofix';
import {
  runCodeValidation,
  type CodeValidationCommandResult,
  type CodeValidationReport,
  type TranslatedValidationDiagnostic,
} from './validation';
import {
  requireAiConsent,
  runAiHotspotAnalysis,
  type AiHotspotFileReport,
  type AiScanError,
  type AiScanReport,
  type AiSkillFinding,
} from './ai';

export type {
  AiHotspotFileReport,
  AiScanError,
  AiScanReport,
  AiSkillFinding,
  CodeValidationCommandResult,
  CodeValidationReport,
  ShadowDiagnostic,
  ShadowIncompleteFile,
  ShadowScanReport,
  TranslatedValidationDiagnostic,
};

export interface ShadowScanOptions extends ScanOptions {
  /** Opt-in experimental/advisory declarative shadow analysis (remaining non-production rules or custom pack). */
  shadow?: boolean;
  /** Optional override path for a custom declarative shadow rule pack JSON. */
  shadowPackPath?: string;
  /** Optional runtime budget overrides for production declarative evaluation (primarily for testing). */
  productionRuntimeLimits?: Partial<RuntimeBudgetLimits>;
  /** Optional runtime budget overrides for shadow evaluation (primarily for testing). */
  shadowRuntimeLimits?: Partial<RuntimeBudgetLimits>;
  /** Opt-in project-local code validation executed before offline slop scanning. */
  validate?: boolean;
  /** Explicit authorization required before executing project validation commands. */
  authorizeCommands?: boolean;
  /** Optional explicit validation command(s) overriding project-local auto-discovery. */
  validateCommands?: readonly string[];
  /** Optional validation command timeout in milliseconds (default: 30000). */
  validateTimeoutMs?: number;
  /** Opt-in Gemini AI hotspot audit reusing extension skills/models/retry (offline default: false). */
  ai?: boolean;
  /** Explicit consent required before sending source code to Google Gemini. */
  aiConsent?: boolean;
  /** Optional extension skill names ('unified', 'all', or specific skill names). */
  aiSkills?: readonly string[];
  /** Optional extension skill category filter. */
  aiCategory?: string;
  /** Optional Gemini model override resolved through extension models.ts. */
  aiModel?: string;
  /** Optional Gemini API key override (defaults to GEMINI_API_KEY / GOOGLE_API_KEY). */
  aiApiKey?: string;
  /** Maximum number of hotspot files sent to Gemini (default: 5). */
  aiMaxFiles?: number;
}

export interface PipelineResult {
  discovery: FileDiscoveryResult;
  coverage: ScanCoverage;
  batchResults: WorkerBatchResult[];
  issues: SlopIssue[];
  totalProcessedFiles: number;
  totalDurationMs: number;
  metrics: CodebaseMetrics;
  score: SlopScoreBreakdown | null;
  projectConfig: AntiSlopProjectConfig;
  aiAttribution: AiDebtAttribution;
  maintenanceImpact: MaintenanceImpact;
  gateResult: QualityGateResult | null;
  diffScoped: boolean;
  fixResult?: FixApplicationResult;
  productionAnalysis?: ShadowScanReport;
  shadow?: ShadowScanReport;
  validation?: CodeValidationReport;
  ai?: AiScanReport;
}

function compareSlopIssues(a: SlopIssue, b: SlopIssue): number {
  return (
    a.location.file.localeCompare(b.location.file) ||
    a.location.line - b.location.line ||
    a.location.column - b.location.column ||
    a.ruleId.localeCompare(b.ruleId) ||
    a.message.localeCompare(b.message)
  );
}

function compareIncompleteFiles(a: ShadowIncompleteFile, b: ShadowIncompleteFile): number {
  return (
    a.file.localeCompare(b.file) ||
    a.reason.localeCompare(b.reason) ||
    a.message.localeCompare(b.message)
  );
}

interface LoadedRuleSetup {
  readonly pack: RulePack;
  readonly packPath: string;
  readonly diagnostics: ShadowDiagnostic[];
}

interface CachedKbPackEntry {
  readonly packPath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly pack: RulePack;
}

let cachedDefaultKbPack: CachedKbPackEntry | null = null;

function loadValidatedPackFromPath(packPath: string, label: string): LoadedRuleSetup {
  const loaded = loadRulePack(packPath);
  if (!loaded.ok || !loaded.pack) {
    const details = loaded.diagnostics
      .map((d) => `${d.code}${d.path ? ` (${d.path})` : ''}: ${d.message}`)
      .join('; ');
    throw new Error(
      `Invalid ${label} rule pack at ${packPath}: ${details || 'Validation failed.'}`
    );
  }
  return { pack: loaded.pack, packPath, diagnostics: [] };
}

function loadDefaultKbSetup(): LoadedRuleSetup {
  const kbPath = resolveDefaultKnowledgeRulePackPath();
  try {
    const stat = fs.statSync(kbPath);
    if (
      cachedDefaultKbPack &&
      cachedDefaultKbPack.packPath === kbPath &&
      cachedDefaultKbPack.mtimeMs === stat.mtimeMs &&
      cachedDefaultKbPack.size === stat.size
    ) {
      return { pack: cachedDefaultKbPack.pack, packPath: kbPath, diagnostics: [] };
    }
    const setup = loadValidatedPackFromPath(kbPath, 'production knowledge');
    cachedDefaultKbPack = {
      packPath: kbPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      pack: setup.pack,
    };
    return setup;
  } catch {
    const loaded = loadBundledDefaultKnowledgeRulePack();
    if (!loaded.ok || !loaded.pack) {
      const details = loaded.diagnostics
        .map((d) => `${d.code}${d.path ? ` (${d.path})` : ''}: ${d.message}`)
        .join('; ');
      throw new Error(
        `Invalid production knowledge rule pack at ${kbPath}: ${details || 'Validation failed.'}`
      );
    }
    return { pack: loaded.pack, packPath: kbPath, diagnostics: [] };
  }
}

function loadPipelineRuleSetup(options: ShadowScanOptions): {
  production: LoadedRuleSetup;
  excludedLegacyRuleIds: string[];
  shadow?: LoadedRuleSetup;
} {
  const baseKb = loadDefaultKbSetup();

  const production: LoadedRuleSetup = {
    pack: selectRulePackRules(
      baseKb.pack,
      DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
      'include'
    ),
    packPath: baseKb.packPath,
    diagnostics: [],
  };

  let shadow: LoadedRuleSetup | undefined;
  if (options.shadow) {
    if (options.shadowPackPath) {
      shadow = loadValidatedPackFromPath(
        path.resolve(process.cwd(), options.shadowPackPath),
        'shadow'
      );
    } else {
      shadow = {
        pack: selectRulePackRules(
          baseKb.pack,
          DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
          'exclude'
        ),
        packPath: baseKb.packPath,
        diagnostics: [],
      };
    }
  }

  return {
    production,
    excludedLegacyRuleIds: Array.from(DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS),
    ...(shadow ? { shadow } : {}),
  };
}

function appendAll<T>(target: T[], items: readonly T[]): void {
  for (let i = 0; i < items.length; i++) {
    target.push(items[i]);
  }
}

function buildDeclarativeReport(
  pack: RulePack,
  packPath: string,
  loaderDiagnostics: ShadowDiagnostic[],
  batchResults: LocalWorkerBatchResult[],
  selectChannel: (batch: LocalWorkerBatchResult) => LocalWorkerBatchResult['shadowResult'],
  channelLabel: 'production' | 'shadow'
): ShadowScanReport {
  const findings: SlopIssue[] = [];
  const suppressedFindings: SlopIssue[] = [];
  const incompleteFiles: ShadowIncompleteFile[] = [];
  const skippedFiles: string[] = [];
  const diagnostics: ShadowDiagnostic[] = [...loaderDiagnostics];
  let evaluatedFilesCount = 0;
  let visitedNodesCount = 0;
  let traversalStepsCount = 0;
  let anchorDispatchesCount = 0;
  let packOperationsUsed = 0;
  let missingBatchResult = false;

  for (const batch of batchResults) {
    const sr = selectChannel(batch);
    if (!sr) {
      missingBatchResult = true;
      diagnostics.push({
        code:
          channelLabel === 'production'
            ? 'PRODUCTION_MISSING_BATCH_RESULT'
            : 'SHADOW_MISSING_BATCH_RESULT',
        message: `Worker batch ${batch.batchId} returned without ${channelLabel} declarative analysis output.`,
      });
      continue;
    }

    appendAll(findings, sr.findings);
    appendAll(suppressedFindings, sr.suppressedFindings);
    appendAll(incompleteFiles, sr.incompleteFiles);
    appendAll(skippedFiles, sr.skippedFiles);
    evaluatedFilesCount += sr.evaluatedFilesCount;
    visitedNodesCount += sr.stats.visitedNodesCount;
    traversalStepsCount += sr.stats.traversalStepsCount;
    anchorDispatchesCount += sr.stats.anchorDispatchesCount;
    packOperationsUsed += sr.stats.packOperationsUsed;
  }

  findings.sort(compareSlopIssues);
  suppressedFindings.sort(compareSlopIssues);
  incompleteFiles.sort(compareIncompleteFiles);
  skippedFiles.sort((a, b) => a.localeCompare(b));

  for (const inc of incompleteFiles) {
    diagnostics.push({
      code:
        inc.reason === 'PARSE_ERROR'
          ? 'SHADOW_PARSE_ERROR'
          : inc.reason === 'READ_ERROR'
            ? 'SHADOW_READ_ERROR'
            : 'SHADOW_INCOMPLETE_EVALUATION',
      message: `${inc.file}: ${inc.message}`,
      file: inc.file,
      ...(inc.ruleId !== undefined ? { ruleId: inc.ruleId } : {}),
      reason: inc.reason,
    });
  }

  return {
    packId: pack.packId,
    packVersion: pack.packVersion,
    packPath,
    complete: !missingBatchResult && incompleteFiles.length === 0,
    findings,
    suppressedFindings,
    incompleteFiles,
    skippedFiles,
    evaluatedFilesCount,
    diagnostics,
    stats: {
      visitedNodesCount,
      traversalStepsCount,
      anchorDispatchesCount,
      packOperationsUsed,
    },
  };
}

export function buildShadowScanReport(
  pack: RulePack,
  packPath: string,
  loaderDiagnostics: ShadowDiagnostic[],
  batchResults: LocalWorkerBatchResult[]
): ShadowScanReport {
  return buildDeclarativeReport(
    pack,
    packPath,
    loaderDiagnostics,
    batchResults,
    (b) => b.shadowResult,
    'shadow'
  );
}

/**
 * Execute the full AntiSlop discovery, parallel AST analysis, cross-file & architecture audit,
 * git-diff AI attribution, quality gate evaluation, and deterministic scoring pipeline.
 */
export async function runScanPipeline(options: ShadowScanOptions): Promise<PipelineResult> {
  const pipelineStart = performance.now();
  if (options.ai && !options.dryRun) {
    requireAiConsent(options.aiConsent);
  }
  const concurrency = options.concurrency ?? getDefaultConcurrency();
  const resolvedTarget = path.resolve(process.cwd(), options.targetPath || '.');
  const { config: projectConfig } = loadProjectConfig(resolvedTarget, options.configPath);

  // Run explicit opt-in pre-scan code validation BEFORE offline slop scanning (skipped on dryRun).
  // Requires explicit authorization before executing any project command; continues slop scan even if validation fails.
  const validation =
    options.validate && !options.dryRun
      ? runCodeValidation({
          targetPath: resolvedTarget,
          projectConfig,
          authorized: options.authorizeCommands,
          commands: options.validateCommands,
          timeoutMs: options.validateTimeoutMs,
        })
      : undefined;

  // Load and validate bundled production rules and optional shadow pack BEFORE worker startup.
  const ruleSetup = loadPipelineRuleSetup(options);

  const mergedOptions: ScanOptions = {
    ...options,
    ignorePatterns: [
      ...(projectConfig.ignore ?? []),
      ...(options.ignorePatterns ?? []),
    ],
  };

  if (options.verbose) {
    logger.banner();
    logger.info(`Scanning target: "${options.targetPath || process.cwd()}"`);
  }

  const discovery = await discoverFiles(mergedOptions, cliFileTypeRegistry);
  if (
    options.fix &&
    !discovery.files.some((file) => resolveRuleLanguage(file.relativePath) !== null)
  ) {
    throw new Error(
      'Deterministic --fix only supports JavaScript/TypeScript source files (.js, .jsx, .mjs, .cjs, .ts, .tsx, .mts, .cts). No supported files were discovered.'
    );
  }

  if (options.verbose || options.dryRun) {
    logger.printDiscoverySummary(discovery, concurrency);
  }

  const emptyMetrics: CodebaseMetrics = {
    totalLines: 0,
    codeLines: 0,
    commentLines: 0,
    functionCount: 0,
    avgCyclomaticComplexity: 1,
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
  if (options.dryRun) {
    const totalDurationMs = Math.round(performance.now() - pipelineStart);
    logger.success(`Dry run completed in ${totalDurationMs}ms. Ready for Stage 2.`);
    return {
      discovery,
      coverage: buildScanCoverage(discovery.files, [], {
        localSkipped: true,
        aiSkipped: true,
        discoveryIgnoredFiles: discovery.ignoredCount,
      }),
      batchResults: [],
      issues: [],
      totalProcessedFiles: discovery.totalCount,
      totalDurationMs,
      metrics: emptyMetrics,
      score: null,
      projectConfig,
      aiAttribution: emptyAttribution,
      maintenanceImpact: emptyImpact,
      gateResult: null,
      diffScoped: false,
    };
  }

  if (discovery.totalCount === 0) {
    logger.warn('No matching source files discovered in target path.');
    const productionAnalysis = buildDeclarativeReport(
      ruleSetup.production.pack,
      ruleSetup.production.packPath,
      ruleSetup.production.diagnostics,
      [],
      (b) => b.productionResult,
      'production'
    );
    const shadow = ruleSetup.shadow
      ? buildShadowScanReport(
          ruleSetup.shadow.pack,
          ruleSetup.shadow.packPath,
          ruleSetup.shadow.diagnostics,
          []
        )
      : undefined;
    return {
      discovery,
      coverage: buildScanCoverage(discovery.files, [], {
        discoveryIgnoredFiles: discovery.ignoredCount,
      }),
      batchResults: [],
      issues: [],
      totalProcessedFiles: 0,
      totalDurationMs: Math.round(performance.now() - pipelineStart),
      metrics: emptyMetrics,
      score: null,
      projectConfig,
      aiAttribution: emptyAttribution,
      maintenanceImpact: emptyImpact,
      gateResult: null,
      diffScoped: false,
      productionAnalysis,
      ...(shadow ? { shadow } : {}),
      ...(validation ? { validation } : {}),
    };
  }

  // 2. Partition files into batches and run worker pool
  const batches = createFileBatches(discovery.files, concurrency, options.verbose);
  const pool = new WorkerPool(concurrency, undefined, {
    productionPack: ruleSetup.production.pack,
    ...(options.productionRuntimeLimits
      ? { productionRuntimeLimits: options.productionRuntimeLimits }
      : {}),
    excludedLegacyRuleIds: ruleSetup.excludedLegacyRuleIds,
    ...(ruleSetup.shadow
      ? {
          shadowPack: ruleSetup.shadow.pack,
          ...(options.shadowRuntimeLimits
            ? { shadowRuntimeLimits: options.shadowRuntimeLimits }
            : {}),
        }
      : {}),
  });
  let batchResults: LocalWorkerBatchResult[] = [];

  try {
    await pool.initialize();
    batchResults = (await pool.executeBatches(batches)) as LocalWorkerBatchResult[];
  } finally {
    await pool.terminate();
  }

  const productionAnalysis = buildDeclarativeReport(
    ruleSetup.production.pack,
    ruleSetup.production.packPath,
    ruleSetup.production.diagnostics,
    batchResults,
    (b) => b.productionResult,
    'production'
  );

  const shadow = ruleSetup.shadow
    ? buildShadowScanReport(
        ruleSetup.shadow.pack,
        ruleSetup.shadow.packPath,
        ruleSetup.shadow.diagnostics,
        batchResults
      )
    : undefined;

  const totalProcessedFiles = batchResults.reduce((sum, r) => sum + r.processedFiles, 0);
  const localCoverage = buildScanCoverage(discovery.files, batchResults, {
    discoveryIgnoredFiles: discovery.ignoredCount,
  });
  const workerIssues = batchResults.flatMap((r) => r.issues);
  const allFingerprints = batchResults.flatMap((r) => r.fingerprints ?? []);
  const allImports = batchResults.flatMap((r) => r.imports ?? []);
  const allFileMetrics = batchResults.flatMap((r) => r.fileMetrics ?? []);

  const baseDir =
    discovery.totalCount === 1 && discovery.files[0]
      ? path.dirname(discovery.files[0].absolutePath)
      : resolvedTarget;

  // 3. Cross-file & repository architecture audits
  const cloneIssues = detectCrossFileClones(allFingerprints);
  const importIssues = auditImports(allImports);
  const gitContext = analyzeGitDiffAndAttribution(
    baseDir,
    options.baseRef,
    options.headRef || 'HEAD'
  );
  if (options.diffOnly && !gitContext.isGitRepo) {
    throw new Error(
      'Diff-only analysis requires a Git repository; refusing whole-repository attribution.'
    );
  }
  const archRoot = gitContext.isGitRepo ? gitContext.repoRoot : baseDir;
  const archIssues = detectArchitectureViolations(allImports, archRoot, projectConfig);

  let rawIssues = [...workerIssues, ...cloneIssues, ...importIssues, ...archIssues];

  // 4. Git diff scoping, AI debt attribution, and maintenance impact quantification
  const rawMetrics = aggregateCodebaseMetrics(allFileMetrics, rawIssues);
  const {
    issues: taggedIssues,
    aiAttribution,
    maintenanceImpact,
  } = tagDiffIssuesAndImpact(
    rawIssues,
    gitContext,
    baseDir,
    rawMetrics,
    Boolean(options.diffOnly)
  );

  const diffScoped =
    Boolean(options.baseRef || options.diffOnly) &&
    gitContext.isGitRepo &&
    gitContext.diffAvailable === true;

  const finalIssues = options.diffOnly && diffScoped
    ? taggedIssues.filter((i) => i.introducedInDiff)
    : taggedIssues;

  // 5. Optional deterministic auto-fix + verification pass
  let fixResult: FixApplicationResult | undefined;
  if (options.fix) {
    const verifyCommands = options.verify
      ? projectConfig.verifyCommands ?? []
      : [];
    fixResult = applyFixesToWorkspace(finalIssues, baseDir, verifyCommands);
  }

  // 6. Compute deterministic metrics, Slop Index, and CI/CD Quality Gate
  const metrics = aggregateCodebaseMetrics(allFileMetrics, finalIssues);
  const score = localCoverage.deterministicAvailable
    ? computeSlopScore(finalIssues, metrics, localCoverage.locallyAnalyzedFiles)
    : null;
  const gateConfig = {
    ...(projectConfig.gate ?? {}),
    ...(options.gateOverrides ?? {}),
  };
  const gateResult = score
    ? evaluateQualityGate(
        finalIssues,
        score,
        maintenanceImpact,
        gateConfig,
        diffScoped
      )
    : null;

  // 7. Optional consent-gated AI hotspot audit using extension SkillManager & GeminiService
  const ai =
    options.ai && !options.dryRun
      ? await runAiHotspotAnalysis({
          consent: options.aiConsent,
          discoveredFiles: discovery.files,
          localIssues: finalIssues,
          localScore: score ?? createEmptySlopScore(),
          skills: options.aiSkills,
          category: options.aiCategory,
          model: options.aiModel,
          apiKey: options.aiApiKey,
          maxFiles: options.aiMaxFiles,
          localAnalysisUnavailable: !localCoverage.deterministicAvailable,
          logger: options.verbose ? (msg) => logger.warn(msg) : undefined,
        })
      : undefined;

  const totalDurationMs = Math.round(performance.now() - pipelineStart);

  if (options.verbose) {
    logger.success(
      `Dispatched ${batches.length} batch(es) across ${concurrency} workers. Processed ${totalProcessedFiles} files in ${totalDurationMs}ms.`
    );
  }

  return {
    discovery,
    coverage: buildScanCoverage(discovery.files, batchResults, {
      aiReport: ai,
      discoveryIgnoredFiles: discovery.ignoredCount,
    }),
    batchResults,
    issues: finalIssues,
    totalProcessedFiles,
    totalDurationMs,
    metrics,
    score,
    projectConfig,
    aiAttribution,
    maintenanceImpact,
    gateResult,
    diffScoped,
    fixResult,
    productionAnalysis,
    ...(shadow ? { shadow } : {}),
    ...(validation ? { validation } : {}),
    ...(ai ? { ai } : {}),
  };
}
