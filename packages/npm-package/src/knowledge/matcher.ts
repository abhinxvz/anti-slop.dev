import { randomUUID } from 'node:crypto';
import type { Module } from '@swc/core';
import type { SlopIssue } from '@anti-slop/shared';
import {
  buildLineMap,
  isAstNode,
  trySpanToSourceLocation,
  visitAstWithContext,
  type AstTraversalStats,
  type LineMap,
} from '../ast/visitor';
import type { CompiledRule, CompiledRulePack, EvalRuntimeContext } from './compiler';
import {
  buildCommentIndex,
  buildScopeIndex,
  type CommentIndex,
  type ScopeIndex,
} from './context-analysis';
import { compileRulePack } from './compiler';
import { isRuleEligibleForFile, resolveRuleLanguage } from './eligibility';
import {
  BudgetExhaustedError,
  EvaluationBudgetTracker,
  resolveRuntimeBudgetLimits,
  type IncompleteAnalysisReason,
  type RuntimeBudgetLimits,
} from './evaluation-budget';
import type { RuleLanguage, RulePack } from './types';

export interface ExperimentalEvaluationDiagnostic {
  readonly reason: IncompleteAnalysisReason;
  readonly message: string;
  readonly ruleId?: string;
}

export interface ExperimentalEvaluationStats {
  readonly eligibleRulesCount: number;
  readonly visitedNodesCount: number;
  readonly traversalStepsCount: number;
  readonly anchorDispatchesCount: number;
  readonly packOperationsUsed: number;
  readonly predicateEvaluationsCount: number;
  readonly pathStepsCount: number;
  readonly parenUnwrapsCount: number;
  readonly arrayItemsScannedCount: number;
}

export interface ExperimentalEvaluationResult {
  readonly packId: string;
  readonly packVersion: string;
  readonly filePath: string;
  readonly language: RuleLanguage | null;
  readonly complete: boolean;
  readonly findings: readonly SlopIssue[];
  readonly suppressedFindings: readonly SlopIssue[];
  readonly incompleteReason?: IncompleteAnalysisReason;
  readonly diagnostics: readonly ExperimentalEvaluationDiagnostic[];
  readonly stats: ExperimentalEvaluationStats;
}

export interface EvaluateRulePackOptions {
  readonly runtimeLimits?: Partial<RuntimeBudgetLimits>;
}

function isInlineSuppressed(lines: readonly string[], issue: SlopIssue): boolean {
  const lineIdx = issue.location.line - 1;
  const candidates = [lines[lineIdx] || '', lines[lineIdx - 1] || ''];
  for (const line of candidates) {
    const match = line.match(/antislop-ignore(?:\s+([A-Z0-9-]+))?/i);
    if (match) {
      const targetRule = match[1];
      if (!targetRule || targetRule.toUpperCase() === issue.ruleId.toUpperCase()) {
        return true;
      }
    }
  }
  return false;
}

function makeIncompleteResult(
  compiledPack: CompiledRulePack,
  filePath: string,
  language: RuleLanguage | null,
  eligibleRulesCount: number,
  visitedNodesCount: number,
  traversalStepsCount: number,
  budget: EvaluationBudgetTracker,
  reason: IncompleteAnalysisReason,
  message: string,
  ruleId?: string
): ExperimentalEvaluationResult {
  const snap = budget.getSnapshot();
  return Object.freeze({
    packId: compiledPack.pack.packId,
    packVersion: compiledPack.pack.packVersion,
    filePath,
    language,
    complete: false,
    findings: Object.freeze([]),
    suppressedFindings: Object.freeze([]),
    incompleteReason: reason,
    diagnostics: Object.freeze([
      Object.freeze({
        reason,
        message,
        ...(ruleId !== undefined ? { ruleId } : {}),
      }),
    ]),
    stats: Object.freeze({
      eligibleRulesCount,
      visitedNodesCount,
      traversalStepsCount,
      anchorDispatchesCount: snap.dispatchesCount,
      packOperationsUsed: snap.packOperationsUsed,
      predicateEvaluationsCount: snap.predicateEvaluationsCount,
      pathStepsCount: snap.pathStepsCount,
      parenUnwrapsCount: snap.parenUnwrapsCount,
      arrayItemsScannedCount: snap.arrayItemsScannedCount,
    }),
  });
}

/**
 * Execute a compiled declarative rule pack against a pre-parsed SWC AST in a single
 * primary traversal without mutating source files or impacting production scoring/gates.
 */
export function evaluateCompiledRulePack(
  compiledPack: CompiledRulePack,
  ast: Module,
  source: string,
  filePath: string,
  lineMap?: LineMap,
  options?: EvaluateRulePackOptions
): ExperimentalEvaluationResult {
  const limits = resolveRuntimeBudgetLimits(options?.runtimeLimits);
  const budget = new EvaluationBudgetTracker(limits);
  const language = resolveRuleLanguage(filePath);

  if (!language) {
    const snap = budget.getSnapshot();
    return Object.freeze({
      packId: compiledPack.pack.packId,
      packVersion: compiledPack.pack.packVersion,
      filePath,
      language: null,
      complete: true,
      findings: Object.freeze([]),
      suppressedFindings: Object.freeze([]),
      diagnostics: Object.freeze([]),
      stats: Object.freeze({
        eligibleRulesCount: 0,
        visitedNodesCount: 0,
        traversalStepsCount: 0,
        anchorDispatchesCount: snap.dispatchesCount,
        packOperationsUsed: snap.packOperationsUsed,
        predicateEvaluationsCount: snap.predicateEvaluationsCount,
        pathStepsCount: snap.pathStepsCount,
        parenUnwrapsCount: snap.parenUnwrapsCount,
        arrayItemsScannedCount: snap.arrayItemsScannedCount,
      }),
    });
  }

  if (!isAstNode(ast)) {
    return makeIncompleteResult(
      compiledPack,
      filePath,
      language,
      0,
      0,
      0,
      budget,
      'EVALUATION_ERROR',
      'Invalid AST root provided to declarative matcher.'
    );
  }

  const eligibleByEntryKind = new Map<string, readonly CompiledRule[]>();
  let eligibleRulesCount = 0;

  for (const [entryKind, rules] of compiledPack.rulesByEntryKind.entries()) {
    const filtered: CompiledRule[] = [];
    for (let i = 0; i < rules.length; i++) {
      if (isRuleEligibleForFile(rules[i].definition, filePath, language)) {
        filtered.push(rules[i]);
        eligibleRulesCount++;
      }
    }
    if (filtered.length > 0) {
      eligibleByEntryKind.set(entryKind, filtered);
    }
  }

  if (eligibleRulesCount === 0) {
    const snap = budget.getSnapshot();
    return Object.freeze({
      packId: compiledPack.pack.packId,
      packVersion: compiledPack.pack.packVersion,
      filePath,
      language,
      complete: true,
      findings: Object.freeze([]),
      suppressedFindings: Object.freeze([]),
      diagnostics: Object.freeze([]),
      stats: Object.freeze({
        eligibleRulesCount: 0,
        visitedNodesCount: 0,
        traversalStepsCount: 0,
        anchorDispatchesCount: snap.dispatchesCount,
        packOperationsUsed: snap.packOperationsUsed,
        predicateEvaluationsCount: snap.predicateEvaluationsCount,
        pathStepsCount: snap.pathStepsCount,
        parenUnwrapsCount: snap.parenUnwrapsCount,
        arrayItemsScannedCount: snap.arrayItemsScannedCount,
      }),
    });
  }

  const effectiveLineMap = lineMap ?? buildLineMap(source);
  const findings: SlopIssue[] = [];
  const suppressedFindings: SlopIssue[] = [];
  let sourceLines: string[] | undefined;
  let visitedNodesCount = 0;
  const traversalStats: AstTraversalStats = {
    visitedTypedNodes: 0,
    visitedUntypedObjects: 0,
    visitedArrays: 0,
    traversalSteps: 0,
  };

  try {
    let commentIndex: CommentIndex | undefined;
    let scopeIndex: ScopeIndex | undefined;

    if (compiledPack.usesComments) {
      commentIndex = buildCommentIndex(ast, effectiveLineMap, budget);
    }
    if (compiledPack.usesScopes) {
      scopeIndex = buildScopeIndex(ast, budget);
    }

    const ancestorTrail: Record<string, any>[] = [];

    visitAstWithContext(
      ast,
      (node, ctx) => {
        visitedNodesCount++;
        while (
          ancestorTrail.length > 0 &&
          ancestorTrail[ancestorTrail.length - 1] !== ctx.nearestTypedParent
        ) {
          ancestorTrail.pop();
        }

        const candidates = eligibleByEntryKind.get(node.type);
        if (candidates) {
          const evalCtx: EvalRuntimeContext = {
            ancestors: ancestorTrail,
            captures: new Map(),
            commentIndex,
            scopeIndex,
          };

          for (let i = 0; i < candidates.length; i++) {
            const compiledRule = candidates[i];
            const ruleDef = compiledRule.definition;
            budget.beginRule(ruleDef.id);
            budget.chargeDispatch();
            evalCtx.captures.clear();

            if (compiledRule.match(node, budget, evalCtx)) {
              const location = trySpanToSourceLocation(
                effectiveLineMap,
                node.span,
                filePath
              );
              if (!location) {
                throw new BudgetExhaustedError(
                  'INVALID_ANCHOR_SPAN',
                  `Matched anchor node "${node.type}" for rule "${ruleDef.id}" has a missing or invalid span.`,
                  ruleDef.id
                );
              }

              const issue: SlopIssue = {
                id: randomUUID(),
                ruleId: ruleDef.id,
                category: ruleDef.category,
                severity: ruleDef.severity,
                source: 'ast',
                message: ruleDef.message,
                explanation: ruleDef.explanation,
                location,
                remediationSuggestion: ruleDef.remediationSuggestion,
              };

              if (!sourceLines) {
                sourceLines = source.split('\n');
              }
              if (isInlineSuppressed(sourceLines, issue)) {
                suppressedFindings.push(issue);
              } else {
                findings.push(issue);
              }
            }
          }
        }

        ancestorTrail.push(node);
      },
      {
        maxDepth: limits.maxAstTraversalDepth,
        maxSteps: limits.maxAstTraversalStepsPerFile,
        traversalStats,
        onMaxDepthExceeded: (_node, depth) => {
          throw new BudgetExhaustedError(
            'AST_DEPTH_EXCEEDED',
            `AST traversal depth (${depth}) exceeded limit of ${limits.maxAstTraversalDepth}.`,
            budget.getCurrentRuleId()
          );
        },
        onMaxStepsExceeded: (steps, depth) => {
          throw new BudgetExhaustedError(
            'AST_TRAVERSAL_BUDGET_EXCEEDED',
            `AST traversal work (${steps} steps at depth ${depth}) exceeded limit of ${limits.maxAstTraversalStepsPerFile}.`,
            budget.getCurrentRuleId()
          );
        },
        onCycleDetected: (_node, depth) => {
          throw new BudgetExhaustedError(
            'AST_CYCLE_DETECTED',
            `Cyclic AST object reference detected at depth ${depth}.`,
            budget.getCurrentRuleId()
          );
        },
      }
    );
  } catch (err: unknown) {
    if (err instanceof BudgetExhaustedError) {
      return makeIncompleteResult(
        compiledPack,
        filePath,
        language,
        eligibleRulesCount,
        visitedNodesCount,
        traversalStats.traversalSteps,
        budget,
        err.reason,
        err.message,
        err.ruleId
      );
    }

    const message =
      err instanceof Error ? err.message : 'Unexpected failure during declarative AST evaluation.';
    return makeIncompleteResult(
      compiledPack,
      filePath,
      language,
      eligibleRulesCount,
      visitedNodesCount,
      traversalStats.traversalSteps,
      budget,
      'EVALUATION_ERROR',
      message,
      budget.getCurrentRuleId()
    );
  }

  const snap = budget.getSnapshot();
  return Object.freeze({
    packId: compiledPack.pack.packId,
    packVersion: compiledPack.pack.packVersion,
    filePath,
    language,
    complete: true,
    findings: Object.freeze(findings),
    suppressedFindings: Object.freeze(suppressedFindings),
    diagnostics: Object.freeze([]),
    stats: Object.freeze({
      eligibleRulesCount,
      visitedNodesCount,
      traversalStepsCount: traversalStats.traversalSteps,
      anchorDispatchesCount: snap.dispatchesCount,
      packOperationsUsed: snap.packOperationsUsed,
      predicateEvaluationsCount: snap.predicateEvaluationsCount,
      pathStepsCount: snap.pathStepsCount,
      parenUnwrapsCount: snap.parenUnwrapsCount,
      arrayItemsScannedCount: snap.arrayItemsScannedCount,
    }),
  });
}

export interface ExperimentalRuleMatcher {
  readonly compiledPack: CompiledRulePack;
  evaluate(
    ast: Module,
    source: string,
    filePath: string,
    lineMap?: LineMap,
    options?: EvaluateRulePackOptions
  ): ExperimentalEvaluationResult;
}

/**
 * Compile a validated rule pack once into a stateless, reusable experimental matcher.
 */
export function createExperimentalMatcher(
  pack: RulePack,
  defaultOptions?: EvaluateRulePackOptions
): ExperimentalRuleMatcher {
  const compiledPack = compileRulePack(pack);
  return Object.freeze({
    compiledPack,
    evaluate(
      ast: Module,
      source: string,
      filePath: string,
      lineMap?: LineMap,
      options?: EvaluateRulePackOptions
    ): ExperimentalEvaluationResult {
      return evaluateCompiledRulePack(
        compiledPack,
        ast,
        source,
        filePath,
        lineMap,
        options ?? defaultOptions
      );
    },
  });
}
