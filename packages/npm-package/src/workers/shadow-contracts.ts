import type { Module } from '@swc/core';
import type {
  SlopIssue,
  WorkerBatchResult,
  WorkerBatchTask,
} from '@anti-slop/shared';
import type { LineMap } from '../ast/visitor';
import {
  evaluateCompiledRulePack,
  type CompiledRulePack,
  type IncompleteAnalysisReason,
  type RulePack,
  type RuntimeBudgetLimits,
} from '../knowledge';

export interface ShadowIncompleteFile {
  readonly file: string;
  readonly reason: IncompleteAnalysisReason | 'PARSE_ERROR' | 'READ_ERROR';
  readonly message: string;
  readonly ruleId?: string;
}

export interface ShadowDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly file?: string;
  readonly ruleId?: string;
  readonly reason?: ShadowIncompleteFile['reason'];
}

export interface ShadowScanReport {
  readonly packId: string;
  readonly packVersion: string;
  readonly packPath: string;
  readonly complete: boolean;
  readonly findings: SlopIssue[];
  readonly suppressedFindings: SlopIssue[];
  readonly incompleteFiles: ShadowIncompleteFile[];
  readonly skippedFiles: string[];
  readonly evaluatedFilesCount: number;
  readonly diagnostics: ShadowDiagnostic[];
  readonly stats: {
    readonly visitedNodesCount: number;
    readonly traversalStepsCount: number;
    readonly anchorDispatchesCount: number;
    readonly packOperationsUsed: number;
  };
}

export interface ShadowBatchResult {
  readonly packId: string;
  readonly packVersion: string;
  readonly findings: readonly SlopIssue[];
  readonly suppressedFindings: readonly SlopIssue[];
  readonly incompleteFiles: readonly ShadowIncompleteFile[];
  readonly skippedFiles: readonly string[];
  readonly evaluatedFilesCount: number;
  readonly stats: {
    readonly visitedNodesCount: number;
    readonly traversalStepsCount: number;
    readonly anchorDispatchesCount: number;
    readonly packOperationsUsed: number;
  };
}

export interface LocalWorkerBatchResult extends WorkerBatchResult {
  localAnalyzedFiles?: string[];
  productionResult?: ShadowBatchResult;
  shadowResult?: ShadowBatchResult;
}

export type LocalWorkerOutboundMessage =
  | { type: 'WORKER_READY' }
  | { type: 'BATCH_SUCCESS'; payload: LocalWorkerBatchResult }
  | { type: 'BATCH_ERROR'; batchId: number; error: string };

export type LocalWorkerInboundMessage =
  | { type: 'PROCESS_BATCH'; payload: WorkerBatchTask }
  | { type: 'SHUTDOWN' };

export interface WorkerShadowInitData {
  readonly productionPack?: RulePack;
  readonly productionRuntimeLimits?: Partial<RuntimeBudgetLimits>;
  readonly excludedLegacyRuleIds?: readonly string[];
  readonly shadowPack?: RulePack;
  readonly shadowRuntimeLimits?: Partial<RuntimeBudgetLimits>;
}

export interface RecordedAstEvaluation {
  readonly complete: boolean;
  readonly findings: readonly SlopIssue[];
  readonly errorMessage?: string;
}

export interface ShadowBatchAccumulator {
  recordEvaluatedAst(
    ast: Module,
    source: string,
    relativePath: string,
    lineMap: LineMap
  ): RecordedAstEvaluation;
  recordParseFailure(relativePath: string, message: string): void;
  recordReadFailure(relativePath: string, message: string): void;
  recordSkippedFile(relativePath: string): void;
  finalize(): ShadowBatchResult;
}

function appendAll<T>(target: T[], items: readonly T[]): void {
  for (let i = 0; i < items.length; i++) {
    target.push(items[i]);
  }
}

export function createShadowBatchAccumulator(
  compiledPack: CompiledRulePack,
  runtimeLimits?: Partial<RuntimeBudgetLimits>
): ShadowBatchAccumulator {
  const findings: SlopIssue[] = [];
  const suppressedFindings: SlopIssue[] = [];
  const incompleteFiles: ShadowIncompleteFile[] = [];
  const skippedFiles: string[] = [];
  let evaluatedFilesCount = 0;
  let visitedNodesCount = 0;
  let traversalStepsCount = 0;
  let anchorDispatchesCount = 0;
  let packOperationsUsed = 0;

  return {
    recordEvaluatedAst(ast, source, relativePath, lineMap) {
      const evalRes = evaluateCompiledRulePack(
        compiledPack,
        ast,
        source,
        relativePath,
        lineMap,
        runtimeLimits ? { runtimeLimits } : undefined
      );

      visitedNodesCount += evalRes.stats.visitedNodesCount;
      traversalStepsCount += evalRes.stats.traversalStepsCount;
      anchorDispatchesCount += evalRes.stats.anchorDispatchesCount;
      packOperationsUsed += evalRes.stats.packOperationsUsed;

      if (!evalRes.complete) {
        const firstDiag = evalRes.diagnostics[0];
        const msg = firstDiag?.message ?? 'Incomplete declarative evaluation.';
        incompleteFiles.push({
          file: relativePath,
          reason: evalRes.incompleteReason ?? 'EVALUATION_ERROR',
          message: msg,
          ...(firstDiag?.ruleId !== undefined ? { ruleId: firstDiag.ruleId } : {}),
        });
        return {
          complete: false,
          findings: [],
          errorMessage: msg,
        };
      }

      if (evalRes.language === null || evalRes.stats.eligibleRulesCount === 0) {
        skippedFiles.push(relativePath);
        return { complete: true, findings: [] };
      }

      evaluatedFilesCount++;
      appendAll(findings, evalRes.findings);
      appendAll(suppressedFindings, evalRes.suppressedFindings);
      return { complete: true, findings: evalRes.findings };
    },

    recordParseFailure(relativePath, message) {
      incompleteFiles.push({
        file: relativePath,
        reason: 'PARSE_ERROR',
        message,
      });
    },

    recordReadFailure(relativePath, message) {
      incompleteFiles.push({
        file: relativePath,
        reason: 'READ_ERROR',
        message,
      });
    },

    recordSkippedFile(relativePath) {
      skippedFiles.push(relativePath);
    },

    finalize() {
      return {
        packId: compiledPack.pack.packId,
        packVersion: compiledPack.pack.packVersion,
        findings,
        suppressedFindings,
        incompleteFiles,
        skippedFiles,
        evaluatedFilesCount,
        stats: {
          visitedNodesCount,
          traversalStepsCount,
          anchorDispatchesCount,
          packOperationsUsed,
        },
      };
    },
  };
}
