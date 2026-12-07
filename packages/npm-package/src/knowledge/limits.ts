import type {
  AstDialect,
  BindingKindFilter,
  BindingStateCheck,
  CommentKindFilter,
  CommentPosition,
  CountComparison,
  ProjectionNormalization,
  RuleActivationMode,
  RuleCapability,
  RuleLanguage,
  RuleMigrationStatus,
  RulePackSchemaVersion,
  RuleStatus,
  ValidationLimits,
} from './types';
import type { SlopCategory, SlopSeverity } from '@anti-slop/shared';

export const SUPPORTED_SCHEMA_VERSION: RulePackSchemaVersion = '0.2.0';
export const SUPPORTED_PACK_VERSION: RulePackSchemaVersion = '0.2.0';
export const SUPPORTED_SCHEMA_VERSIONS: ReadonlySet<RulePackSchemaVersion> = new Set([
  '0.2.0',
  '0.3.0',
]);
export const SUPPORTED_PACK_VERSIONS: ReadonlySet<RulePackSchemaVersion> = new Set([
  '0.2.0',
  '0.3.0',
]);
export const V03_SCHEMA_VERSION: RulePackSchemaVersion = '0.3.0';
export const V03_PREDICATE_OPERATORS: ReadonlySet<string> = new Set([
  'not',
  'parent',
  'ancestor',
  'hasComment',
  'binding',
  'capture',
  'matchesCapture',
]);
export const DEFAULT_ANCESTOR_MAX_HOPS = 16;
export const SUPPORTED_AST_DIALECT: AstDialect = 'swc-core-1.x-raw';
export const SUPPORTED_ACTIVATION_MODE: RuleActivationMode = 'shadow-only';
export const SUPPORTED_RULE_STATUS: RuleStatus = 'experimental';
export const SUPPORTED_CAPABILITY: RuleCapability = 'ast';

export const MAX_DIAGNOSTICS_PER_PACK = 200;

export const DEFAULT_VALIDATION_LIMITS: ValidationLimits = Object.freeze({
  maxPackBytes: 1024 * 1024, // 1 MiB
  maxJsonNestingDepth: 64,
  maxRulesPerPack: 200,
  maxPredicateDepth: 16,
  maxPredicateNodesPerRule: 128,
  maxPathDepth: 8,
  maxBooleanGroupSize: 32,
  maxDuplicateProjections: 8,
  maxPartsPerProjection: 4,
  maxCountValue: 100_000,
  maxScalarStringLength: 512,
  maxEntryKindLength: 80,
  maxPathSegmentLength: 64,
  maxLimitationsPerRule: 12,
  maxReferencesPerRule: 12,
  maxAncestorHops: 64,
  maxCapturesPerRule: 16,
  maxCommentTerms: 16,
});

/**
 * Resolve custom validation limits while enforcing that overrides remain valid
 * positive integers and never weaken the authoritative v0.2 safety ceilings.
 */
export function resolveValidationLimits(
  overrides?: Partial<ValidationLimits>
): ValidationLimits {
  if (!overrides) {
    return DEFAULT_VALIDATION_LIMITS;
  }

  const resolved: Record<string, number> = { ...DEFAULT_VALIDATION_LIMITS };
  for (const key of Object.keys(DEFAULT_VALIDATION_LIMITS) as Array<keyof ValidationLimits>) {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) {
      continue;
    }
    const candidate = overrides[key];
    if (candidate === undefined) {
      continue;
    }
    const ceiling = DEFAULT_VALIDATION_LIMITS[key];
    if (
      typeof candidate !== 'number' ||
      !Number.isSafeInteger(candidate) ||
      candidate < 1 ||
      candidate > ceiling
    ) {
      throw new RangeError(
        `Invalid validation limit "${key}": expected integer in [1..${ceiling}], received ${typeof candidate === 'number' ? candidate : typeof candidate}.`
      );
    }
    resolved[key] = candidate;
  }

  return Object.freeze(resolved as unknown as ValidationLimits);
}

function createImmutableSet<T>(values: readonly T[]): ReadonlySet<T> {
  const internal = new Set<T>(values);
  const view: ReadonlySet<T> = {
    get size() {
      return internal.size;
    },
    has(value: T): boolean {
      return internal.has(value);
    },
    forEach(
      callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void,
      thisArg?: unknown
    ): void {
      for (const item of internal) {
        callbackfn.call(thisArg, item, item, view);
      }
    },
    entries(): SetIterator<[T, T]> {
      return internal.entries();
    },
    keys(): SetIterator<T> {
      return internal.keys();
    },
    values(): SetIterator<T> {
      return internal.values();
    },
    [Symbol.iterator](): SetIterator<T> {
      return internal.values();
    },
  };
  return Object.freeze(view);
}

export function createImmutableMap<K, V>(
  entries: Iterable<readonly [K, V]>
): ReadonlyMap<K, V> {
  const internal = new Map<K, V>(entries);
  const view: ReadonlyMap<K, V> = {
    get size() {
      return internal.size;
    },
    get(key: K): V | undefined {
      return internal.get(key);
    },
    has(key: K): boolean {
      return internal.has(key);
    },
    forEach(
      callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
      thisArg?: unknown
    ): void {
      for (const [k, v] of internal) {
        callbackfn.call(thisArg, v, k, view);
      }
    },
    entries(): MapIterator<[K, V]> {
      return internal.entries();
    },
    keys(): MapIterator<K> {
      return internal.keys();
    },
    values(): MapIterator<V> {
      return internal.values();
    },
    [Symbol.iterator](): MapIterator<[K, V]> {
      return internal.entries();
    },
  };
  return Object.freeze(view);
}

export const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = createImmutableSet([
  '__proto__',
  'constructor',
  'prototype',
  'span',
  'ctxt',
]);

export const VALID_RULE_CATEGORIES: ReadonlySet<SlopCategory> = createImmutableSet([
  'artifact',
  'logic',
  'security',
  'tailwind-css',
  'component',
  'architecture',
]);

export const VALID_RULE_SEVERITIES: ReadonlySet<SlopSeverity> = createImmutableSet([
  'error',
  'warning',
  'info',
  'hint',
]);

export const VALID_RULE_LANGUAGES: ReadonlySet<RuleLanguage> = createImmutableSet([
  'js',
  'jsx',
  'ts',
  'tsx',
]);

export const VALID_MIGRATION_STATUSES: ReadonlySet<RuleMigrationStatus> = createImmutableSet([
  'existing-parity-candidate',
  'new-proposed',
]);

export const VALID_COUNT_COMPARISONS: ReadonlySet<CountComparison> = createImmutableSet([
  'eq',
  'gte',
  'lte',
]);

export const VALID_PROJECTION_NORMALIZATIONS: ReadonlySet<ProjectionNormalization> =
  createImmutableSet(['typed', 'property-string']);

export const VALID_COMMENT_POSITIONS: ReadonlySet<CommentPosition> = createImmutableSet([
  'inside',
  'leading',
  'trailing',
  'any',
]);

export const VALID_COMMENT_KINDS: ReadonlySet<CommentKindFilter> = createImmutableSet([
  'line',
  'block',
  'any',
]);

export const VALID_BINDING_KINDS: ReadonlySet<BindingKindFilter> = createImmutableSet([
  'any',
  'variable',
  'parameter',
  'import',
  'function',
  'catch',
]);

export const VALID_BINDING_STATES: ReadonlySet<BindingStateCheck> = createImmutableSet([
  'unused',
  'shadowed',
]);

export const CAPTURE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export const PACK_ID_PATTERN = /^[a-z][a-z0-9-]{2,79}$/;
export const RULE_ID_PATTERN = /^(ARTIFACT|LOGIC|SECURITY|TAILWIND|REACT|ARCH|TS)-[0-9]{3}$/;
export const RULE_NAME_PATTERN = /^[a-z][a-z0-9-]{2,79}$/;
export const AST_KIND_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,79}$/;
export const PATH_SEGMENT_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Versioned SWC AST node-kind inventory for `swc-core-1.x-raw`.
 *
 * Provenance:
 * - 162 concrete AST node `type` literals extracted from installed `@swc/types@0.1.28`
 *   (excluding 6 non-AST module target config literals: `amd`, `commonjs`, `es6`, `nodenext`, `systemjs`, `umd`).
 * - Plus 3 concrete AST node types verified at runtime with installed `@swc/core@1.16.2`
 *   that `@swc/types@0.1.28` omits or aliases: `FunctionBody`, `UsingDeclaration`, `AutoAccessor`.
 */
export const SWC_NODE_KIND_INVENTORY_META = Object.freeze({
  astDialect: SUPPORTED_AST_DIALECT,
  swcCoreVersionRange: '^1.16.2',
  swcTypesVersion: '0.1.28',
  totalKinds: 165,
});

export const SWC_NODE_KIND_INVENTORY: ReadonlySet<string> = createImmutableSet([
  'ArrayExpression',
  'ArrayPattern',
  'ArrowFunctionExpression',
  'AssignmentExpression',
  'AssignmentPattern',
  'AssignmentPatternProperty',
  'AssignmentProperty',
  'AutoAccessor',
  'AwaitExpression',
  'BigIntLiteral',
  'BinaryExpression',
  'BlockStatement',
  'BooleanLiteral',
  'BreakStatement',
  'CallExpression',
  'CatchClause',
  'ClassDeclaration',
  'ClassExpression',
  'ClassMethod',
  'ClassProperty',
  'Computed',
  'ConditionalExpression',
  'Constructor',
  'ContinueStatement',
  'DebuggerStatement',
  'Decorator',
  'DoWhileStatement',
  'EmptyStatement',
  'ExportAllDeclaration',
  'ExportDeclaration',
  'ExportDefaultDeclaration',
  'ExportDefaultExpression',
  'ExportDefaultSpecifier',
  'ExportNamedDeclaration',
  'ExportNamespaceSpecifier',
  'ExportSpecifier',
  'ExpressionStatement',
  'ForInStatement',
  'ForOfStatement',
  'ForStatement',
  'FunctionBody',
  'FunctionDeclaration',
  'FunctionExpression',
  'GetterProperty',
  'Identifier',
  'IfStatement',
  'Import',
  'ImportDeclaration',
  'ImportDefaultSpecifier',
  'ImportNamespaceSpecifier',
  'ImportSpecifier',
  'Invalid',
  'JSXAttribute',
  'JSXClosingElement',
  'JSXClosingFragment',
  'JSXElement',
  'JSXEmptyExpression',
  'JSXExpressionContainer',
  'JSXFragment',
  'JSXMemberExpression',
  'JSXNamespacedName',
  'JSXOpeningElement',
  'JSXOpeningFragment',
  'JSXSpreadChild',
  'JSXText',
  'KeyValuePatternProperty',
  'KeyValueProperty',
  'LabeledStatement',
  'MemberExpression',
  'MetaProperty',
  'MethodProperty',
  'Module',
  'NewExpression',
  'NullLiteral',
  'NumericLiteral',
  'ObjectExpression',
  'ObjectPattern',
  'OptionalChainingExpression',
  'Parameter',
  'ParenthesisExpression',
  'PrivateMethod',
  'PrivateName',
  'PrivateProperty',
  'RegExpLiteral',
  'RestElement',
  'ReturnStatement',
  'Script',
  'SequenceExpression',
  'SetterProperty',
  'SpreadElement',
  'StaticBlock',
  'StringLiteral',
  'Super',
  'SuperPropExpression',
  'SwitchCase',
  'SwitchStatement',
  'TaggedTemplateExpression',
  'TemplateElement',
  'TemplateLiteral',
  'ThisExpression',
  'ThrowStatement',
  'TryStatement',
  'TsArrayType',
  'TsAsExpression',
  'TsCallSignatureDeclaration',
  'TsConditionalType',
  'TsConstAssertion',
  'TsConstructSignatureDeclaration',
  'TsConstructorType',
  'TsEnumDeclaration',
  'TsEnumMember',
  'TsExportAssignment',
  'TsExpressionWithTypeArguments',
  'TsExternalModuleReference',
  'TsFunctionType',
  'TsGetterSignature',
  'TsImportEqualsDeclaration',
  'TsImportType',
  'TsIndexSignature',
  'TsIndexedAccessType',
  'TsInferType',
  'TsInstantiation',
  'TsInterfaceBody',
  'TsInterfaceDeclaration',
  'TsIntersectionType',
  'TsKeywordType',
  'TsLiteralType',
  'TsMappedType',
  'TsMethodSignature',
  'TsModuleBlock',
  'TsModuleDeclaration',
  'TsNamespaceDeclaration',
  'TsNamespaceExportDeclaration',
  'TsNonNullExpression',
  'TsOptionalType',
  'TsParameterProperty',
  'TsParenthesizedType',
  'TsPropertySignature',
  'TsQualifiedName',
  'TsRestType',
  'TsSatisfiesExpression',
  'TsSetterSignature',
  'TsThisType',
  'TsTupleElement',
  'TsTupleType',
  'TsTypeAliasDeclaration',
  'TsTypeAnnotation',
  'TsTypeAssertion',
  'TsTypeLiteral',
  'TsTypeOperator',
  'TsTypeParameter',
  'TsTypeParameterDeclaration',
  'TsTypeParameterInstantiation',
  'TsTypePredicate',
  'TsTypeQuery',
  'TsTypeReference',
  'TsUnionType',
  'UnaryExpression',
  'UpdateExpression',
  'UsingDeclaration',
  'VariableDeclaration',
  'VariableDeclarator',
  'WhileStatement',
  'WithStatement',
  'YieldExpression',
]);
