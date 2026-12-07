import type { Module } from '@swc/core';
import {
  isAstNode,
  trySwcSpanToCharRange,
  visitAstWithContext,
  type LineMap,
} from '../ast/visitor';
import { BudgetExhaustedError, type EvaluationBudgetTracker } from './evaluation-budget';
import type { BindingKindFilter, CommentKindFilter, CommentPosition } from './types';

export interface ExtractedComment {
  readonly kind: 'line' | 'block';
  readonly start: number;
  readonly end: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

export interface CharSpan {
  readonly start: number;
  readonly end: number;
}

export interface CommentQueryOptions {
  readonly position: CommentPosition;
  readonly kind?: CommentKindFilter;
  readonly containsAny?: readonly string[];
}

export interface CommentIndex {
  readonly comments: readonly ExtractedComment[];
  hasComment(nodeSpan: unknown, options: CommentQueryOptions): boolean | null;
}

export type BindingKind = Exclude<BindingKindFilter, 'any'>;

export interface BindingInfo {
  readonly name: string;
  readonly kind: BindingKind;
  readonly isTypeOnly: boolean;
  used: boolean;
  shadowsOuter: boolean;
  isExported: boolean;
}

export interface ScopeIndex {
  getBinding(node: object): BindingInfo | undefined;
}

interface InternalScope {
  readonly kind: 'module' | 'function' | 'block' | 'catch';
  readonly parent: InternalScope | null;
  readonly fnScope: InternalScope;
  readonly bindings: Map<string, BindingInfo>;
  hasDynamicLookup: boolean;
}

function createScope(
  kind: InternalScope['kind'],
  parent: InternalScope | null,
  allScopes: InternalScope[]
): InternalScope {
  const scope: InternalScope = {
    kind,
    parent,
    fnScope: null as unknown as InternalScope,
    bindings: new Map(),
    hasDynamicLookup: false,
  };
  (scope as { fnScope: InternalScope }).fnScope =
    kind === 'module' || kind === 'function' ? scope : parent ? parent.fnScope : scope;
  allScopes.push(scope);
  return scope;
}

function collectAstExclusionCharRanges(
  ast: Module,
  lineMap: LineMap,
  budget: EvaluationBudgetTracker
): CharSpan[] {
  const ranges: CharSpan[] = [];

  visitAstWithContext(
    ast,
    (node) => {
      if (node.type === 'RegExpLiteral' || node.type === 'JSXText') {
        const range = trySwcSpanToCharRange(lineMap, node.span);
        if (range) {
          ranges.push(range);
        }
      }
    },
    {
      maxDepth: budget.limits.maxAstTraversalDepth,
      maxSteps: budget.limits.maxAstTraversalStepsPerFile,
      onMaxDepthExceeded: (_node, depth) => {
        throw new BudgetExhaustedError(
          'AST_DEPTH_EXCEEDED',
          `AST depth (${depth}) exceeded limit during comment context scan.`,
          budget.getCurrentRuleId()
        );
      },
      onMaxStepsExceeded: (steps, depth) => {
        throw new BudgetExhaustedError(
          'AST_TRAVERSAL_BUDGET_EXCEEDED',
          `AST traversal steps (${steps} at depth ${depth}) exceeded limit during comment context scan.`,
          budget.getCurrentRuleId()
        );
      },
      onCycleDetected: (_node, depth) => {
        throw new BudgetExhaustedError(
          'AST_CYCLE_DETECTED',
          `Cyclic AST object reference detected at depth ${depth} during comment context scan.`,
          budget.getCurrentRuleId()
        );
      },
    }
  );

  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  return ranges;
}

/**
 * Extract all JS/TS comments from source using accurate UTF-16 character offsets,
 * excluding strings, template literal quasis, regex literals, and JSX text.
 */
export function buildCommentIndex(
  ast: Module,
  lineMap: LineMap,
  budget: EvaluationBudgetTracker
): CommentIndex {
  const src = lineMap.source;
  const exclusions = collectAstExclusionCharRanges(ast, lineMap, budget);
  const comments: ExtractedComment[] = [];

  let exIdx = 0;
  let line = 1;
  let i = 0;
  const len = src.length;

  type LexerState =
    | { kind: 'code' }
    | { kind: 'template'; braceDepth: number };
  const stack: LexerState[] = [{ kind: 'code' }];

  const advanceLineCount = (from: number, to: number): void => {
    for (let k = from; k < to; k++) {
      if (src.charCodeAt(k) === 10 /* '\n' */) {
        line++;
      }
    }
  };

  while (i < len) {
    while (exIdx < exclusions.length && exclusions[exIdx].end <= i) {
      exIdx++;
    }
    if (exIdx < exclusions.length && i >= exclusions[exIdx].start && i < exclusions[exIdx].end) {
      const next = exclusions[exIdx].end;
      advanceLineCount(i, next);
      i = next;
      continue;
    }

    const top = stack[stack.length - 1];

    if (top.kind === 'template' && top.braceDepth === 0) {
      const ch = src.charCodeAt(i);
      if (ch === 92 /* '\\' */) {
        const next = Math.min(len, i + 2);
        advanceLineCount(i, next);
        i = next;
        continue;
      }
      if (ch === 96 /* '`' */) {
        stack.pop();
        i++;
        continue;
      }
      if (ch === 36 /* '$' */ && src.charCodeAt(i + 1) === 123 /* '{' */) {
        top.braceDepth = 1;
        i += 2;
        continue;
      }
      if (ch === 10 /* '\n' */) {
        line++;
      }
      i++;
      continue;
    }

    const ch = src.charCodeAt(i);

    // Inside code or `${ ... }` inside template literal
    if (ch === 39 /* '\'' */ || ch === 34 /* '"' */) {
      const quote = ch;
      i++;
      while (i < len) {
        const qch = src.charCodeAt(i);
        if (qch === 92 /* '\\' */) {
          const next = Math.min(len, i + 2);
          advanceLineCount(i, next);
          i = next;
          continue;
        }
        if (qch === 10 /* '\n' */) {
          line++;
        }
        i++;
        if (qch === quote) break;
      }
      continue;
    }

    if (ch === 96 /* '`' */) {
      stack.push({ kind: 'template', braceDepth: 0 });
      i++;
      continue;
    }

    if (top.kind === 'template') {
      if (ch === 123 /* '{' */) {
        top.braceDepth++;
      } else if (ch === 125 /* '}' */) {
        top.braceDepth--;
        if (top.braceDepth === 0) {
          i++;
          continue;
        }
      }
    }

    // Line comment //
    if (ch === 47 /* '/' */ && src.charCodeAt(i + 1) === 47 /* '/' */) {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c === 10 /* '\n' */ || c === 13 /* '\r' */) {
          break;
        }
        i++;
      }
      const rawText = src.slice(start + 2, i).trim();
      comments.push({
        kind: 'line',
        start,
        end: i,
        startLine,
        endLine: startLine,
        text: rawText,
      });
      continue;
    }

    // Block comment /* ... */
    if (ch === 47 /* '/' */ && src.charCodeAt(i + 1) === 42 /* '*' */) {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c === 10 /* '\n' */) {
          line++;
        } else if (c === 42 /* '*' */ && src.charCodeAt(i + 1) === 47 /* '/' */) {
          i += 2;
          break;
        }
        i++;
      }
      const closed = i >= start + 4 && src.charCodeAt(i - 2) === 42 && src.charCodeAt(i - 1) === 47;
      const bodyEnd = closed ? i - 2 : i;
      const rawText = src.slice(start + 2, bodyEnd).trim();
      comments.push({
        kind: 'block',
        start,
        end: i,
        startLine,
        endLine: line,
        text: rawText,
      });
      continue;
    }

    if (ch === 10 /* '\n' */) {
      line++;
    }
    i++;
  }

  const matchesFilter = (comment: ExtractedComment, options: CommentQueryOptions): boolean => {
    if (options.kind && options.kind !== 'any' && comment.kind !== options.kind) {
      return false;
    }
    if (options.containsAny && options.containsAny.length > 0) {
      const lower = comment.text.toLowerCase();
      return options.containsAny.some((term) => lower.includes(term.toLowerCase()));
    }
    return comment.text.length > 0;
  };

  const hasWhitespaceOnlyBetween = (a: number, b: number): boolean => {
    for (let k = a; k < b; k++) {
      const c = src.charCodeAt(k);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
        return false;
      }
    }
    return true;
  };

  const hasNewlineBetween = (a: number, b: number): boolean => {
    for (let k = a; k < b; k++) {
      const c = src.charCodeAt(k);
      if (c === 10 || c === 13) {
        return true;
      }
    }
    return false;
  };

  return {
    comments,
    hasComment(nodeSpan: unknown, options: CommentQueryOptions): boolean | null {
      const range = trySwcSpanToCharRange(lineMap, nodeSpan);
      if (!range) {
        return null;
      }

      if (comments.length === 0) {
        return false;
      }

      const pos = options.position;

      if (pos === 'inside' || pos === 'any') {
        for (let c = 0; c < comments.length; c++) {
          const comment = comments[c];
          if (comment.start > range.end) break;
          if (comment.start >= range.start && comment.end <= range.end) {
            if (matchesFilter(comment, options)) {
              return true;
            }
          }
        }
      }

      if (pos === 'trailing' || pos === 'any') {
        for (let c = 0; c < comments.length; c++) {
          const comment = comments[c];
          if (comment.start < range.end) continue;
          if (hasNewlineBetween(range.end, comment.start)) break;
          if (matchesFilter(comment, options)) {
            return true;
          }
        }
      }

      if (pos === 'leading' || pos === 'any') {
        // Walk backwards across the contiguous leading comment cluster attached to range.start
        let clusterRight = range.start;
        for (let c = comments.length - 1; c >= 0; c--) {
          const comment = comments[c];
          if (comment.end > clusterRight) continue;
          if (!hasWhitespaceOnlyBetween(comment.end, clusterRight)) {
            break;
          }
          if (matchesFilter(comment, options)) {
            return true;
          }
          clusterRight = comment.start;
        }
      }

      return false;
    },
  };
}

function getLeftmostIdentifier(node: unknown): Record<string, any> | null {
  let curr: unknown = node;
  let guard = 0;
  while (isAstNode(curr) && guard++ < 64) {
    if (curr.type === 'Identifier') {
      return curr;
    }
    if (curr.type === 'TsQualifiedName') {
      curr = curr.left;
      continue;
    }
    if (curr.type === 'JSXMemberExpression' || curr.type === 'MemberExpression') {
      curr = curr.object;
      continue;
    }
    break;
  }
  return null;
}

/**
 * Build a conservative lexical scope and binding index over an SWC AST Module
 * in a bounded iterative walk.
 */
export function buildScopeIndex(
  ast: Module,
  budget: EvaluationBudgetTracker
): ScopeIndex {
  const bindingByNode = new WeakMap<object, BindingInfo>();
  const allScopes: InternalScope[] = [];
  const references: Array<{ name: string; scope: InternalScope }> = [];
  const moduleScope = createScope('module', null, allScopes);
  let fileHasJsx = false;

  const maxSteps = budget.limits.maxAstTraversalStepsPerFile;
  const maxDepth = budget.limits.maxAstTraversalDepth;
  let steps = 0;

  const stepGuard = (depth: number): void => {
    steps++;
    if (steps > maxSteps) {
      throw new BudgetExhaustedError(
        'AST_TRAVERSAL_BUDGET_EXCEEDED',
        `AST scope analysis steps (${steps} at depth ${depth}) exceeded limit of ${maxSteps}.`,
        budget.getCurrentRuleId()
      );
    }
    if (depth > maxDepth) {
      throw new BudgetExhaustedError(
        'AST_DEPTH_EXCEEDED',
        `AST scope analysis depth (${depth}) exceeded limit of ${maxDepth}.`,
        budget.getCurrentRuleId()
      );
    }
  };

  const declareBinding = (
    name: string,
    kind: BindingKind,
    targetScope: InternalScope,
    node: object,
    opts?: {
      isTypeOnly?: boolean;
      isExported?: boolean;
      markUsed?: boolean;
    }
  ): BindingInfo => {
    const existing = targetScope.bindings.get(name);
    if (existing) {
      if (opts?.isExported) existing.isExported = true;
      if (opts?.markUsed) existing.used = true;
      bindingByNode.set(node, existing);
      return existing;
    }

    const info: BindingInfo = {
      name,
      kind,
      isTypeOnly: Boolean(opts?.isTypeOnly),
      used: Boolean(opts?.markUsed || opts?.isExported),
      shadowsOuter: false,
      isExported: Boolean(opts?.isExported),
    };
    targetScope.bindings.set(name, info);
    bindingByNode.set(node, info);
    return info;
  };

  type VisitWorkItem =
    | {
        kind: 'node';
        val: unknown;
        scope: InternalScope;
        depth: number;
        inTypeContext: boolean;
      }
    | {
        kind: 'pattern';
        pat: unknown;
        scope: InternalScope;
        bindingKind: BindingKind;
        targetScope: InternalScope;
        depth: number;
        isExported: boolean;
        markUsed: boolean;
      };

  const workStack: VisitWorkItem[] = [
    { kind: 'node', val: ast, scope: moduleScope, depth: 0, inTypeContext: false },
  ];
  const visitedObjects = new WeakSet<object>();

  const pushNode = (
    val: unknown,
    scope: InternalScope,
    depth: number,
    inTypeContext: boolean
  ): void => {
    if (val && typeof val === 'object') {
      workStack.push({ kind: 'node', val, scope, depth, inTypeContext });
    }
  };

  const pushPattern = (
    pat: unknown,
    scope: InternalScope,
    bindingKind: BindingKind,
    targetScope: InternalScope,
    depth: number,
    isExported: boolean,
    markUsed: boolean
  ): void => {
    if (pat && typeof pat === 'object') {
      workStack.push({
        kind: 'pattern',
        pat,
        scope,
        bindingKind,
        targetScope,
        depth,
        isExported,
        markUsed,
      });
    }
  };

  const TYPE_ONLY_CONTEXT_KINDS = new Set([
    'TsTypeAnnotation',
    'TsTypeReference',
    'TsInterfaceDeclaration',
    'TsTypeAliasDeclaration',
    'TsTypeLiteral',
    'TsFunctionType',
    'TsConstructorType',
    'TsMethodSignature',
    'TsPropertySignature',
    'TsCallSignatureDeclaration',
    'TsConstructSignatureDeclaration',
    'TsIndexSignature',
    'TsGetterSignature',
    'TsSetterSignature',
    'TsMappedType',
    'TsConditionalType',
    'TsUnionType',
    'TsIntersectionType',
    'TsArrayType',
    'TsTupleType',
    'TsOptionalType',
    'TsRestType',
    'TsParenthesizedType',
    'TsTypeOperator',
    'TsIndexedAccessType',
    'TsTypePredicate',
    'TsTypeParameterDeclaration',
    'TsTypeParameterInstantiation',
    'TsExpressionWithTypeArguments',
    'TsImportType',
  ]);

  const markAncestorsDynamic = (scope: InternalScope): void => {
    let curr: InternalScope | null = scope;
    while (curr) {
      curr.hasDynamicLookup = true;
      curr = curr.parent;
    }
  };

  while (workStack.length > 0) {
    const item = workStack.pop()!;
    stepGuard(item.depth);

    if (item.kind === 'pattern') {
      const pat = item.pat;
      if (!isAstNode(pat)) continue;

      switch (pat.type) {
        case 'Identifier': {
          if (typeof pat.value === 'string' && pat.value.length > 0) {
            declareBinding(pat.value, item.bindingKind, item.targetScope, pat, {
              isExported: item.isExported,
              markUsed: item.markUsed,
            });
          }
          if (pat.typeAnnotation) {
            pushNode(pat.typeAnnotation, item.scope, item.depth + 1, true);
          }
          break;
        }
        case 'Parameter': {
          pushPattern(
            pat.pat,
            item.scope,
            item.bindingKind,
            item.targetScope,
            item.depth + 1,
            item.isExported,
            item.markUsed
          );
          break;
        }
        case 'TsParameterProperty': {
          // Class constructor parameter properties create class fields automatically
          pushPattern(
            pat.param,
            item.scope,
            item.bindingKind,
            item.targetScope,
            item.depth + 1,
            item.isExported,
            true
          );
          break;
        }
        case 'AssignmentPattern': {
          pushPattern(
            pat.left,
            item.scope,
            item.bindingKind,
            item.targetScope,
            item.depth + 1,
            item.isExported,
            item.markUsed
          );
          pushNode(pat.right, item.scope, item.depth + 1, false);
          if (pat.typeAnnotation) {
            pushNode(pat.typeAnnotation, item.scope, item.depth + 1, true);
          }
          break;
        }
        case 'RestElement': {
          pushPattern(
            pat.argument,
            item.scope,
            item.bindingKind,
            item.targetScope,
            item.depth + 1,
            item.isExported,
            item.markUsed
          );
          if (pat.typeAnnotation) {
            pushNode(pat.typeAnnotation, item.scope, item.depth + 1, true);
          }
          break;
        }
        case 'ArrayPattern': {
          if (Array.isArray(pat.elements)) {
            for (const el of pat.elements) {
              pushPattern(
                el,
                item.scope,
                item.bindingKind,
                item.targetScope,
                item.depth + 1,
                item.isExported,
                item.markUsed
              );
            }
          }
          if (pat.typeAnnotation) {
            pushNode(pat.typeAnnotation, item.scope, item.depth + 1, true);
          }
          break;
        }
        case 'ObjectPattern': {
          const props = Array.isArray(pat.properties) ? pat.properties : [];
          const hasRest = props.some(
            (p: any) => isAstNode(p) && p.type === 'RestElement'
          );
          for (const prop of props) {
            if (!isAstNode(prop)) continue;
            if (prop.type === 'RestElement') {
              pushPattern(
                prop,
                item.scope,
                item.bindingKind,
                item.targetScope,
                item.depth + 1,
                item.isExported,
                item.markUsed
              );
            } else if (prop.type === 'AssignmentPatternProperty') {
              pushPattern(
                prop.key,
                item.scope,
                item.bindingKind,
                item.targetScope,
                item.depth + 1,
                item.isExported,
                item.markUsed || hasRest
              );
              if (prop.value) {
                pushNode(prop.value, item.scope, item.depth + 1, false);
              }
            } else if (prop.type === 'KeyValuePatternProperty') {
              if (isAstNode(prop.key) && prop.key.type === 'Computed') {
                pushNode(prop.key.expression, item.scope, item.depth + 1, false);
              }
              pushPattern(
                prop.value,
                item.scope,
                item.bindingKind,
                item.targetScope,
                item.depth + 1,
                item.isExported,
                item.markUsed || (hasRest && isAstNode(prop.value) && prop.value.type === 'Identifier')
              );
            }
          }
          if (pat.typeAnnotation) {
            pushNode(pat.typeAnnotation, item.scope, item.depth + 1, true);
          }
          break;
        }
      }
      continue;
    }

    const val = item.val;
    if (val === null || val === undefined || typeof val !== 'object') {
      continue;
    }

    if (Array.isArray(val)) {
      for (let i = val.length - 1; i >= 0; i--) {
        pushNode(val[i], item.scope, item.depth, item.inTypeContext);
      }
      continue;
    }

    const node = val as Record<string, any>;
    if (!isAstNode(node)) {
      // Untyped wrapper (e.g. ExprOrSpread)
      for (const [k, child] of Object.entries(node)) {
        if (k === 'span' || k === 'ctxt' || k === 'type') continue;
        if (child && typeof child === 'object') {
          pushNode(child, item.scope, item.depth + 1, item.inTypeContext);
        }
      }
      continue;
    }

    if (visitedObjects.has(node)) {
      throw new BudgetExhaustedError(
        'AST_CYCLE_DETECTED',
        `Cyclic AST object reference detected during scope analysis at depth ${item.depth}.`,
        budget.getCurrentRuleId()
      );
    }
    visitedObjects.add(node);

    const { scope, depth } = item;

    if (node.type === 'WithStatement') {
      markAncestorsDynamic(scope);
      pushNode(node.object, scope, depth + 1, false);
      pushNode(node.body, scope, depth + 1, false);
      continue;
    }

    if (node.type === 'ImportDeclaration') {
      const declTypeOnly = Boolean(node.typeOnly);
      if (Array.isArray(node.specifiers)) {
        for (const spec of node.specifiers) {
          if (!isAstNode(spec) || !isAstNode(spec.local) || spec.local.type !== 'Identifier') {
            continue;
          }
          const specTypeOnly = declTypeOnly || Boolean(spec.isTypeOnly);
          const info = declareBinding(spec.local.value, 'import', moduleScope, spec.local, {
            isTypeOnly: specTypeOnly,
          });
          bindingByNode.set(spec, info);
        }
      }
      continue;
    }

    if (node.type === 'ExportDeclaration') {
      const decl = node.declaration;
      if (isAstNode(decl)) {
        if (decl.type === 'VariableDeclaration') {
          const targetScope = decl.kind === 'var' ? scope.fnScope : scope;
          if (Array.isArray(decl.declarations)) {
            for (const d of decl.declarations) {
              if (!isAstNode(d)) continue;
              pushPattern(d.id, scope, 'variable', targetScope, depth + 1, true, true);
              if (d.init) pushNode(d.init, scope, depth + 1, false);
            }
          }
          continue;
        }
        if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
          if (isAstNode(decl.identifier) && decl.identifier.type === 'Identifier') {
            declareBinding(decl.identifier.value, 'function', scope, decl.identifier, {
              isExported: true,
              markUsed: true,
            });
          }
        }
      }
      pushNode(decl, scope, depth + 1, false);
      continue;
    }

    if (node.type === 'ExportDefaultDeclaration') {
      const decl = node.decl;
      if (
        isAstNode(decl) &&
        (decl.type === 'FunctionExpression' ||
          decl.type === 'FunctionDeclaration' ||
          decl.type === 'ClassExpression' ||
          decl.type === 'ClassDeclaration') &&
        isAstNode(decl.identifier) &&
        decl.identifier.type === 'Identifier'
      ) {
        declareBinding(decl.identifier.value, 'function', scope, decl.identifier, {
          isExported: true,
          markUsed: true,
        });
      }
      pushNode(decl, scope, depth + 1, false);
      continue;
    }

    if (node.type === 'TsImportEqualsDeclaration') {
      if (isAstNode(node.id) && node.id.type === 'Identifier') {
        declareBinding(node.id.value, 'import', scope, node.id, {
          isExported: Boolean(node.isExport),
        });
      }
      if (isAstNode(node.moduleRef) && node.moduleRef.type !== 'TsExternalModuleReference') {
        const rootId = getLeftmostIdentifier(node.moduleRef);
        if (rootId && typeof rootId.value === 'string') {
          references.push({ name: rootId.value, scope });
        }
      }
      continue;
    }

    if (node.type === 'ExportNamedDeclaration') {
      if (!node.source && Array.isArray(node.specifiers)) {
        for (const spec of node.specifiers) {
          if (isAstNode(spec) && isAstNode(spec.orig) && spec.orig.type === 'Identifier') {
            references.push({ name: spec.orig.value, scope: moduleScope });
          }
        }
      }
      continue;
    }

    if (node.type === 'VariableDeclaration') {
      const targetScope = node.kind === 'var' ? scope.fnScope : scope;
      const ambient = Boolean(node.declare);
      if (Array.isArray(node.declarations)) {
        for (const d of node.declarations) {
          if (!isAstNode(d)) continue;
          pushPattern(d.id, scope, 'variable', targetScope, depth + 1, false, ambient);
          if (d.init) {
            pushNode(d.init, scope, depth + 1, false);
          }
        }
      }
      continue;
    }

    if (node.type === 'FunctionDeclaration') {
      const ambient = Boolean(node.declare);
      if (isAstNode(node.identifier) && node.identifier.type === 'Identifier') {
        declareBinding(node.identifier.value, 'function', scope, node.identifier, {
          markUsed: ambient,
        });
      }
      const fnScope = createScope('function', scope, allScopes);
      if (Array.isArray(node.params)) {
        for (const p of node.params) {
          pushPattern(p, fnScope, 'parameter', fnScope, depth + 1, false, ambient);
        }
      }
      if (node.typeParameters) pushNode(node.typeParameters, fnScope, depth + 1, true);
      if (node.returnType) pushNode(node.returnType, fnScope, depth + 1, true);
      if (node.body) {
        if (isAstNode(node.body) && node.body.type === 'BlockStatement') {
          pushNode(node.body.stmts, fnScope, depth + 1, false);
        } else {
          pushNode(node.body, fnScope, depth + 1, false);
        }
      }
      continue;
    }

    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const fnScope = createScope('function', scope, allScopes);
      if (node.identifier && isAstNode(node.identifier) && node.identifier.type === 'Identifier') {
        // Named function expression binds its own name inside fnScope conservatively
        declareBinding(node.identifier.value, 'function', fnScope, node.identifier, {
          markUsed: true,
        });
      }
      if (Array.isArray(node.params)) {
        for (const p of node.params) {
          pushPattern(p, fnScope, 'parameter', fnScope, depth + 1, false, false);
        }
      }
      if (node.typeParameters) pushNode(node.typeParameters, fnScope, depth + 1, true);
      if (node.returnType) pushNode(node.returnType, fnScope, depth + 1, true);
      if (node.body) {
        if (isAstNode(node.body) && node.body.type === 'BlockStatement') {
          pushNode(node.body.stmts, fnScope, depth + 1, false);
        } else {
          pushNode(node.body, fnScope, depth + 1, false);
        }
      }
      continue;
    }

    if (node.type === 'ClassDeclaration') {
      const ambient = Boolean(node.declare);
      if (isAstNode(node.identifier) && node.identifier.type === 'Identifier') {
        declareBinding(node.identifier.value, 'function', scope, node.identifier, {
          markUsed: ambient,
        });
      }
      if (node.superClass) pushNode(node.superClass, scope, depth + 1, false);
      if (node.implements) pushNode(node.implements, scope, depth + 1, true);
      if (node.typeParams) pushNode(node.typeParams, scope, depth + 1, true);
      if (node.superTypeParams) pushNode(node.superTypeParams, scope, depth + 1, true);
      if (node.body) pushNode(node.body, scope, depth + 1, false);
      continue;
    }

    if (node.type === 'ClassMethod' || node.type === 'PrivateMethod' || node.type === 'Constructor') {
      const fnScope = createScope('function', scope, allScopes);
      if (node.type === 'ClassMethod' && isAstNode(node.key) && node.key.type === 'Computed') {
        pushNode(node.key.expression, scope, depth + 1, false);
      }
      const fnBodyNode = node.type === 'Constructor' ? node : node.function;
      const params = node.type === 'Constructor' ? node.params : node.function?.params;
      if (Array.isArray(params)) {
        for (const p of params) {
          pushPattern(p, fnScope, 'parameter', fnScope, depth + 1, false, false);
        }
      }
      if (fnBodyNode?.typeParameters) pushNode(fnBodyNode.typeParameters, fnScope, depth + 1, true);
      if (fnBodyNode?.returnType) pushNode(fnBodyNode.returnType, fnScope, depth + 1, true);
      if (fnBodyNode?.body) {
        if (isAstNode(fnBodyNode.body) && fnBodyNode.body.type === 'BlockStatement') {
          pushNode(fnBodyNode.body.stmts, fnScope, depth + 1, false);
        } else {
          pushNode(fnBodyNode.body, fnScope, depth + 1, false);
        }
      }
      continue;
    }

    if (node.type === 'BlockStatement') {
      const blockScope = createScope('block', scope, allScopes);
      pushNode(node.stmts, blockScope, depth + 1, false);
      continue;
    }

    if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const loopScope = createScope('block', scope, allScopes);
      if (node.type === 'ForStatement') {
        if (node.init) pushNode(node.init, loopScope, depth + 1, false);
        if (node.test) pushNode(node.test, loopScope, depth + 1, false);
        if (node.update) pushNode(node.update, loopScope, depth + 1, false);
      } else {
        if (isAstNode(node.left) && node.left.type === 'VariableDeclaration') {
          pushNode(node.left, loopScope, depth + 1, false);
        } else {
          pushNode(node.left, loopScope, depth + 1, false);
        }
        pushNode(node.right, loopScope, depth + 1, false);
      }
      if (isAstNode(node.body) && node.body.type === 'BlockStatement') {
        pushNode(node.body.stmts, loopScope, depth + 1, false);
      } else {
        pushNode(node.body, loopScope, depth + 1, false);
      }
      continue;
    }

    if (node.type === 'CatchClause') {
      const catchScope = createScope('catch', scope, allScopes);
      if (node.param) {
        pushPattern(node.param, catchScope, 'catch', catchScope, depth + 1, false, false);
      }
      if (isAstNode(node.body) && node.body.type === 'BlockStatement') {
        pushNode(node.body.stmts, catchScope, depth + 1, false);
      } else if (node.body) {
        pushNode(node.body, catchScope, depth + 1, false);
      }
      continue;
    }

    // Type-only declarations with `declare` or namespaces: conservatively walk for type references
    if (
      node.type === 'TsModuleDeclaration' ||
      node.type === 'TsNamespaceDeclaration'
    ) {
      if (node.body) {
        pushNode(node.body, scope, depth + 1, Boolean(node.declare));
      }
      continue;
    }

    // TypeScript type references (`MyType`, `Namespace.MyType`, `typeof myLocalVar`)
    if (
      node.type === 'TsTypeReference' ||
      node.type === 'TsTypeQuery' ||
      node.type === 'TsExpressionWithTypeArguments'
    ) {
      const targetExpr =
        node.type === 'TsTypeReference'
          ? node.typeName
          : node.type === 'TsTypeQuery'
            ? node.exprName
            : node.expression;
      const rootId = getLeftmostIdentifier(targetExpr);
      if (rootId && typeof rootId.value === 'string') {
        references.push({ name: rootId.value, scope });
      }
      if (node.typeParams) pushNode(node.typeParams, scope, depth + 1, true);
      if (node.typeArguments) pushNode(node.typeArguments, scope, depth + 1, true);
      continue;
    }

    if (TYPE_ONLY_CONTEXT_KINDS.has(node.type)) {
      for (const [k, child] of Object.entries(node)) {
        if (k === 'span' || k === 'ctxt' || k === 'type') continue;
        if (child && typeof child === 'object') {
          pushNode(child, scope, depth + 1, true);
        }
      }
      continue;
    }

    if (item.inTypeContext) {
      for (const [k, child] of Object.entries(node)) {
        if (k === 'span' || k === 'ctxt' || k === 'type') continue;
        if (child && typeof child === 'object') {
          pushNode(child, scope, depth + 1, true);
        }
      }
      continue;
    }

    // JSX usage
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
      fileHasJsx = true;
    }
    if (node.type === 'JSXOpeningElement') {
      fileHasJsx = true;
      const tagRoot = getLeftmostIdentifier(node.name);
      if (tagRoot && typeof tagRoot.value === 'string') {
        if (node.name?.type === 'JSXMemberExpression' || /^[A-Z]/.test(tagRoot.value)) {
          references.push({ name: tagRoot.value, scope });
        }
      }
      if (node.attributes) pushNode(node.attributes, scope, depth + 1, false);
      if (node.typeArguments) pushNode(node.typeArguments, scope, depth + 1, true);
      continue;
    }

    // Class fields/accessors: non-computed property keys are property names, not variable references
    if (
      node.type === 'ClassProperty' ||
      node.type === 'PrivateProperty' ||
      node.type === 'AutoAccessor'
    ) {
      if (isAstNode(node.key) && node.key.type === 'Computed') {
        pushNode(node.key.expression, scope, depth + 1, false);
      }
      if (node.typeAnnotation) pushNode(node.typeAnnotation, scope, depth + 1, true);
      if (node.value) pushNode(node.value, scope, depth + 1, false);
      continue;
    }

    // MemberExpression: `obj.prop` only references `obj` unless `computed` (`obj[prop]`)
    if (node.type === 'MemberExpression' || node.type === 'SuperPropExpression') {
      if (node.object) pushNode(node.object, scope, depth + 1, false);
      if (node.property && isAstNode(node.property) && node.property.type === 'Computed') {
        pushNode(node.property.expression, scope, depth + 1, false);
      }
      continue;
    }

    // Object property literal: `{ key: value }` only references `key` if Computed
    if (node.type === 'KeyValueProperty' || node.type === 'GetterProperty' || node.type === 'SetterProperty') {
      if (isAstNode(node.key) && node.key.type === 'Computed') {
        pushNode(node.key.expression, scope, depth + 1, false);
      }
      if (node.type === 'KeyValueProperty') {
        pushNode(node.value, scope, depth + 1, false);
      } else {
        const fnScope = createScope('function', scope, allScopes);
        if (node.param) pushPattern(node.param, fnScope, 'parameter', fnScope, depth + 1, false, false);
        if (node.body) pushNode(node.body, fnScope, depth + 1, false);
      }
      continue;
    }

    if (node.type === 'MethodProperty') {
      const fnScope = createScope('function', scope, allScopes);
      if (isAstNode(node.key) && node.key.type === 'Computed') {
        pushNode(node.key.expression, scope, depth + 1, false);
      }
      if (Array.isArray(node.params)) {
        for (const p of node.params) {
          pushPattern(p, fnScope, 'parameter', fnScope, depth + 1, false, false);
        }
      }
      if (node.body) pushNode(node.body, fnScope, depth + 1, false);
      continue;
    }

    // Labels do not reference lexical variables
    if (
      node.type === 'LabeledStatement' ||
      node.type === 'BreakStatement' ||
      node.type === 'ContinueStatement'
    ) {
      if (node.body) pushNode(node.body, scope, depth + 1, false);
      continue;
    }

    // Direct eval(...) detection
    if (
      node.type === 'CallExpression' &&
      isAstNode(node.callee) &&
      node.callee.type === 'Identifier' &&
      node.callee.value === 'eval'
    ) {
      markAncestorsDynamic(scope);
    }

    // Reference Identifier in expression position
    if (node.type === 'Identifier') {
      if (typeof node.value === 'string' && node.value.length > 0) {
        references.push({ name: node.value, scope });
      }
      if (node.typeAnnotation) {
        pushNode(node.typeAnnotation, scope, depth + 1, true);
      }
      continue;
    }

    for (const [k, child] of Object.entries(node)) {
      if (k === 'span' || k === 'ctxt' || k === 'type') continue;
      if (child && typeof child === 'object') {
        pushNode(child, scope, depth + 1, false);
      }
    }
  }

  // Resolve references to nearest enclosing declarations
  for (let i = 0; i < references.length; i++) {
    const ref = references[i];
    let curr: InternalScope | null = ref.scope;
    while (curr) {
      const binding = curr.bindings.get(ref.name);
      if (binding) {
        binding.used = true;
        break;
      }
      curr = curr.parent;
    }
  }

  // Propagate dynamic lookup, React classic JSX usage, and compute shadowing conservatively
  for (let sIdx = 0; sIdx < allScopes.length; sIdx++) {
    const s = allScopes[sIdx];
    for (const binding of s.bindings.values()) {
      if (s.hasDynamicLookup) {
        binding.used = true;
      }
      if (fileHasJsx && binding.kind === 'import' && binding.name === 'React') {
        binding.used = true;
      }

      let ancestor = s.parent;
      while (ancestor) {
        if (ancestor.bindings.has(binding.name)) {
          binding.shadowsOuter = true;
          break;
        }
        ancestor = ancestor.parent;
      }
    }
  }

  return {
    getBinding(node: object): BindingInfo | undefined {
      return bindingByNode.get(node);
    },
  };
}
