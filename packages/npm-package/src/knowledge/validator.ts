import type { SlopCategory, SlopSeverity } from '@anti-slop/shared';
import { createDiagnostic, formatUntrustedValue } from './diagnostics';
import {
  AST_KIND_PATTERN,
  CAPTURE_NAME_PATTERN,
  FORBIDDEN_PATH_SEGMENTS,
  MAX_DIAGNOSTICS_PER_PACK,
  PACK_ID_PATTERN,
  PATH_SEGMENT_PATTERN,
  RULE_ID_PATTERN,
  RULE_NAME_PATTERN,
  SUPPORTED_ACTIVATION_MODE,
  SUPPORTED_AST_DIALECT,
  SUPPORTED_CAPABILITY,
  SUPPORTED_PACK_VERSIONS,
  SUPPORTED_RULE_STATUS,
  SUPPORTED_SCHEMA_VERSIONS,
  SWC_NODE_KIND_INVENTORY,
  V03_PREDICATE_OPERATORS,
  V03_SCHEMA_VERSION,
  VALID_BINDING_KINDS,
  VALID_BINDING_STATES,
  VALID_COMMENT_KINDS,
  VALID_COMMENT_POSITIONS,
  VALID_COUNT_COMPARISONS,
  VALID_MIGRATION_STATUSES,
  VALID_PROJECTION_NORMALIZATIONS,
  VALID_RULE_CATEGORIES,
  VALID_RULE_LANGUAGES,
  VALID_RULE_SEVERITIES,
  resolveValidationLimits,
} from './limits';
import type {
  BindingKindFilter,
  BindingStateCheck,
  CommentKindFilter,
  CommentPosition,
  CountComparison,
  DuplicateProjection,
  ProjectionNormalization,
  ProjectionPart,
  RuleCapability,
  RuleDefinition,
  RuleDiagnostic,
  RuleLanguage,
  RuleMigrationStatus,
  RulePack,
  RulePackSchemaVersion,
  RulePredicate,
  ScalarValue,
  ValidationLimits,
  ValidationResult,
} from './types';

export interface ValidateRulePackOptions {
  readonly limits?: Partial<ValidationLimits>;
  readonly packPath?: string;
}

const ROOT_REQUIRED_KEYS = [
  'schemaVersion',
  'packId',
  'packVersion',
  'astDialect',
  'activation',
  'rules',
] as const;

const ROOT_ALLOWED_KEYS: ReadonlySet<string> = new Set(ROOT_REQUIRED_KEYS);

const RULE_REQUIRED_KEYS = [
  'id',
  'name',
  'category',
  'severity',
  'languages',
  'entryKind',
  'requires',
  'status',
  'defaultEnabled',
  'migration',
  'match',
  'message',
  'explanation',
  'remediationSuggestion',
  'limitations',
  'references',
  'autofix',
] as const;

const RULE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  ...RULE_REQUIRED_KEYS,
  'excludeDeclarationFiles',
]);

const PREDICATE_ALLOWED_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['kind', new Set(['op', 'is'])],
  ['eq', new Set(['op', 'value'])],
  ['neq', new Set(['op', 'value'])],
  ['all', new Set(['op', 'of'])],
  ['any', new Set(['op', 'of'])],
  ['at', new Set(['op', 'path', 'unwrapParens', 'match'])],
  ['count', new Set(['op', 'path', 'where', 'compare', 'value'])],
  ['duplicates', new Set(['op', 'path', 'where', 'projections'])],
  // v0.3 context-aware operators
  ['not', new Set(['op', 'of'])],
  ['parent', new Set(['op', 'match'])],
  ['ancestor', new Set(['op', 'match', 'maxHops'])],
  ['hasComment', new Set(['op', 'position', 'kind', 'containsAny'])],
  ['binding', new Set(['op', 'state', 'kind', 'ignoreLeadingUnderscore'])],
  ['capture', new Set(['op', 'as', 'match', 'unwrapParens'])],
  ['matchesCapture', new Set(['op', 'name', 'unwrapParens'])],
]);

const PROJECTION_ALLOWED_KEYS: ReadonlySet<string> = new Set(['where', 'parts']);
const PROJECTION_PART_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'path',
  'unwrapParens',
  'normalize',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function countUnicodeCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; ) {
    const cp = value.codePointAt(i)!;
    count++;
    i += cp > 0xffff ? 2 : 1;
  }
  return count;
}

interface ValidationContext {
  readonly limits: ValidationLimits;
  readonly packPath?: string;
  readonly schemaVersion: RulePackSchemaVersion;
  readonly diagnostics: RuleDiagnostic[];
  hasErrors: boolean;
}

function addDiag(
  ctx: ValidationContext,
  code: RuleDiagnostic['code'],
  message: string,
  jsonPath: string,
  ruleId?: string
): void {
  ctx.hasErrors = true;
  if (ctx.diagnostics.length >= MAX_DIAGNOSTICS_PER_PACK) {
    return;
  }
  ctx.diagnostics.push(
    createDiagnostic(code, message, jsonPath, {
      ruleId,
      packPath: ctx.packPath,
    })
  );
}

function checkAllowedAndRequiredKeys(
  ctx: ValidationContext,
  obj: Record<string, unknown>,
  required: readonly string[],
  allowed: ReadonlySet<string>,
  jsonPath: string,
  ruleId?: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      addDiag(
        ctx,
        'KNOWLEDGE_UNKNOWN_PROPERTY',
        `Unknown property "${key}" at ${jsonPath}.${key}`,
        `${jsonPath}.${key}`,
        ruleId
      );
    }
  }

  for (const req of required) {
    if (!hasOwn(obj, req)) {
      addDiag(
        ctx,
        'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
        `Missing required property "${req}" at ${jsonPath}`,
        `${jsonPath}.${req}`,
        ruleId
      );
    }
  }
}

function validateAstKind(
  ctx: ValidationContext,
  value: unknown,
  jsonPath: string,
  ruleId?: string
): string | null {
  if (typeof value !== 'string') {
    addDiag(
      ctx,
      'KNOWLEDGE_SCHEMA_TYPE_ERROR',
      `AST kind at ${jsonPath} must be a string.`,
      jsonPath,
      ruleId
    );
    return null;
  }
  if (!AST_KIND_PATTERN.test(value) || value.length > ctx.limits.maxEntryKindLength) {
    addDiag(
      ctx,
      'KNOWLEDGE_INVALID_AST_KIND',
      `Invalid AST kind "${value}" at ${jsonPath}.`,
      jsonPath,
      ruleId
    );
    return null;
  }
  if (!SWC_NODE_KIND_INVENTORY.has(value)) {
    addDiag(
      ctx,
      'KNOWLEDGE_INVALID_AST_KIND',
      `Unknown SWC AST node kind "${value}" for ${SUPPORTED_AST_DIALECT} at ${jsonPath}.`,
      jsonPath,
      ruleId
    );
    return null;
  }
  return value;
}

function validatePath(
  ctx: ValidationContext,
  value: unknown,
  jsonPath: string,
  ruleId?: string
): readonly string[] | null {
  if (!Array.isArray(value)) {
    addDiag(
      ctx,
      'KNOWLEDGE_SCHEMA_TYPE_ERROR',
      `Path at ${jsonPath} must be an array of strings.`,
      jsonPath,
      ruleId
    );
    return null;
  }

  if (value.length === 0) {
    addDiag(
      ctx,
      'KNOWLEDGE_INVALID_VALUE',
      `Path at ${jsonPath} must not be empty.`,
      jsonPath,
      ruleId
    );
    return null;
  }

  if (value.length > ctx.limits.maxPathDepth) {
    addDiag(
      ctx,
      'KNOWLEDGE_PATH_DEPTH_EXCEEDED',
      `Path length (${value.length}) exceeds maximum of ${ctx.limits.maxPathDepth} at ${jsonPath}.`,
      jsonPath,
      ruleId
    );
    return null;
  }

  const segments: string[] = [];
  let valid = true;
  for (let i = 0; i < value.length; i++) {
    const seg = value[i];
    const segPath = `${jsonPath}[${i}]`;
    if (typeof seg !== 'string') {
      addDiag(
        ctx,
        'KNOWLEDGE_SCHEMA_TYPE_ERROR',
        `Path segment at ${segPath} must be a string.`,
        segPath,
        ruleId
      );
      valid = false;
      continue;
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      addDiag(
        ctx,
        'KNOWLEDGE_FORBIDDEN_PATH',
        `Forbidden path segment "${seg}" at ${segPath}.`,
        segPath,
        ruleId
      );
      valid = false;
      continue;
    }
    if (seg.length > ctx.limits.maxPathSegmentLength || !PATH_SEGMENT_PATTERN.test(seg)) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Invalid path segment "${seg}" at ${segPath}.`,
        segPath,
        ruleId
      );
      valid = false;
      continue;
    }
    segments.push(seg);
  }

  return valid ? Object.freeze(segments) : null;
}

function validateScalar(
  ctx: ValidationContext,
  value: unknown,
  jsonPath: string,
  ruleId?: string
): { valid: true; scalar: ScalarValue } | { valid: false } {
  if (value === null || typeof value === 'boolean') {
    return { valid: true, scalar: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      addDiag(
        ctx,
        'KNOWLEDGE_NONFINITE_NUMBER',
        `Non-finite scalar number at ${jsonPath}.`,
        jsonPath,
        ruleId
      );
      return { valid: false };
    }
    return { valid: true, scalar: value };
  }
  if (typeof value === 'string') {
    if (
      value.length > ctx.limits.maxScalarStringLength &&
      countUnicodeCodePoints(value) > ctx.limits.maxScalarStringLength
    ) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Scalar string exceeds max length ${ctx.limits.maxScalarStringLength} at ${jsonPath}.`,
        jsonPath,
        ruleId
      );
      return { valid: false };
    }
    return { valid: true, scalar: value };
  }

  addDiag(
    ctx,
    'KNOWLEDGE_SCHEMA_TYPE_ERROR',
    `Value at ${jsonPath} must be a scalar (string, finite number, boolean, or null).`,
    jsonPath,
    ruleId
  );
  return { valid: false };
}

interface PredicateComplexityState {
  nodeCount: number;
  captureNames: Set<string>;
}

function validatePredicate(
  ctx: ValidationContext,
  value: unknown,
  jsonPath: string,
  depth: number,
  complexity: PredicateComplexityState,
  ruleId?: string
): RulePredicate | null {
  complexity.nodeCount++;
  if (complexity.nodeCount > ctx.limits.maxPredicateNodesPerRule) {
    if (complexity.nodeCount === ctx.limits.maxPredicateNodesPerRule + 1) {
      addDiag(
        ctx,
        'KNOWLEDGE_PREDICATE_COMPLEXITY_EXCEEDED',
        `Rule predicate node count exceeds maximum of ${ctx.limits.maxPredicateNodesPerRule}.`,
        jsonPath,
        ruleId
      );
    }
    return null;
  }

  if (depth > ctx.limits.maxPredicateDepth) {
    addDiag(
      ctx,
      'KNOWLEDGE_PREDICATE_DEPTH_EXCEEDED',
      `Predicate nesting depth (${depth}) exceeds maximum of ${ctx.limits.maxPredicateDepth} at ${jsonPath}.`,
      jsonPath,
      ruleId
    );
    return null;
  }

  if (!isPlainObject(value)) {
    addDiag(
      ctx,
      'KNOWLEDGE_SCHEMA_TYPE_ERROR',
      `Predicate at ${jsonPath} must be an object.`,
      jsonPath,
      ruleId
    );
    return null;
  }

  if (!hasOwn(value, 'op') || typeof value.op !== 'string') {
    addDiag(
      ctx,
      'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
      `Predicate at ${jsonPath} must specify a string "op" operator.`,
      `${jsonPath}.op`,
      ruleId
    );
    return null;
  }

  const op = value.op;
  const allowedKeys = PREDICATE_ALLOWED_KEYS.get(op);
  if (!allowedKeys) {
    addDiag(
      ctx,
      'KNOWLEDGE_UNKNOWN_OPERATOR',
      `Unknown predicate operator ${formatUntrustedValue(op)} at ${jsonPath}.op.`,
      `${jsonPath}.op`,
      ruleId
    );
    return null;
  }

  if (V03_PREDICATE_OPERATORS.has(op) && ctx.schemaVersion !== V03_SCHEMA_VERSION) {
    addDiag(
      ctx,
      'KNOWLEDGE_UNSUPPORTED_VERSION',
      `Predicate operator "${op}" at ${jsonPath}.op requires schemaVersion "${V03_SCHEMA_VERSION}" (got "${ctx.schemaVersion}").`,
      `${jsonPath}.op`,
      ruleId
    );
    return null;
  }

  const diagBefore = ctx.diagnostics.length;

  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      addDiag(
        ctx,
        'KNOWLEDGE_UNKNOWN_PROPERTY',
        `Unknown property "${key}" on "${op}" predicate at ${jsonPath}.${key}.`,
        `${jsonPath}.${key}`,
        ruleId
      );
    }
  }

  switch (op) {
    case 'kind': {
      if (!hasOwn(value, 'is')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "is" on "kind" predicate at ${jsonPath}.`,
          `${jsonPath}.is`,
          ruleId
        );
        return null;
      }
      const kindIs = validateAstKind(ctx, value.is, `${jsonPath}.is`, ruleId);
      if (ctx.diagnostics.length !== diagBefore || kindIs === null) return null;
      return Object.freeze({ op: 'kind', is: kindIs });
    }

    case 'eq':
    case 'neq': {
      if (!hasOwn(value, 'value')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "value" on "${op}" predicate at ${jsonPath}.`,
          `${jsonPath}.value`,
          ruleId
        );
        return null;
      }
      const scalarRes = validateScalar(ctx, value.value, `${jsonPath}.value`, ruleId);
      if (ctx.diagnostics.length !== diagBefore || !scalarRes.valid) return null;
      return Object.freeze({ op, value: scalarRes.scalar });
    }

    case 'all':
    case 'any': {
      if (!hasOwn(value, 'of')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "of" on "${op}" predicate at ${jsonPath}.`,
          `${jsonPath}.of`,
          ruleId
        );
        return null;
      }
      if (!Array.isArray(value.of)) {
        addDiag(
          ctx,
          'KNOWLEDGE_SCHEMA_TYPE_ERROR',
          `Property "of" on "${op}" predicate at ${jsonPath}.of must be an array.`,
          `${jsonPath}.of`,
          ruleId
        );
        return null;
      }
      if (value.of.length === 0) {
        addDiag(
          ctx,
          'KNOWLEDGE_INVALID_VALUE',
          `Boolean group "${op}" at ${jsonPath}.of must contain at least 1 predicate.`,
          `${jsonPath}.of`,
          ruleId
        );
        return null;
      }
      if (value.of.length > ctx.limits.maxBooleanGroupSize) {
        addDiag(
          ctx,
          'KNOWLEDGE_GROUP_SIZE_EXCEEDED',
          `Boolean group "${op}" size (${value.of.length}) exceeds maximum of ${ctx.limits.maxBooleanGroupSize} at ${jsonPath}.of.`,
          `${jsonPath}.of`,
          ruleId
        );
        return null;
      }

      const children: RulePredicate[] = [];
      for (let i = 0; i < value.of.length; i++) {
        const child = validatePredicate(
          ctx,
          value.of[i],
          `${jsonPath}.of[${i}]`,
          depth + 1,
          complexity,
          ruleId
        );
        if (child) children.push(child);
      }
      if (ctx.diagnostics.length !== diagBefore) return null;
      return Object.freeze({ op, of: Object.freeze(children) });
    }

    case 'at': {
      if (!hasOwn(value, 'path')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "path" on "at" predicate at ${jsonPath}.`,
          `${jsonPath}.path`,
          ruleId
        );
      }
      if (!hasOwn(value, 'match')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "match" on "at" predicate at ${jsonPath}.`,
          `${jsonPath}.match`,
          ruleId
        );
      }
      const parsedPath = hasOwn(value, 'path')
        ? validatePath(ctx, value.path, `${jsonPath}.path`, ruleId)
        : null;
      let unwrapParens: boolean | undefined;
      if (hasOwn(value, 'unwrapParens')) {
        if (typeof value.unwrapParens !== 'boolean') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Property "unwrapParens" at ${jsonPath}.unwrapParens must be a boolean.`,
            `${jsonPath}.unwrapParens`,
            ruleId
          );
        } else {
          unwrapParens = value.unwrapParens;
        }
      }
      const matchPred = hasOwn(value, 'match')
        ? validatePredicate(ctx, value.match, `${jsonPath}.match`, depth + 1, complexity, ruleId)
        : null;

      if (ctx.diagnostics.length !== diagBefore || !parsedPath || !matchPred) return null;
      return Object.freeze({
        op: 'at',
        path: parsedPath,
        ...(unwrapParens !== undefined ? { unwrapParens } : {}),
        match: matchPred,
      });
    }

    case 'count': {
      for (const req of ['path', 'compare', 'value'] as const) {
        if (!hasOwn(value, req)) {
          addDiag(
            ctx,
            'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
            `Missing required property "${req}" on "count" predicate at ${jsonPath}.`,
            `${jsonPath}.${req}`,
            ruleId
          );
        }
      }

      const parsedPath = hasOwn(value, 'path')
        ? validatePath(ctx, value.path, `${jsonPath}.path`, ruleId)
        : null;

      let compare: CountComparison | null = null;
      if (hasOwn(value, 'compare')) {
        if (
          typeof value.compare !== 'string' ||
          !VALID_COUNT_COMPARISONS.has(value.compare as CountComparison)
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Property "compare" at ${jsonPath}.compare must be one of "eq", "gte", "lte".`,
            `${jsonPath}.compare`,
            ruleId
          );
        } else {
          compare = value.compare as CountComparison;
        }
      }

      let countValue: number | null = null;
      if (hasOwn(value, 'value')) {
        if (typeof value.value !== 'number') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Property "value" at ${jsonPath}.value must be an integer.`,
            `${jsonPath}.value`,
            ruleId
          );
        } else if (!Number.isFinite(value.value)) {
          addDiag(
            ctx,
            'KNOWLEDGE_NONFINITE_NUMBER',
            `Non-finite number at ${jsonPath}.value.`,
            `${jsonPath}.value`,
            ruleId
          );
        } else if (
          !Number.isInteger(value.value) ||
          value.value < 0 ||
          value.value > ctx.limits.maxCountValue
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Property "value" (${value.value}) at ${jsonPath}.value must be an integer between 0 and ${ctx.limits.maxCountValue}.`,
            `${jsonPath}.value`,
            ruleId
          );
        } else {
          countValue = value.value;
        }
      }

      let wherePred: RulePredicate | undefined;
      if (hasOwn(value, 'where')) {
        const w = validatePredicate(
          ctx,
          value.where,
          `${jsonPath}.where`,
          depth + 1,
          complexity,
          ruleId
        );
        if (w) wherePred = w;
      }

      if (
        ctx.diagnostics.length !== diagBefore ||
        !parsedPath ||
        !compare ||
        countValue === null
      ) {
        return null;
      }

      return Object.freeze({
        op: 'count',
        path: parsedPath,
        ...(wherePred !== undefined ? { where: wherePred } : {}),
        compare,
        value: countValue,
      });
    }

    case 'duplicates': {
      if (!hasOwn(value, 'path')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "path" on "duplicates" predicate at ${jsonPath}.`,
          `${jsonPath}.path`,
          ruleId
        );
      }
      if (!hasOwn(value, 'projections')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "projections" on "duplicates" predicate at ${jsonPath}.`,
          `${jsonPath}.projections`,
          ruleId
        );
      }

      const parsedPath = hasOwn(value, 'path')
        ? validatePath(ctx, value.path, `${jsonPath}.path`, ruleId)
        : null;

      let wherePred: RulePredicate | undefined;
      if (hasOwn(value, 'where')) {
        const w = validatePredicate(
          ctx,
          value.where,
          `${jsonPath}.where`,
          depth + 1,
          complexity,
          ruleId
        );
        if (w) wherePred = w;
      }

      const projections: DuplicateProjection[] = [];
      if (hasOwn(value, 'projections')) {
        const rawProjections = value.projections;
        const projArrayPath = `${jsonPath}.projections`;
        if (!Array.isArray(rawProjections)) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_PROJECTION',
            `Property "projections" at ${projArrayPath} must be an array.`,
            projArrayPath,
            ruleId
          );
        } else if (
          rawProjections.length === 0 ||
          rawProjections.length > ctx.limits.maxDuplicateProjections
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_PROJECTION',
            `Property "projections" at ${projArrayPath} must contain 1..${ctx.limits.maxDuplicateProjections} items (got ${rawProjections.length}).`,
            projArrayPath,
            ruleId
          );
        } else {
          for (let i = 0; i < rawProjections.length; i++) {
            const rawProj = rawProjections[i];
            const projPath = `${projArrayPath}[${i}]`;
            if (!isPlainObject(rawProj)) {
              addDiag(
                ctx,
                'KNOWLEDGE_INVALID_PROJECTION',
                `Projection at ${projPath} must be an object.`,
                projPath,
                ruleId
              );
              continue;
            }
            for (const key of Object.keys(rawProj)) {
              if (!PROJECTION_ALLOWED_KEYS.has(key)) {
                addDiag(
                  ctx,
                  'KNOWLEDGE_UNKNOWN_PROPERTY',
                  `Unknown property "${key}" in projection at ${projPath}.${key}.`,
                  `${projPath}.${key}`,
                  ruleId
                );
              }
            }

            let projWhere: RulePredicate | undefined;
            if (hasOwn(rawProj, 'where')) {
              const pw = validatePredicate(
                ctx,
                rawProj.where,
                `${projPath}.where`,
                depth + 1,
                complexity,
                ruleId
              );
              if (pw) projWhere = pw;
            }

            if (!hasOwn(rawProj, 'parts')) {
              addDiag(
                ctx,
                'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
                `Missing required property "parts" in projection at ${projPath}.`,
                `${projPath}.parts`,
                ruleId
              );
              continue;
            }

            const rawParts = rawProj.parts;
            const partsPath = `${projPath}.parts`;
            if (!Array.isArray(rawParts)) {
              addDiag(
                ctx,
                'KNOWLEDGE_INVALID_PROJECTION',
                `Projection "parts" at ${partsPath} must be an array.`,
                partsPath,
                ruleId
              );
              continue;
            }
            if (rawParts.length === 0 || rawParts.length > ctx.limits.maxPartsPerProjection) {
              addDiag(
                ctx,
                'KNOWLEDGE_INVALID_PROJECTION',
                `Projection "parts" at ${partsPath} must contain 1..${ctx.limits.maxPartsPerProjection} items (got ${rawParts.length}).`,
                partsPath,
                ruleId
              );
              continue;
            }

            const parts: ProjectionPart[] = [];
            for (let j = 0; j < rawParts.length; j++) {
              const rawPart = rawParts[j];
              const partPath = `${partsPath}[${j}]`;
              if (!isPlainObject(rawPart)) {
                addDiag(
                  ctx,
                  'KNOWLEDGE_INVALID_PROJECTION',
                  `Projection part at ${partPath} must be an object.`,
                  partPath,
                  ruleId
                );
                continue;
              }
              for (const key of Object.keys(rawPart)) {
                if (!PROJECTION_PART_ALLOWED_KEYS.has(key)) {
                  addDiag(
                    ctx,
                    'KNOWLEDGE_UNKNOWN_PROPERTY',
                    `Unknown property "${key}" in projection part at ${partPath}.${key}.`,
                    `${partPath}.${key}`,
                    ruleId
                  );
                }
              }

              if (!hasOwn(rawPart, 'path')) {
                addDiag(
                  ctx,
                  'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
                  `Missing required property "path" in projection part at ${partPath}.`,
                  `${partPath}.path`,
                  ruleId
                );
              }
              if (!hasOwn(rawPart, 'normalize')) {
                addDiag(
                  ctx,
                  'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
                  `Missing required property "normalize" in projection part at ${partPath}.`,
                  `${partPath}.normalize`,
                  ruleId
                );
              }

              const partPathSegments = hasOwn(rawPart, 'path')
                ? validatePath(ctx, rawPart.path, `${partPath}.path`, ruleId)
                : null;

              let normalize: ProjectionNormalization | null = null;
              if (hasOwn(rawPart, 'normalize')) {
                if (
                  typeof rawPart.normalize !== 'string' ||
                  !VALID_PROJECTION_NORMALIZATIONS.has(
                    rawPart.normalize as ProjectionNormalization
                  )
                ) {
                  addDiag(
                    ctx,
                    'KNOWLEDGE_INVALID_PROJECTION',
                    `Property "normalize" at ${partPath}.normalize must be "typed" or "property-string".`,
                    `${partPath}.normalize`,
                    ruleId
                  );
                } else {
                  normalize = rawPart.normalize as ProjectionNormalization;
                }
              }

              let partUnwrap: boolean | undefined;
              if (hasOwn(rawPart, 'unwrapParens')) {
                if (typeof rawPart.unwrapParens !== 'boolean') {
                  addDiag(
                    ctx,
                    'KNOWLEDGE_SCHEMA_TYPE_ERROR',
                    `Property "unwrapParens" at ${partPath}.unwrapParens must be a boolean.`,
                    `${partPath}.unwrapParens`,
                    ruleId
                  );
                } else {
                  partUnwrap = rawPart.unwrapParens;
                }
              }

              if (partPathSegments && normalize) {
                parts.push(
                  Object.freeze({
                    path: partPathSegments,
                    ...(partUnwrap !== undefined ? { unwrapParens: partUnwrap } : {}),
                    normalize,
                  })
                );
              }
            }

            if (parts.length === rawParts.length) {
              projections.push(
                Object.freeze({
                  ...(projWhere !== undefined ? { where: projWhere } : {}),
                  parts: Object.freeze(parts),
                })
              );
            }
          }
        }
      }

      if (ctx.diagnostics.length !== diagBefore || !parsedPath) return null;
      return Object.freeze({
        op: 'duplicates',
        path: parsedPath,
        ...(wherePred !== undefined ? { where: wherePred } : {}),
        projections: Object.freeze(projections),
      });
    }

    case 'not': {
      if (!hasOwn(value, 'of')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "of" on "not" predicate at ${jsonPath}.`,
          `${jsonPath}.of`,
          ruleId
        );
        return null;
      }
      const child = validatePredicate(
        ctx,
        value.of,
        `${jsonPath}.of`,
        depth + 1,
        complexity,
        ruleId
      );
      if (ctx.diagnostics.length !== diagBefore || !child) return null;
      return Object.freeze({ op: 'not', of: child });
    }

    case 'parent': {
      if (!hasOwn(value, 'match')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "match" on "parent" predicate at ${jsonPath}.`,
          `${jsonPath}.match`,
          ruleId
        );
        return null;
      }
      const matchPred = validatePredicate(
        ctx,
        value.match,
        `${jsonPath}.match`,
        depth + 1,
        complexity,
        ruleId
      );
      if (ctx.diagnostics.length !== diagBefore || !matchPred) return null;
      return Object.freeze({ op: 'parent', match: matchPred });
    }

    case 'ancestor': {
      if (!hasOwn(value, 'match')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "match" on "ancestor" predicate at ${jsonPath}.`,
          `${jsonPath}.match`,
          ruleId
        );
      }

      let maxHops: number | undefined;
      if (hasOwn(value, 'maxHops')) {
        if (typeof value.maxHops !== 'number') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Property "maxHops" at ${jsonPath}.maxHops must be an integer.`,
            `${jsonPath}.maxHops`,
            ruleId
          );
        } else if (!Number.isFinite(value.maxHops)) {
          addDiag(
            ctx,
            'KNOWLEDGE_NONFINITE_NUMBER',
            `Non-finite number at ${jsonPath}.maxHops.`,
            `${jsonPath}.maxHops`,
            ruleId
          );
        } else if (
          !Number.isInteger(value.maxHops) ||
          value.maxHops < 1 ||
          value.maxHops > ctx.limits.maxAncestorHops
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Property "maxHops" (${value.maxHops}) at ${jsonPath}.maxHops must be an integer in [1..${ctx.limits.maxAncestorHops}].`,
            `${jsonPath}.maxHops`,
            ruleId
          );
        } else {
          maxHops = value.maxHops;
        }
      }

      const matchPred = hasOwn(value, 'match')
        ? validatePredicate(
            ctx,
            value.match,
            `${jsonPath}.match`,
            depth + 1,
            complexity,
            ruleId
          )
        : null;

      if (ctx.diagnostics.length !== diagBefore || !matchPred) return null;
      return Object.freeze({
        op: 'ancestor',
        match: matchPred,
        ...(maxHops !== undefined ? { maxHops } : {}),
      });
    }

    case 'hasComment': {
      if (!hasOwn(value, 'position')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "position" on "hasComment" predicate at ${jsonPath}.`,
          `${jsonPath}.position`,
          ruleId
        );
      }

      let position: CommentPosition | null = null;
      if (hasOwn(value, 'position')) {
        if (
          typeof value.position !== 'string' ||
          !VALID_COMMENT_POSITIONS.has(value.position as CommentPosition)
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Property "position" at ${jsonPath}.position must be one of "inside", "leading", "trailing", "any".`,
            `${jsonPath}.position`,
            ruleId
          );
        } else {
          position = value.position as CommentPosition;
        }
      }

      let kind: CommentKindFilter | undefined;
      if (hasOwn(value, 'kind')) {
        if (
          typeof value.kind !== 'string' ||
          !VALID_COMMENT_KINDS.has(value.kind as CommentKindFilter)
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Property "kind" at ${jsonPath}.kind must be one of "line", "block", "any".`,
            `${jsonPath}.kind`,
            ruleId
          );
        } else {
          kind = value.kind as CommentKindFilter;
        }
      }

      let containsAny: readonly string[] | undefined;
      if (hasOwn(value, 'containsAny')) {
        const terms = validateStringArray(
          ctx,
          value.containsAny,
          1,
          ctx.limits.maxCommentTerms,
          ctx.limits.maxScalarStringLength,
          true,
          `${jsonPath}.containsAny`,
          ruleId
        );
        if (terms) containsAny = terms;
      }

      if (ctx.diagnostics.length !== diagBefore || !position) return null;
      return Object.freeze({
        op: 'hasComment',
        position,
        ...(kind !== undefined ? { kind } : {}),
        ...(containsAny !== undefined ? { containsAny } : {}),
      });
    }

    case 'binding': {
      if (!hasOwn(value, 'state')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "state" on "binding" predicate at ${jsonPath}.`,
          `${jsonPath}.state`,
          ruleId
        );
      }

      let state: BindingStateCheck | null = null;
      if (hasOwn(value, 'state')) {
        if (
          typeof value.state !== 'string' ||
          !VALID_BINDING_STATES.has(value.state as BindingStateCheck)
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Property "state" at ${jsonPath}.state must be one of "unused", "shadowed".`,
            `${jsonPath}.state`,
            ruleId
          );
        } else {
          state = value.state as BindingStateCheck;
        }
      }

      let kind: BindingKindFilter | undefined;
      if (hasOwn(value, 'kind')) {
        if (
          typeof value.kind !== 'string' ||
          !VALID_BINDING_KINDS.has(value.kind as BindingKindFilter)
        ) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Property "kind" at ${jsonPath}.kind must be one of "any", "variable", "parameter", "import", "function", "catch".`,
            `${jsonPath}.kind`,
            ruleId
          );
        } else {
          kind = value.kind as BindingKindFilter;
        }
      }

      let ignoreLeadingUnderscore: boolean | undefined;
      if (hasOwn(value, 'ignoreLeadingUnderscore')) {
        if (typeof value.ignoreLeadingUnderscore !== 'boolean') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Property "ignoreLeadingUnderscore" at ${jsonPath}.ignoreLeadingUnderscore must be a boolean.`,
            `${jsonPath}.ignoreLeadingUnderscore`,
            ruleId
          );
        } else {
          ignoreLeadingUnderscore = value.ignoreLeadingUnderscore;
        }
      }

      if (ctx.diagnostics.length !== diagBefore || !state) return null;
      return Object.freeze({
        op: 'binding',
        state,
        ...(kind !== undefined ? { kind } : {}),
        ...(ignoreLeadingUnderscore !== undefined ? { ignoreLeadingUnderscore } : {}),
      });
    }

    case 'capture': {
      if (!hasOwn(value, 'as')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "as" on "capture" predicate at ${jsonPath}.`,
          `${jsonPath}.as`,
          ruleId
        );
      }

      let asName: string | null = null;
      if (hasOwn(value, 'as')) {
        if (typeof value.as !== 'string') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Capture name at ${jsonPath}.as must be a string.`,
            `${jsonPath}.as`,
            ruleId
          );
        } else if (FORBIDDEN_PATH_SEGMENTS.has(value.as)) {
          addDiag(
            ctx,
            'KNOWLEDGE_FORBIDDEN_PATH',
            `Forbidden capture name "${value.as}" at ${jsonPath}.as.`,
            `${jsonPath}.as`,
            ruleId
          );
        } else if (!CAPTURE_NAME_PATTERN.test(value.as)) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Invalid capture name ${formatUntrustedValue(value.as)} at ${jsonPath}.as.`,
            `${jsonPath}.as`,
            ruleId
          );
        } else {
          complexity.captureNames.add(value.as);
          if (complexity.captureNames.size > ctx.limits.maxCapturesPerRule) {
            addDiag(
              ctx,
              'KNOWLEDGE_PREDICATE_COMPLEXITY_EXCEEDED',
              `Rule capture count exceeds maximum of ${ctx.limits.maxCapturesPerRule}.`,
              `${jsonPath}.as`,
              ruleId
            );
          } else {
            asName = value.as;
          }
        }
      }

      let unwrapParens: boolean | undefined;
      if (hasOwn(value, 'unwrapParens')) {
        if (typeof value.unwrapParens !== 'boolean') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Property "unwrapParens" at ${jsonPath}.unwrapParens must be a boolean.`,
            `${jsonPath}.unwrapParens`,
            ruleId
          );
        } else {
          unwrapParens = value.unwrapParens;
        }
      }

      let matchPred: RulePredicate | undefined;
      if (hasOwn(value, 'match')) {
        const m = validatePredicate(
          ctx,
          value.match,
          `${jsonPath}.match`,
          depth + 1,
          complexity,
          ruleId
        );
        if (m) matchPred = m;
      }

      if (ctx.diagnostics.length !== diagBefore || !asName) return null;
      return Object.freeze({
        op: 'capture',
        as: asName,
        ...(unwrapParens !== undefined ? { unwrapParens } : {}),
        ...(matchPred !== undefined ? { match: matchPred } : {}),
      });
    }

    case 'matchesCapture': {
      if (!hasOwn(value, 'name')) {
        addDiag(
          ctx,
          'KNOWLEDGE_MISSING_REQUIRED_PROPERTY',
          `Missing required property "name" on "matchesCapture" predicate at ${jsonPath}.`,
          `${jsonPath}.name`,
          ruleId
        );
      }

      let name: string | null = null;
      if (hasOwn(value, 'name')) {
        if (typeof value.name !== 'string') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Capture reference at ${jsonPath}.name must be a string.`,
            `${jsonPath}.name`,
            ruleId
          );
        } else if (FORBIDDEN_PATH_SEGMENTS.has(value.name)) {
          addDiag(
            ctx,
            'KNOWLEDGE_FORBIDDEN_PATH',
            `Forbidden capture name "${value.name}" at ${jsonPath}.name.`,
            `${jsonPath}.name`,
            ruleId
          );
        } else if (!CAPTURE_NAME_PATTERN.test(value.name)) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Invalid capture name ${formatUntrustedValue(value.name)} at ${jsonPath}.name.`,
            `${jsonPath}.name`,
            ruleId
          );
        } else {
          name = value.name;
        }
      }

      let unwrapParens: boolean | undefined;
      if (hasOwn(value, 'unwrapParens')) {
        if (typeof value.unwrapParens !== 'boolean') {
          addDiag(
            ctx,
            'KNOWLEDGE_SCHEMA_TYPE_ERROR',
            `Property "unwrapParens" at ${jsonPath}.unwrapParens must be a boolean.`,
            `${jsonPath}.unwrapParens`,
            ruleId
          );
        } else {
          unwrapParens = value.unwrapParens;
        }
      }

      if (ctx.diagnostics.length !== diagBefore || !name) return null;
      return Object.freeze({
        op: 'matchesCapture',
        name,
        ...(unwrapParens !== undefined ? { unwrapParens } : {}),
      });
    }

    default:
      return null;
  }
}

function validateNonEmptyString(
  ctx: ValidationContext,
  value: unknown,
  minLength: number,
  maxLength: number,
  jsonPath: string,
  ruleId?: string
): string | null {
  if (typeof value !== 'string') {
    addDiag(
      ctx,
      'KNOWLEDGE_SCHEMA_TYPE_ERROR',
      `Property at ${jsonPath} must be a string.`,
      jsonPath,
      ruleId
    );
    return null;
  }
  const codePointLen =
    value.length <= maxLength && value.length >= minLength
      ? value.length
      : countUnicodeCodePoints(value);
  if (codePointLen < minLength || codePointLen > maxLength) {
    addDiag(
      ctx,
      'KNOWLEDGE_INVALID_VALUE',
      `String at ${jsonPath} must have length ${minLength}..${maxLength} (got ${codePointLen}).`,
      jsonPath,
      ruleId
    );
    return null;
  }
  return value;
}

function validateStringArray(
  ctx: ValidationContext,
  value: unknown,
  minItems: number,
  maxItems: number,
  maxItemLength: number,
  unique: boolean,
  jsonPath: string,
  ruleId?: string
): readonly string[] | null {
  if (!Array.isArray(value)) {
    addDiag(
      ctx,
      'KNOWLEDGE_SCHEMA_TYPE_ERROR',
      `Property at ${jsonPath} must be an array of strings.`,
      jsonPath,
      ruleId
    );
    return null;
  }
  if (value.length < minItems || value.length > maxItems) {
    addDiag(
      ctx,
      'KNOWLEDGE_INVALID_VALUE',
      `Array at ${jsonPath} must contain ${minItems}..${maxItems} items (got ${value.length}).`,
      jsonPath,
      ruleId
    );
    return null;
  }

  const out: string[] = [];
  const seen = unique ? new Set<string>() : undefined;
  let valid = true;

  for (let i = 0; i < value.length; i++) {
    const itemPath = `${jsonPath}[${i}]`;
    const item = validateNonEmptyString(ctx, value[i], 1, maxItemLength, itemPath, ruleId);
    if (item === null) {
      valid = false;
      continue;
    }
    if (seen) {
      if (seen.has(item)) {
        addDiag(
          ctx,
          'KNOWLEDGE_DUPLICATE_ITEM',
          `Duplicate item "${item}" at ${itemPath}.`,
          itemPath,
          ruleId
        );
        valid = false;
        continue;
      }
      seen.add(item);
    }
    out.push(item);
  }

  return valid ? Object.freeze(out) : null;
}

function validateRule(
  ctx: ValidationContext,
  rawRule: unknown,
  index: number,
  seenRuleIds: Set<string>
): RuleDefinition | null {
  const jsonPath = `$.rules[${index}]`;
  if (!isPlainObject(rawRule)) {
    addDiag(
      ctx,
      'KNOWLEDGE_SCHEMA_TYPE_ERROR',
      `Rule entry at ${jsonPath} must be an object.`,
      jsonPath
    );
    return null;
  }

  const ruleIdHint = typeof rawRule.id === 'string' ? rawRule.id : undefined;
  const diagBefore = ctx.diagnostics.length;

  checkAllowedAndRequiredKeys(
    ctx,
    rawRule,
    RULE_REQUIRED_KEYS,
    RULE_ALLOWED_KEYS,
    jsonPath,
    ruleIdHint
  );

  let id: string | null = null;
  if (hasOwn(rawRule, 'id')) {
    if (typeof rawRule.id !== 'string') {
      addDiag(
        ctx,
        'KNOWLEDGE_SCHEMA_TYPE_ERROR',
        `Rule "id" at ${jsonPath}.id must be a string.`,
        `${jsonPath}.id`,
        ruleIdHint
      );
    } else if (!RULE_ID_PATTERN.test(rawRule.id)) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Invalid rule ID "${rawRule.id}" at ${jsonPath}.id.`,
        `${jsonPath}.id`,
        ruleIdHint
      );
    } else if (seenRuleIds.has(rawRule.id)) {
      addDiag(
        ctx,
        'KNOWLEDGE_DUPLICATE_RULE_ID',
        `Duplicate rule ID "${rawRule.id}" at ${jsonPath}.id.`,
        `${jsonPath}.id`,
        rawRule.id
      );
    } else {
      seenRuleIds.add(rawRule.id);
      id = rawRule.id;
    }
  }

  let name: string | null = null;
  if (hasOwn(rawRule, 'name')) {
    if (typeof rawRule.name !== 'string') {
      addDiag(
        ctx,
        'KNOWLEDGE_SCHEMA_TYPE_ERROR',
        `Rule "name" at ${jsonPath}.name must be a string.`,
        `${jsonPath}.name`,
        ruleIdHint
      );
    } else if (!RULE_NAME_PATTERN.test(rawRule.name)) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Invalid rule name "${rawRule.name}" at ${jsonPath}.name.`,
        `${jsonPath}.name`,
        ruleIdHint
      );
    } else {
      name = rawRule.name;
    }
  }

  let category: SlopCategory | null = null;
  if (hasOwn(rawRule, 'category')) {
    if (
      typeof rawRule.category !== 'string' ||
      !VALID_RULE_CATEGORIES.has(rawRule.category as SlopCategory)
    ) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Invalid category ${formatUntrustedValue(rawRule.category)} at ${jsonPath}.category.`,
        `${jsonPath}.category`,
        ruleIdHint
      );
    } else {
      category = rawRule.category as SlopCategory;
    }
  }

  let severity: SlopSeverity | null = null;
  if (hasOwn(rawRule, 'severity')) {
    if (
      typeof rawRule.severity !== 'string' ||
      !VALID_RULE_SEVERITIES.has(rawRule.severity as SlopSeverity)
    ) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Invalid severity ${formatUntrustedValue(rawRule.severity)} at ${jsonPath}.severity.`,
        `${jsonPath}.severity`,
        ruleIdHint
      );
    } else {
      severity = rawRule.severity as SlopSeverity;
    }
  }

  let languages: readonly RuleLanguage[] | null = null;
  if (hasOwn(rawRule, 'languages')) {
    if (!Array.isArray(rawRule.languages)) {
      addDiag(
        ctx,
        'KNOWLEDGE_SCHEMA_TYPE_ERROR',
        `Property "languages" at ${jsonPath}.languages must be an array.`,
        `${jsonPath}.languages`,
        ruleIdHint
      );
    } else if (rawRule.languages.length < 1 || rawRule.languages.length > 4) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Property "languages" at ${jsonPath}.languages must contain 1..4 items.`,
        `${jsonPath}.languages`,
        ruleIdHint
      );
    } else {
      const seenLangs = new Set<RuleLanguage>();
      const validLangs: RuleLanguage[] = [];
      let okLangs = true;
      for (let i = 0; i < rawRule.languages.length; i++) {
        const lang = rawRule.languages[i];
        const langPath = `${jsonPath}.languages[${i}]`;
        if (typeof lang !== 'string' || !VALID_RULE_LANGUAGES.has(lang as RuleLanguage)) {
          addDiag(
            ctx,
            'KNOWLEDGE_INVALID_VALUE',
            `Invalid language ${formatUntrustedValue(lang)} at ${langPath}.`,
            langPath,
            ruleIdHint
          );
          okLangs = false;
          continue;
        }
        const typedLang = lang as RuleLanguage;
        if (seenLangs.has(typedLang)) {
          addDiag(
            ctx,
            'KNOWLEDGE_DUPLICATE_ITEM',
            `Duplicate language "${typedLang}" at ${langPath}.`,
            langPath,
            ruleIdHint
          );
          okLangs = false;
          continue;
        }
        seenLangs.add(typedLang);
        validLangs.push(typedLang);
      }
      if (okLangs) {
        languages = Object.freeze(validLangs);
      }
    }
  }

  const entryKind = hasOwn(rawRule, 'entryKind')
    ? validateAstKind(ctx, rawRule.entryKind, `${jsonPath}.entryKind`, ruleIdHint)
    : null;

  let requiresValid = false;
  if (hasOwn(rawRule, 'requires')) {
    if (
      !Array.isArray(rawRule.requires) ||
      rawRule.requires.length !== 1 ||
      rawRule.requires[0] !== SUPPORTED_CAPABILITY
    ) {
      addDiag(
        ctx,
        'KNOWLEDGE_UNSUPPORTED_CAPABILITY',
        `Rule capability requirement at ${jsonPath}.requires must be ["${SUPPORTED_CAPABILITY}"].`,
        `${jsonPath}.requires`,
        ruleIdHint
      );
    } else {
      requiresValid = true;
    }
  }

  if (hasOwn(rawRule, 'status') && rawRule.status !== SUPPORTED_RULE_STATUS) {
    addDiag(
      ctx,
      'KNOWLEDGE_INVALID_STATUS',
      `Rule status at ${jsonPath}.status must be "${SUPPORTED_RULE_STATUS}".`,
      `${jsonPath}.status`,
      ruleIdHint
    );
  }

  if (hasOwn(rawRule, 'defaultEnabled') && rawRule.defaultEnabled !== false) {
    addDiag(
      ctx,
      'KNOWLEDGE_DEFAULT_ENABLED_NOT_ALLOWED',
      `Experimental rule at ${jsonPath}.defaultEnabled must have defaultEnabled=false.`,
      `${jsonPath}.defaultEnabled`,
      ruleIdHint
    );
  }

  let migration: RuleMigrationStatus | null = null;
  if (hasOwn(rawRule, 'migration')) {
    if (
      typeof rawRule.migration !== 'string' ||
      !VALID_MIGRATION_STATUSES.has(rawRule.migration as RuleMigrationStatus)
    ) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Invalid migration value ${formatUntrustedValue(rawRule.migration)} at ${jsonPath}.migration.`,
        `${jsonPath}.migration`,
        ruleIdHint
      );
    } else {
      migration = rawRule.migration as RuleMigrationStatus;
    }
  }

  const message = hasOwn(rawRule, 'message')
    ? validateNonEmptyString(ctx, rawRule.message, 1, 512, `${jsonPath}.message`, ruleIdHint)
    : null;
  const explanation = hasOwn(rawRule, 'explanation')
    ? validateNonEmptyString(
        ctx,
        rawRule.explanation,
        1,
        1500,
        `${jsonPath}.explanation`,
        ruleIdHint
      )
    : null;
  const remediationSuggestion = hasOwn(rawRule, 'remediationSuggestion')
    ? validateNonEmptyString(
        ctx,
        rawRule.remediationSuggestion,
        1,
        1500,
        `${jsonPath}.remediationSuggestion`,
        ruleIdHint
      )
    : null;

  const limitations = hasOwn(rawRule, 'limitations')
    ? validateStringArray(
        ctx,
        rawRule.limitations,
        1,
        ctx.limits.maxLimitationsPerRule,
        1000,
        false,
        `${jsonPath}.limitations`,
        ruleIdHint
      )
    : null;

  const references = hasOwn(rawRule, 'references')
    ? validateStringArray(
        ctx,
        rawRule.references,
        1,
        ctx.limits.maxReferencesPerRule,
        500,
        true,
        `${jsonPath}.references`,
        ruleIdHint
      )
    : null;

  if (hasOwn(rawRule, 'autofix') && rawRule.autofix !== false) {
    addDiag(
      ctx,
      'KNOWLEDGE_AUTOFIX_NOT_ALLOWED',
      `Autofix must be disabled (false) for experimental rules at ${jsonPath}.autofix.`,
      `${jsonPath}.autofix`,
      ruleIdHint
    );
  }

  let excludeDeclarationFiles: boolean | undefined;
  if (hasOwn(rawRule, 'excludeDeclarationFiles')) {
    if (typeof rawRule.excludeDeclarationFiles !== 'boolean') {
      addDiag(
        ctx,
        'KNOWLEDGE_SCHEMA_TYPE_ERROR',
        `Property "excludeDeclarationFiles" at ${jsonPath}.excludeDeclarationFiles must be a boolean.`,
        `${jsonPath}.excludeDeclarationFiles`,
        ruleIdHint
      );
    } else {
      excludeDeclarationFiles = rawRule.excludeDeclarationFiles;
    }
  }

  const complexity: PredicateComplexityState = { nodeCount: 0, captureNames: new Set() };
  const match = hasOwn(rawRule, 'match')
    ? validatePredicate(ctx, rawRule.match, `${jsonPath}.match`, 1, complexity, ruleIdHint)
    : null;

  if (
    ctx.diagnostics.length !== diagBefore ||
    !id ||
    !name ||
    !category ||
    !severity ||
    !languages ||
    !entryKind ||
    !requiresValid ||
    !migration ||
    !match ||
    !message ||
    !explanation ||
    !remediationSuggestion ||
    !limitations ||
    !references
  ) {
    return null;
  }

  return Object.freeze({
    id,
    name,
    category,
    severity,
    languages,
    entryKind,
    requires: Object.freeze([SUPPORTED_CAPABILITY] as [RuleCapability]),
    status: SUPPORTED_RULE_STATUS,
    defaultEnabled: false,
    migration,
    match,
    message,
    explanation,
    remediationSuggestion,
    limitations,
    references,
    autofix: false,
    ...(excludeDeclarationFiles !== undefined ? { excludeDeclarationFiles } : {}),
  });
}

/**
 * Validate an untrusted decoded JSON value against the v0.2 rule-pack schema and semantic/resource limits.
 *
 * Trust boundary: `input` is expected to be decoded JSON data (plain objects/arrays without cyclic references
 * or side-effectful/throwing getters). Untrusted JSON text or file paths must enter through `parseRulePackJson`
 * or `loadRulePack`. Rejects invalid packs atomically (never returns partially accepted rules).
 */
export function validateRulePack(
  input: unknown,
  options?: ValidateRulePackOptions
): ValidationResult<RulePack> {
  const limits = resolveValidationLimits(options?.limits);
  const rawSchemaVersion = isPlainObject(input) && hasOwn(input, 'schemaVersion')
    ? input.schemaVersion
    : undefined;
  const resolvedSchemaVersion: RulePackSchemaVersion =
    typeof rawSchemaVersion === 'string' &&
    SUPPORTED_SCHEMA_VERSIONS.has(rawSchemaVersion as RulePackSchemaVersion)
      ? (rawSchemaVersion as RulePackSchemaVersion)
      : '0.2.0';

  const ctx: ValidationContext = {
    limits,
    packPath: options?.packPath,
    schemaVersion: resolvedSchemaVersion,
    diagnostics: [],
    hasErrors: false,
  };

  if (!isPlainObject(input)) {
    addDiag(
      ctx,
      'KNOWLEDGE_SCHEMA_TYPE_ERROR',
      'Rule pack root must be a plain JSON object.',
      '$'
    );
    return { ok: false, pack: null, diagnostics: Object.freeze(ctx.diagnostics) };
  }

  checkAllowedAndRequiredKeys(ctx, input, ROOT_REQUIRED_KEYS, ROOT_ALLOWED_KEYS, '$');

  if (
    hasOwn(input, 'schemaVersion') &&
    (typeof input.schemaVersion !== 'string' ||
      !SUPPORTED_SCHEMA_VERSIONS.has(input.schemaVersion as RulePackSchemaVersion))
  ) {
    addDiag(
      ctx,
      'KNOWLEDGE_UNSUPPORTED_VERSION',
      `Unsupported schemaVersion ${formatUntrustedValue(input.schemaVersion)}; expected one of "0.2.0", "0.3.0".`,
      '$.schemaVersion'
    );
  }

  let packId: string | null = null;
  if (hasOwn(input, 'packId')) {
    if (typeof input.packId !== 'string') {
      addDiag(ctx, 'KNOWLEDGE_SCHEMA_TYPE_ERROR', 'packId must be a string.', '$.packId');
    } else if (!PACK_ID_PATTERN.test(input.packId)) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        `Invalid packId ${formatUntrustedValue(input.packId)} at $.packId.`,
        '$.packId'
      );
    } else {
      packId = input.packId;
    }
  }

  let resolvedPackVersion: RulePackSchemaVersion = resolvedSchemaVersion;
  if (hasOwn(input, 'packVersion')) {
    if (
      typeof input.packVersion !== 'string' ||
      !SUPPORTED_PACK_VERSIONS.has(input.packVersion as RulePackSchemaVersion)
    ) {
      addDiag(
        ctx,
        'KNOWLEDGE_UNSUPPORTED_VERSION',
        `Unsupported packVersion ${formatUntrustedValue(input.packVersion)}; expected one of "0.2.0", "0.3.0".`,
        '$.packVersion'
      );
    } else {
      resolvedPackVersion = input.packVersion as RulePackSchemaVersion;
    }
  }

  if (hasOwn(input, 'astDialect') && input.astDialect !== SUPPORTED_AST_DIALECT) {
    addDiag(
      ctx,
      'KNOWLEDGE_UNSUPPORTED_DIALECT',
      `Unsupported astDialect ${formatUntrustedValue(input.astDialect)}; expected "${SUPPORTED_AST_DIALECT}".`,
      '$.astDialect'
    );
  }

  if (hasOwn(input, 'activation') && input.activation !== SUPPORTED_ACTIVATION_MODE) {
    addDiag(
      ctx,
      'KNOWLEDGE_UNSUPPORTED_ACTIVATION',
      `Unsupported activation ${formatUntrustedValue(input.activation)}; expected "${SUPPORTED_ACTIVATION_MODE}".`,
      '$.activation'
    );
  }

  const validatedRules: RuleDefinition[] = [];
  if (hasOwn(input, 'rules')) {
    if (!Array.isArray(input.rules)) {
      addDiag(ctx, 'KNOWLEDGE_SCHEMA_TYPE_ERROR', 'Property "rules" must be an array.', '$.rules');
    } else if (input.rules.length === 0) {
      addDiag(
        ctx,
        'KNOWLEDGE_INVALID_VALUE',
        'Rule pack "rules" array must contain at least 1 rule.',
        '$.rules'
      );
    } else if (input.rules.length > limits.maxRulesPerPack) {
      addDiag(
        ctx,
        'KNOWLEDGE_RULE_COUNT_EXCEEDED',
        `Rule pack contains ${input.rules.length} rules, exceeding limit of ${limits.maxRulesPerPack}.`,
        '$.rules'
      );
    } else {
      const seenRuleIds = new Set<string>();
      for (let i = 0; i < input.rules.length; i++) {
        const validatedRule = validateRule(ctx, input.rules[i], i, seenRuleIds);
        if (validatedRule) {
          validatedRules.push(validatedRule);
        }
      }
    }
  }

  if (ctx.hasErrors || ctx.diagnostics.length > 0 || !packId) {
    return {
      ok: false,
      pack: null,
      diagnostics: Object.freeze(ctx.diagnostics),
    };
  }

  const frozenPack: RulePack = Object.freeze({
    schemaVersion: resolvedSchemaVersion,
    packId,
    packVersion: resolvedPackVersion,
    astDialect: SUPPORTED_AST_DIALECT,
    activation: SUPPORTED_ACTIVATION_MODE,
    rules: Object.freeze(validatedRules),
  });

  return {
    ok: true,
    pack: frozenPack,
    diagnostics: Object.freeze([]),
  };
}
