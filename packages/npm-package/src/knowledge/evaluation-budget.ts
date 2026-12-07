export type IncompleteAnalysisReason =
  | 'RULE_OPERATION_BUDGET_EXCEEDED'
  | 'PACK_OPERATION_BUDGET_EXCEEDED'
  | 'AST_TRAVERSAL_BUDGET_EXCEEDED'
  | 'ARRAY_LIMIT_EXCEEDED'
  | 'PAREN_UNWRAP_LIMIT_EXCEEDED'
  | 'AST_CYCLE_DETECTED'
  | 'AST_DEPTH_EXCEEDED'
  | 'INVALID_ANCHOR_SPAN'
  | 'EVALUATION_ERROR';

export interface RuntimeBudgetLimits {
  readonly maxRuleOperationsPerFile: number;
  readonly maxPackOperationsPerFile: number;
  readonly maxAstTraversalStepsPerFile: number;
  readonly maxArrayEntries: number;
  readonly maxParenUnwrapDepth: number;
  readonly maxAstTraversalDepth: number;
}

export const DEFAULT_RUNTIME_BUDGET_LIMITS: RuntimeBudgetLimits = Object.freeze({
  maxRuleOperationsPerFile: 100_000,
  maxPackOperationsPerFile: 2_000_000,
  maxAstTraversalStepsPerFile: 2_000_000,
  maxArrayEntries: 100_000,
  maxParenUnwrapDepth: 32,
  maxAstTraversalDepth: 10_000,
});

/**
 * Resolve runtime evaluation budgets while ensuring custom overrides cannot
 * weaken the authoritative v0.2 safety ceilings.
 */
export function resolveRuntimeBudgetLimits(
  overrides?: Partial<RuntimeBudgetLimits>
): RuntimeBudgetLimits {
  if (!overrides) {
    return DEFAULT_RUNTIME_BUDGET_LIMITS;
  }

  const resolved: Record<string, number> = { ...DEFAULT_RUNTIME_BUDGET_LIMITS };
  for (const key of Object.keys(DEFAULT_RUNTIME_BUDGET_LIMITS) as Array<
    keyof RuntimeBudgetLimits
  >) {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) {
      continue;
    }
    const candidate = overrides[key];
    if (candidate === undefined) {
      continue;
    }
    const ceiling = DEFAULT_RUNTIME_BUDGET_LIMITS[key];
    if (
      typeof candidate !== 'number' ||
      !Number.isSafeInteger(candidate) ||
      candidate < 1 ||
      candidate > ceiling
    ) {
      throw new RangeError(
        `Invalid runtime budget limit "${key}": expected integer in [1..${ceiling}].`
      );
    }
    resolved[key] = candidate;
  }

  return Object.freeze(resolved as unknown as RuntimeBudgetLimits);
}

export class BudgetExhaustedError extends Error {
  public readonly reason: IncompleteAnalysisReason;
  public readonly ruleId?: string;

  constructor(reason: IncompleteAnalysisReason, message: string, ruleId?: string) {
    super(message);
    this.name = 'BudgetExhaustedError';
    this.reason = reason;
    this.ruleId = ruleId;
  }
}

export interface BudgetSnapshot {
  readonly packOperationsUsed: number;
  readonly predicateEvaluationsCount: number;
  readonly pathStepsCount: number;
  readonly parenUnwrapsCount: number;
  readonly arrayItemsScannedCount: number;
  readonly contextStepsCount: number;
  readonly dispatchesCount: number;
}

/**
 * Deterministic per-file evaluation budget tracker.
 * Never shared across files or concurrent workers.
 */
export class EvaluationBudgetTracker {
  public readonly limits: RuntimeBudgetLimits;
  private packOps = 0;
  private currentRuleOps = 0;
  private readonly ruleOpsByRule = new Map<string, number>();
  private dispatches = 0;
  private predicateEvals = 0;
  private pathSteps = 0;
  private parenUnwraps = 0;
  private arrayItemsScanned = 0;
  private contextSteps = 0;
  private activeRuleId?: string;

  constructor(limits: RuntimeBudgetLimits = DEFAULT_RUNTIME_BUDGET_LIMITS) {
    this.limits = limits;
  }

  public beginRule(ruleId: string): void {
    this.activeRuleId = ruleId;
    this.currentRuleOps = this.ruleOpsByRule.get(ruleId) ?? 0;
  }

  public getCurrentRuleId(): string | undefined {
    return this.activeRuleId;
  }

  private chargeOps(count: number): void {
    this.currentRuleOps += count;
    if (this.activeRuleId !== undefined) {
      this.ruleOpsByRule.set(this.activeRuleId, this.currentRuleOps);
    }
    if (this.currentRuleOps > this.limits.maxRuleOperationsPerFile) {
      throw new BudgetExhaustedError(
        'RULE_OPERATION_BUDGET_EXCEEDED',
        `Rule "${this.activeRuleId ?? 'unknown'}" exceeded ${this.limits.maxRuleOperationsPerFile} operations on file.`,
        this.activeRuleId
      );
    }
    this.packOps += count;
    if (this.packOps > this.limits.maxPackOperationsPerFile) {
      throw new BudgetExhaustedError(
        'PACK_OPERATION_BUDGET_EXCEEDED',
        `Rule pack exceeded ${this.limits.maxPackOperationsPerFile} operations on file.`,
        this.activeRuleId
      );
    }
  }

  public chargeDispatch(): void {
    this.dispatches++;
    this.chargeOps(1);
  }

  public chargePredicate(): void {
    this.predicateEvals++;
    this.chargeOps(1);
  }

  public chargePathStep(): void {
    this.pathSteps++;
    this.chargeOps(1);
  }

  public chargeParenUnwrap(): void {
    this.parenUnwraps++;
    this.chargeOps(1);
  }

  public chargeArrayItem(): void {
    this.arrayItemsScanned++;
    this.chargeOps(1);
  }

  public chargeContextStep(): void {
    this.contextSteps++;
    this.chargeOps(1);
  }

  public checkArrayLength(length: number): void {
    if (length > this.limits.maxArrayEntries) {
      throw new BudgetExhaustedError(
        'ARRAY_LIMIT_EXCEEDED',
        `Array length (${length}) exceeds maximum of ${this.limits.maxArrayEntries} entries.`,
        this.activeRuleId
      );
    }
  }

  public failParenLimit(): never {
    throw new BudgetExhaustedError(
      'PAREN_UNWRAP_LIMIT_EXCEEDED',
      `Parenthesis unwrapping exceeded maximum of ${this.limits.maxParenUnwrapDepth} wrappers.`,
      this.activeRuleId
    );
  }

  public getSnapshot(): BudgetSnapshot {
    return {
      packOperationsUsed: this.packOps,
      predicateEvaluationsCount: this.predicateEvals,
      pathStepsCount: this.pathSteps,
      parenUnwrapsCount: this.parenUnwraps,
      arrayItemsScannedCount: this.arrayItemsScanned,
      contextStepsCount: this.contextSteps,
      dispatchesCount: this.dispatches,
    };
  }
}
