import type {
  CodebaseMetrics,
  FileMetrics,
  FunctionFingerprint,
  SlopIssue,
  SlopScoreBreakdown,
} from '@anti-slop/shared';
import { parseSource } from './ast/parser';
import { buildLineMap } from './ast/visitor';
import { executeRules } from './rules';
import { extractFunctionFingerprints, detectCrossFileClones } from './analysis/clone-detector';
import { extractImportsFromAst, auditImports } from './analysis/import-audit';
import {
  computeFileMetrics,
  aggregateCodebaseMetrics,
  computeSlopScore,
} from './analysis/metrics';
import {
  DEFAULT_LIBRARY_REPLACED_LEGACY_RULE_IDS,
  DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
  DEFAULT_RUNTIME_BUDGET_LIMITS,
  compileRulePack,
  evaluateCompiledRulePack,
  loadBundledDefaultKnowledgeRulePack,
  resolveRuleLanguage,
  selectRulePackRules,
  type CompiledRulePack,
} from './knowledge';

export * from './discovery';
export * from './workers';
export * from './orchestrator';
export * from './validation';
export * from './ai';
export * from './utils/logger';
export * from './ast/parser';
export * from './ast/visitor';
export * from './rules';
export * from './config/loader';
export * from './analysis/clone-detector';
export * from './analysis/import-audit';
export * from './analysis/architecture';
export * from './analysis/git-diff';
export * from './analysis/gate';
export * from './analysis/metrics';
export * from './analysis/coverage';
export * from './fixer/autofix';
export { renderTerminalReport } from './reporter/terminal';
export { generateMarkdownReport, writeMarkdownReport } from './reporter/markdown';
export { generateJsonReport, writeJsonReport, type JsonScanReport } from './reporter/json';
export { generateSarifReport, writeSarifReport } from './reporter/sarif';
export {
  generateGithubPrComment,
  upsertGithubPrComment,
  PR_COMMENT_MARKER,
  type PrCommentInput,
} from './reporter/github-pr';
export { uploadScanReport, type UploadScanPayload } from './reporter/upload';
export {
  uploadScanToDashboard,
  type UploadScanOptions,
  type UploadScanResponse,
} from './reporter/uploader';
export {
  runBrowserSupabaseAuthFlow,
  type BrowserAuthFlowOptions,
} from './auth/browser-auth';
export {
  loadStoredAuthSession,
  saveStoredAuthSession,
  clearStoredAuthSession,
  getAuthFilePath,
} from './auth/store';
export * from './refactor';

export interface SingleFileAnalysisResult {
  issues: SlopIssue[];
  fileMetrics: FileMetrics;
  metrics: CodebaseMetrics;
  score: SlopScoreBreakdown | null;
  fingerprints: FunctionFingerprint[];
  parseError?: string;
}

let cachedCompiledProductionPack: CompiledRulePack | null = null;

function getCompiledProductionRulePack(): CompiledRulePack {
  if (cachedCompiledProductionPack) {
    return cachedCompiledProductionPack;
  }
  const loaded = loadBundledDefaultKnowledgeRulePack();
  if (!loaded.ok || !loaded.pack) {
    const details = loaded.diagnostics
      .map((d) => `${d.code}${d.path ? ` (${d.path})` : ''}: ${d.message}`)
      .join('; ');
    throw new Error(
      `Failed to load bundled production rule pack: ${details || 'Validation failed.'}`
    );
  }
  const productionPack = selectRulePackRules(
    loaded.pack,
    DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS,
    'include'
  );
  cachedCompiledProductionPack = compileRulePack(productionPack);
  return cachedCompiledProductionPack;
}

/**
 * Analyze a single in-memory source string deterministically and synchronously using:
 * 1. Legacy SWC AST rules excluding `LOGIC-001` & `LOGIC-002` (replaced by declarative rules
 *    to avoid duplicate findings while retaining legacy `REACT-001` for library compatibility;
 *    full CLI scans additionally suppress noisy `REACT-001`).
 * 2. Production declarative allowlist rules (`LOGIC-001/002/007/008/009/010/013/017/018/022-025`,
 *    `REACT-005/009/010`) with comment-aware catch filtering and inline `antislop-ignore` support.
 * 3. Intra-file clone detection, optional local import audit, and Slop Index scoring (0 AI calls).
 */
export function analyzeSource(
  source: string,
  filePath: string,
  options?: { absolutePath?: string; auditLocalImports?: boolean }
): SingleFileAnalysisResult {
  const parseResult = parseSource(source, options?.absolutePath || filePath);

  if (!parseResult.ast) {
    const emptyFileMetrics: FileMetrics = {
      totalLines: source.split('\n').length,
      codeLines: 0,
      commentLines: 0,
      functionCount: 0,
      avgCyclomaticComplexity: 1,
      maxCyclomaticComplexity: 0,
      maxNestingDepth: 0,
      narratorCommentCount: 0,
    };
    const emptyMetrics = aggregateCodebaseMetrics([emptyFileMetrics], []);
    return {
      issues: [],
      fileMetrics: emptyFileMetrics,
      metrics: emptyMetrics,
      score: null,
      fingerprints: [],
      parseError: parseResult.error,
    };
  }

  const lineMap = buildLineMap(source);
  const legacyIssues = executeRules(parseResult.ast, source, filePath, lineMap, {
    excludedRuleIds: DEFAULT_LIBRARY_REPLACED_LEGACY_RULE_IDS,
  });

  const declarativeIssues: SlopIssue[] = [];
  if (resolveRuleLanguage(filePath)) {
    const evalResult = evaluateCompiledRulePack(
      getCompiledProductionRulePack(),
      parseResult.ast,
      source,
      filePath,
      lineMap,
      { runtimeLimits: DEFAULT_RUNTIME_BUDGET_LIMITS }
    );
    if (evalResult.complete) {
      for (const finding of evalResult.findings) {
        declarativeIssues.push(finding);
      }
    }
  }

  const astIssues = [...legacyIssues, ...declarativeIssues];
  const fingerprints = extractFunctionFingerprints(parseResult.ast, filePath, lineMap);
  const intraClones = detectCrossFileClones(fingerprints);

  let importIssues: SlopIssue[] = [];
  if (options?.auditLocalImports && options.absolutePath) {
    const extracted = extractImportsFromAst(
      parseResult.ast,
      filePath,
      options.absolutePath,
      lineMap
    );
    importIssues = auditImports(extracted);
  }

  const issues = [...astIssues, ...intraClones, ...importIssues];
  const fileMetrics = computeFileMetrics(parseResult.ast, source, lineMap, issues);
  const metrics = aggregateCodebaseMetrics([fileMetrics], issues);
  const score = computeSlopScore(issues, metrics, 1);

  return {
    issues,
    fileMetrics,
    metrics,
    score,
    fingerprints,
  };
}
