import { isAstNode } from '../ast/visitor';
import type { CommentIndex, ScopeIndex } from './context-analysis';
import { BudgetExhaustedError, EvaluationBudgetTracker } from './evaluation-budget';
import {
  createImmutableMap,
  DEFAULT_ANCESTOR_MAX_HOPS,
  FORBIDDEN_PATH_SEGMENTS,
} from './limits';
import type {
  CountComparison,
  DuplicateProjection,
  ProjectionNormalization,
  ProjectionPart,
  RuleDefinition,
  RulePack,
  RulePredicate,
} from './types';
import { validateRulePack } from './validator';

export const MISSING_VALUE: unique symbol = Symbol('ANTISLOP_MISSING_VALUE');

type ScalarTag = 'n' | 'b' | 'd' | 's';

interface TaggedScalar {
  readonly tag: ScalarTag;
  readonly value: string | number | boolean | null;
}

export interface EvalRuntimeContext {
  readonly ancestors: readonly Record<string, any>[];
  readonly captures: Map<string, unknown>;
  readonly commentIndex?: CommentIndex;
  readonly scopeIndex?: ScopeIndex;
}

export type CompiledPredicate = (
  value: unknown,
  budget: EvaluationBudgetTracker,
  context?: EvalRuntimeContext
) => boolean;

export interface CompiledRule {
  readonly definition: RuleDefinition;
  readonly match: CompiledPredicate;
}

export interface CompiledRulePack {
  readonly pack: RulePack;
  readonly rules: readonly CompiledRule[];
  readonly rulesByEntryKind: ReadonlyMap<string, readonly CompiledRule[]>;
  readonly usesComments: boolean;
  readonly usesScopes: boolean;
}

function toTaggedScalar(value: unknown): TaggedScalar | null {
  if (value === null) {
    return { tag: 'n', value: null };
  }
  switch (typeof value) {
    case 'boolean':
      return { tag: 'b', value };
    case 'number':
      if (!Number.isFinite(value)) return null;
      return { tag: 'd', value: value === 0 ? 0 : value };
    case 'string':
      return { tag: 's', value };
    default:
      return null;
  }
}

function normalizeScalarForProjection(
  value: unknown,
  normalize: ProjectionNormalization
): TaggedScalar | null {
  const scalar = toTaggedScalar(value);
  if (!scalar) return null;

  if (normalize === 'typed') {
    return scalar;
  }

  // property-string: accept only strings and finite numbers, normalizing via ECMAScript String(number)
  if (scalar.tag === 's') {
    return scalar;
  }
  if (scalar.tag === 'd') {
    return { tag: 's', value: String(scalar.value as number) };
  }
  return null;
}

function resolveOwnStep(
  curr: unknown,
  segment: string,
  budget: EvaluationBudgetTracker
): unknown {
  budget.chargePathStep();
  if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
    return MISSING_VALUE;
  }
  if (
    curr === MISSING_VALUE ||
    curr === null ||
    curr === undefined ||
    typeof curr !== 'object' ||
    Array.isArray(curr)
  ) {
    return MISSING_VALUE;
  }
  if (!Object.prototype.hasOwnProperty.call(curr, segment)) {
    return MISSING_VALUE;
  }
  return (curr as Record<string, unknown>)[segment];
}

function resolveOwnPath(
  root: unknown,
  pathSegments: readonly string[],
  budget: EvaluationBudgetTracker
): unknown {
  let curr: unknown = root;
  for (let i = 0; i < pathSegments.length; i++) {
    curr = resolveOwnStep(curr, pathSegments[i], budget);
    if (curr === MISSING_VALUE) {
      return MISSING_VALUE;
    }
  }
  return curr;
}

function unwrapParenthesesWithRemaining(
  initialValue: unknown,
  budget: EvaluationBudgetTracker,
  remainingUnwraps: number
): { value: unknown; remaining: number } {
  let curr: unknown = initialValue;
  let remaining = remainingUnwraps;

  while (isAstNode(curr) && curr.type === 'ParenthesisExpression') {
    if (remaining <= 0) {
      budget.failParenLimit();
    }
    budget.chargeParenUnwrap();
    remaining--;
    curr = Object.prototype.hasOwnProperty.call(curr, 'expression')
      ? curr.expression
      : MISSING_VALUE;
  }

  return { value: curr, remaining };
}

const LEAF_MARKER: unique symbol = Symbol('TUPLE_LEAF');

/**
 * Collision-free trie storing normalized scalar tuples without string delimiter concatenation.
 * Preserves both element type tags (`n`, `b`, `d`, `s`) and tuple lengths.
 */
class ScalarTupleTrie {
  private readonly root = new Map<unknown, unknown>();

  public insertAndCheckDuplicate(tuple: readonly TaggedScalar[]): boolean {
    let currMap: Map<unknown, unknown> = this.root;

    for (let i = 0; i < tuple.length; i++) {
      const elem = tuple[i];
      let tagMap = currMap.get(elem.tag) as Map<unknown, unknown> | undefined;
      if (!tagMap) {
        tagMap = new Map<unknown, unknown>();
        currMap.set(elem.tag, tagMap);
      }

      let valMap = tagMap.get(elem.value) as Map<unknown, unknown> | undefined;
      if (!valMap) {
        valMap = new Map<unknown, unknown>();
        tagMap.set(elem.value, valMap);
      }
      currMap = valMap;
    }

    if (currMap.has(LEAF_MARKER)) {
      return true;
    }
    currMap.set(LEAF_MARKER, true);
    return false;
  }
}

interface CompiledProjectionPart {
  readonly path: readonly string[];
  readonly unwrapParens: boolean;
  readonly normalize: ProjectionNormalization;
}

interface CompiledProjection {
  readonly where?: CompiledPredicate;
  readonly parts: readonly CompiledProjectionPart[];
}

function compileProjectionPart(part: ProjectionPart): CompiledProjectionPart {
  return {
    path: part.path,
    unwrapParens: part.unwrapParens === true,
    normalize: part.normalize,
  };
}

function compileProjection(projection: DuplicateProjection): CompiledProjection {
  return {
    ...(projection.where ? { where: compilePredicate(projection.where) } : {}),
    parts: projection.parts.map(compileProjectionPart),
  };
}

function evaluateProjection(
  item: unknown,
  proj: CompiledProjection,
  budget: EvaluationBudgetTracker,
  context?: EvalRuntimeContext
): readonly TaggedScalar[] | null {
  if (proj.where && !proj.where(item, budget, context)) {
    return null;
  }

  const tuple: TaggedScalar[] = [];
  for (let p = 0; p < proj.parts.length; p++) {
    const part = proj.parts[p];
    let curr: unknown = item;
    let remainingUnwraps = budget.limits.maxParenUnwrapDepth;

    for (let s = 0; s < part.path.length; s++) {
      if (part.unwrapParens) {
        const res = unwrapParenthesesWithRemaining(curr, budget, remainingUnwraps);
        curr = res.value;
        remainingUnwraps = res.remaining;
      }
      curr = resolveOwnStep(curr, part.path[s], budget);
      if (curr === MISSING_VALUE) {
        return null;
      }
    }

    if (part.unwrapParens) {
      const res = unwrapParenthesesWithRemaining(curr, budget, remainingUnwraps);
      curr = res.value;
    }

    if (curr === MISSING_VALUE) {
      return null;
    }

    const normalized = normalizeScalarForProjection(curr, part.normalize);
    if (!normalized) {
      return null;
    }
    tuple.push(normalized);
  }

  return tuple;
}

function compareCount(count: number, compare: CountComparison, target: number): boolean {
  switch (compare) {
    case 'eq':
      return count === target;
    case 'gte':
      return count >= target;
    case 'lte':
      return count <= target;
  }
}

function restoreCaptureSnapshot(
  target: Map<string, unknown>,
  snapshot: ReadonlyArray<readonly [string, unknown]>
): void {
  target.clear();
  for (let i = 0; i < snapshot.length; i++) {
    target.set(snapshot[i][0], snapshot[i][1]);
  }
}

function getComparableObjectKeys(obj: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const key of Object.keys(obj)) {
    if (key === 'span' || key === 'ctxt') continue;
    keys.push(key);
  }
  keys.sort();
  return keys;
}

function structurallyEqual(
  left: unknown,
  right: unknown,
  budget: EvaluationBudgetTracker
): boolean {
  const stack: Array<{ a: unknown; b: unknown; depth: number }> = [
    { a: left, b: right, depth: 0 },
  ];
  const maxDepth = budget.limits.maxAstTraversalDepth;

  while (stack.length > 0) {
    const { a, b, depth } = stack.pop()!;
    budget.chargeContextStep();

    if (depth > maxDepth) {
      throw new BudgetExhaustedError(
        'AST_DEPTH_EXCEEDED',
        `Structural capture comparison depth (${depth}) exceeded limit of ${maxDepth}.`,
        budget.getCurrentRuleId()
      );
    }

    if (a === b) {
      continue;
    }
    if (a === MISSING_VALUE || b === MISSING_VALUE) {
      return false;
    }
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
      if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
        continue;
      }
      return false;
    }

    const aIsArray = Array.isArray(a);
    const bIsArray = Array.isArray(b);
    if (aIsArray !== bIsArray) {
      return false;
    }

    if (aIsArray && bIsArray) {
      budget.checkArrayLength(a.length);
      if (a.length !== b.length) {
        return false;
      }
      for (let i = a.length - 1; i >= 0; i--) {
        const aHas = Object.prototype.hasOwnProperty.call(a, i);
        const bHas = Object.prototype.hasOwnProperty.call(b, i);
        if (aHas !== bHas) return false;
        stack.push({ a: aHas ? a[i] : MISSING_VALUE, b: bHas ? b[i] : MISSING_VALUE, depth: depth + 1 });
      }
      continue;
    }

    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = getComparableObjectKeys(aObj);
    const bKeys = getComparableObjectKeys(bObj);
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    for (let i = 0; i < aKeys.length; i++) {
      if (aKeys[i] !== bKeys[i]) {
        return false;
      }
    }
    for (let i = aKeys.length - 1; i >= 0; i--) {
      const key = aKeys[i];
      stack.push({ a: aObj[key], b: bObj[key], depth: depth + 1 });
    }
  }

  return true;
}

function collectPredicateCapabilities(
  predicate: RulePredicate,
  caps: { usesComments: boolean; usesScopes: boolean }
): void {
  switch (predicate.op) {
    case 'hasComment':
      caps.usesComments = true;
      return;
    case 'binding':
      caps.usesScopes = true;
      return;
    case 'all':
    case 'any':
      for (const child of predicate.of) collectPredicateCapabilities(child, caps);
      return;
    case 'not':
      collectPredicateCapabilities(predicate.of, caps);
      return;
    case 'at':
    case 'parent':
    case 'ancestor':
      collectPredicateCapabilities(predicate.match, caps);
      return;
    case 'capture':
      if (predicate.match) collectPredicateCapabilities(predicate.match, caps);
      return;
    case 'count':
      if (predicate.where) collectPredicateCapabilities(predicate.where, caps);
      return;
    case 'duplicates':
      if (predicate.where) collectPredicateCapabilities(predicate.where, caps);
      for (const proj of predicate.projections) {
        if (proj.where) collectPredicateCapabilities(proj.where, caps);
      }
      return;
    default:
      return;
  }
}

/**
 * Compile a validated `RulePredicate` into a reusable, stateless predicate function.
 */
export function compilePredicate(predicate: RulePredicate): CompiledPredicate {
  switch (predicate.op) {
    case 'kind': {
      const expectedKind = predicate.is;
      return (value, budget) => {
        budget.chargePredicate();
        return value !== MISSING_VALUE && isAstNode(value) && value.type === expectedKind;
      };
    }

    case 'eq':
    case 'neq': {
      const targetScalar = toTaggedScalar(predicate.value);
      const isEq = predicate.op === 'eq';
      return (value, budget) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE || !targetScalar) {
          return false;
        }
        const actualScalar = toTaggedScalar(value);
        if (!actualScalar) {
          return false;
        }
        const same =
          actualScalar.tag === targetScalar.tag &&
          actualScalar.value === targetScalar.value;
        return isEq ? same : !same;
      };
    }

    case 'all': {
      const children = predicate.of.map(compilePredicate);
      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE) return false;
        const snapshot =
          context && context.captures.size > 0
            ? Array.from(context.captures.entries())
            : undefined;
        for (let i = 0; i < children.length; i++) {
          if (!children[i](value, budget, context)) {
            if (context) {
              if (snapshot) {
                restoreCaptureSnapshot(context.captures, snapshot);
              } else {
                context.captures.clear();
              }
            }
            return false;
          }
        }
        return true;
      };
    }

    case 'any': {
      const children = predicate.of.map(compilePredicate);
      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE) return false;
        const snapshot = context ? Array.from(context.captures.entries()) : undefined;
        for (let i = 0; i < children.length; i++) {
          if (children[i](value, budget, context)) {
            return true;
          }
          if (context && snapshot) {
            restoreCaptureSnapshot(context.captures, snapshot);
          }
        }
        return false;
      };
    }

    case 'not': {
      const child = compilePredicate(predicate.of);
      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE) return false;
        const innerContext: EvalRuntimeContext | undefined = context
          ? {
              ...context,
              captures: new Map(context.captures),
            }
          : undefined;
        return !child(value, budget, innerContext);
      };
    }

    case 'at': {
      const pathSegments = predicate.path;
      const shouldUnwrap = predicate.unwrapParens === true;
      const matchChild = compilePredicate(predicate.match);
      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE) return false;
        let resolved = resolveOwnPath(value, pathSegments, budget);
        if (resolved === MISSING_VALUE) {
          return false;
        }
        if (shouldUnwrap) {
          const unwrapRes = unwrapParenthesesWithRemaining(
            resolved,
            budget,
            budget.limits.maxParenUnwrapDepth
          );
          resolved = unwrapRes.value;
          if (resolved === MISSING_VALUE) {
            return false;
          }
        }
        return matchChild(resolved, budget, context);
      };
    }

    case 'parent': {
      const matchParent = compilePredicate(predicate.match);
      return (value, budget, context) => {
        budget.chargePredicate();
        budget.chargeContextStep();
        if (value === MISSING_VALUE || !context || context.ancestors.length === 0) {
          return false;
        }
        const parentIdx = context.ancestors.length - 1;
        const parentNode = context.ancestors[parentIdx];
        const parentCtx: EvalRuntimeContext = {
          ...context,
          ancestors: context.ancestors.slice(0, parentIdx),
        };
        return matchParent(parentNode, budget, parentCtx);
      };
    }

    case 'ancestor': {
      const matchAncestor = compilePredicate(predicate.match);
      const maxHops = predicate.maxHops ?? DEFAULT_ANCESTOR_MAX_HOPS;
      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE || !context || context.ancestors.length === 0) {
          return false;
        }
        const snapshot = Array.from(context.captures.entries());
        const startIdx = context.ancestors.length - 1;
        const minIdx = Math.max(0, context.ancestors.length - maxHops);
        for (let idx = startIdx; idx >= minIdx; idx--) {
          budget.chargeContextStep();
          const ancestorNode = context.ancestors[idx];
          const ancestorCtx: EvalRuntimeContext = {
            ...context,
            ancestors: context.ancestors.slice(0, idx),
          };
          if (matchAncestor(ancestorNode, budget, ancestorCtx)) {
            return true;
          }
          restoreCaptureSnapshot(context.captures, snapshot);
        }
        return false;
      };
    }

    case 'hasComment': {
      const query = {
        position: predicate.position,
        kind: predicate.kind,
        containsAny: predicate.containsAny,
      };
      return (value, budget, context) => {
        budget.chargePredicate();
        budget.chargeContextStep();
        if (
          value === MISSING_VALUE ||
          value === null ||
          typeof value !== 'object' ||
          !context?.commentIndex
        ) {
          return false;
        }
        const span = (value as Record<string, unknown>).span;
        const found = context.commentIndex.hasComment(span, query);
        if (found === null) {
          throw new BudgetExhaustedError(
            'INVALID_ANCHOR_SPAN',
            `Node "${isAstNode(value) ? value.type : 'unknown'}" has a missing or invalid span during comment check.`,
            budget.getCurrentRuleId()
          );
        }
        return found;
      };
    }

    case 'binding': {
      const targetState = predicate.state;
      const targetKind = predicate.kind ?? 'any';
      const ignoreUnderscore = predicate.ignoreLeadingUnderscore !== false;
      return (value, budget, context) => {
        budget.chargePredicate();
        budget.chargeContextStep();
        if (
          value === MISSING_VALUE ||
          value === null ||
          typeof value !== 'object' ||
          !context?.scopeIndex
        ) {
          return false;
        }
        const info = context.scopeIndex.getBinding(value);
        if (!info) {
          return false;
        }
        if (targetKind !== 'any' && info.kind !== targetKind) {
          return false;
        }
        if (ignoreUnderscore && info.name.startsWith('_')) {
          return false;
        }
        return targetState === 'unused' ? !info.used : info.shadowsOuter;
      };
    }

    case 'capture': {
      const captureAs = predicate.as;
      const shouldUnwrap = predicate.unwrapParens === true;
      const matchPred = predicate.match ? compilePredicate(predicate.match) : undefined;
      return (value, budget, context) => {
        budget.chargePredicate();
        budget.chargeContextStep();
        if (value === MISSING_VALUE || !context) {
          return false;
        }
        let target = value;
        if (shouldUnwrap) {
          target = unwrapParenthesesWithRemaining(
            target,
            budget,
            budget.limits.maxParenUnwrapDepth
          ).value;
          if (target === MISSING_VALUE) {
            return false;
          }
        }
        if (matchPred && !matchPred(target, budget, context)) {
          return false;
        }
        context.captures.set(captureAs, target);
        return true;
      };
    }

    case 'matchesCapture': {
      const captureName = predicate.name;
      const shouldUnwrap = predicate.unwrapParens === true;
      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE || !context || !context.captures.has(captureName)) {
          return false;
        }
        let target = value;
        if (shouldUnwrap) {
          target = unwrapParenthesesWithRemaining(
            target,
            budget,
            budget.limits.maxParenUnwrapDepth
          ).value;
          if (target === MISSING_VALUE) {
            return false;
          }
        }
        const captured = context.captures.get(captureName);
        return structurallyEqual(target, captured, budget);
      };
    }

    case 'count': {
      const pathSegments = predicate.path;
      const whereFn = predicate.where ? compilePredicate(predicate.where) : undefined;
      const compare = predicate.compare;
      const target = predicate.value;

      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE) return false;
        const arr = resolveOwnPath(value, pathSegments, budget);
        if (arr === MISSING_VALUE || !Array.isArray(arr)) {
          return false;
        }
        budget.checkArrayLength(arr.length);

        let count = 0;
        for (let i = 0; i < arr.length; i++) {
          budget.chargeArrayItem();
          const item = Object.prototype.hasOwnProperty.call(arr, i) ? arr[i] : MISSING_VALUE;
          if (!whereFn || whereFn(item, budget, context)) {
            count++;
          }
        }
        return compareCount(count, compare, target);
      };
    }

    case 'duplicates': {
      const pathSegments = predicate.path;
      const outerWhere = predicate.where ? compilePredicate(predicate.where) : undefined;
      const compiledProjections = predicate.projections.map(compileProjection);

      return (value, budget, context) => {
        budget.chargePredicate();
        if (value === MISSING_VALUE) return false;
        const arr = resolveOwnPath(value, pathSegments, budget);
        if (arr === MISSING_VALUE || !Array.isArray(arr)) {
          return false;
        }
        budget.checkArrayLength(arr.length);

        const trie = new ScalarTupleTrie();
        for (let i = 0; i < arr.length; i++) {
          budget.chargeArrayItem();
          const item = Object.prototype.hasOwnProperty.call(arr, i) ? arr[i] : MISSING_VALUE;
          if (outerWhere && !outerWhere(item, budget, context)) {
            continue;
          }

          for (let p = 0; p < compiledProjections.length; p++) {
            const tuple = evaluateProjection(item, compiledProjections[p], budget, context);
            if (tuple !== null) {
              if (trie.insertAndCheckDuplicate(tuple)) {
                return true;
              }
              break;
            }
          }
        }
        return false;
      };
    }
  }
}

/**
 * Compile a validated v0.2 `RulePack` into reusable compiled predicates indexed by `entryKind`.
 * Validates the pack before compiling so unvalidated objects cannot bypass structural/semantic checks.
 */
export function compileRulePack(pack: RulePack): CompiledRulePack {
  const validation = validateRulePack(pack);
  if (!validation.ok) {
    const first = validation.diagnostics[0];
    throw new Error(
      `Cannot compile invalid rule pack: ${first ? `${first.code}: ${first.message}` : 'validation failed'}`
    );
  }

  const validatedPack = validation.pack;
  const compiledRules: CompiledRule[] = [];
  const byKind = new Map<string, CompiledRule[]>();
  const caps = { usesComments: false, usesScopes: false };

  for (const rule of validatedPack.rules) {
    collectPredicateCapabilities(rule.match, caps);
    const compiledRule: CompiledRule = Object.freeze({
      definition: rule,
      match: compilePredicate(rule.match),
    });
    compiledRules.push(compiledRule);

    const existing = byKind.get(rule.entryKind);
    if (existing) {
      existing.push(compiledRule);
    } else {
      byKind.set(rule.entryKind, [compiledRule]);
    }
  }

  const frozenByKindEntries = Array.from(byKind.entries()).map(
    ([kind, list]): readonly [string, readonly CompiledRule[]] => [kind, Object.freeze(list)]
  );

  return Object.freeze({
    pack: validatedPack,
    rules: Object.freeze(compiledRules),
    rulesByEntryKind: createImmutableMap(frozenByKindEntries),
    usesComments: caps.usesComments,
    usesScopes: caps.usesScopes,
  });
}

/**
 * Evaluate a compiled rule against a single AST node (useful for isolated/synthetic anchor testing).
 */
export function evaluateCompiledRuleOnNode(
  rule: CompiledRule,
  node: unknown,
  budget: EvaluationBudgetTracker = new EvaluationBudgetTracker(),
  context?: EvalRuntimeContext
): boolean {
  if (!isAstNode(node) || node.type !== rule.definition.entryKind) {
    return false;
  }
  budget.beginRule(rule.definition.id);
  budget.chargeDispatch();
  return rule.match(
    node,
    budget,
    context ?? { ancestors: [], captures: new Map() }
  );
}

/**
 * Re-export BudgetExhaustedError for convenience when testing predicate evaluation directly.
 */
export { BudgetExhaustedError };
