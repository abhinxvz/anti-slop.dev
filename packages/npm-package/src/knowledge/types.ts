import type { SlopCategory, SlopSeverity } from '@anti-slop/shared';

export type ScalarValue = string | number | boolean | null;

export type RuleLanguage = 'js' | 'jsx' | 'ts' | 'tsx';

export type RuleCapability = 'ast';

export type RuleMigrationStatus = 'existing-parity-candidate' | 'new-proposed';

export type RuleStatus = 'experimental';

export type RuleActivationMode = 'shadow-only';

export type AstDialect = 'swc-core-1.x-raw';

export type RulePackSchemaVersion = '0.2.0' | '0.3.0';

export type CommentPosition = 'inside' | 'leading' | 'trailing' | 'any';

export type CommentKindFilter = 'line' | 'block' | 'any';

export type BindingKindFilter =
  | 'any'
  | 'variable'
  | 'parameter'
  | 'import'
  | 'function'
  | 'catch';

export type BindingStateCheck = 'unused' | 'shadowed';

export type ProjectionNormalization = 'typed' | 'property-string';

export type CountComparison = 'eq' | 'gte' | 'lte';

export interface ProjectionPart {
  readonly path: readonly string[];
  readonly unwrapParens?: boolean;
  readonly normalize: ProjectionNormalization;
}

export interface DuplicateProjection {
  readonly where?: RulePredicate;
  readonly parts: readonly ProjectionPart[];
}

export interface KindPredicate {
  readonly op: 'kind';
  readonly is: string;
}

export interface EqPredicate {
  readonly op: 'eq';
  readonly value: ScalarValue;
}

export interface NeqPredicate {
  readonly op: 'neq';
  readonly value: ScalarValue;
}

export interface AllPredicate {
  readonly op: 'all';
  readonly of: readonly RulePredicate[];
}

export interface AnyPredicate {
  readonly op: 'any';
  readonly of: readonly RulePredicate[];
}

export interface AtPredicate {
  readonly op: 'at';
  readonly path: readonly string[];
  readonly unwrapParens?: boolean;
  readonly match: RulePredicate;
}

export interface CountPredicate {
  readonly op: 'count';
  readonly path: readonly string[];
  readonly where?: RulePredicate;
  readonly compare: CountComparison;
  readonly value: number;
}

export interface DuplicatesPredicate {
  readonly op: 'duplicates';
  readonly path: readonly string[];
  readonly where?: RulePredicate;
  readonly projections: readonly DuplicateProjection[];
}

export interface NotPredicate {
  readonly op: 'not';
  readonly of: RulePredicate;
}

export interface ParentPredicate {
  readonly op: 'parent';
  readonly match: RulePredicate;
}

export interface AncestorPredicate {
  readonly op: 'ancestor';
  readonly match: RulePredicate;
  readonly maxHops?: number;
}

export interface HasCommentPredicate {
  readonly op: 'hasComment';
  readonly position: CommentPosition;
  readonly kind?: CommentKindFilter;
  readonly containsAny?: readonly string[];
}

export interface BindingPredicate {
  readonly op: 'binding';
  readonly state: BindingStateCheck;
  readonly kind?: BindingKindFilter;
  readonly ignoreLeadingUnderscore?: boolean;
}

export interface CapturePredicate {
  readonly op: 'capture';
  readonly as: string;
  readonly match?: RulePredicate;
  readonly unwrapParens?: boolean;
}

export interface MatchesCapturePredicate {
  readonly op: 'matchesCapture';
  readonly name: string;
  readonly unwrapParens?: boolean;
}

export type RulePredicate =
  | KindPredicate
  | EqPredicate
  | NeqPredicate
  | AllPredicate
  | AnyPredicate
  | AtPredicate
  | CountPredicate
  | DuplicatesPredicate
  | NotPredicate
  | ParentPredicate
  | AncestorPredicate
  | HasCommentPredicate
  | BindingPredicate
  | CapturePredicate
  | MatchesCapturePredicate;

export interface RuleDefinition {
  readonly id: string;
  readonly name: string;
  readonly category: SlopCategory;
  readonly severity: SlopSeverity;
  readonly languages: readonly RuleLanguage[];
  readonly entryKind: string;
  readonly requires: readonly [RuleCapability];
  readonly status: RuleStatus;
  readonly defaultEnabled: false;
  readonly migration: RuleMigrationStatus;
  readonly match: RulePredicate;
  readonly message: string;
  readonly explanation: string;
  readonly remediationSuggestion: string;
  readonly limitations: readonly string[];
  readonly references: readonly string[];
  readonly autofix: false;
  readonly excludeDeclarationFiles?: boolean;
}

export interface RulePack {
  readonly schemaVersion: RulePackSchemaVersion;
  readonly packId: string;
  readonly packVersion: RulePackSchemaVersion;
  readonly astDialect: AstDialect;
  readonly activation: RuleActivationMode;
  readonly rules: readonly RuleDefinition[];
}

export interface ValidationLimits {
  readonly maxPackBytes: number;
  readonly maxJsonNestingDepth: number;
  readonly maxRulesPerPack: number;
  readonly maxPredicateDepth: number;
  readonly maxPredicateNodesPerRule: number;
  readonly maxPathDepth: number;
  readonly maxBooleanGroupSize: number;
  readonly maxDuplicateProjections: number;
  readonly maxPartsPerProjection: number;
  readonly maxCountValue: number;
  readonly maxScalarStringLength: number;
  readonly maxEntryKindLength: number;
  readonly maxPathSegmentLength: number;
  readonly maxLimitationsPerRule: number;
  readonly maxReferencesPerRule: number;
  readonly maxAncestorHops: number;
  readonly maxCapturesPerRule: number;
  readonly maxCommentTerms: number;
}

export type RuleDiagnosticCode =
  | 'KNOWLEDGE_FILE_NOT_FOUND'
  | 'KNOWLEDGE_FILE_UNREADABLE'
  | 'KNOWLEDGE_PACK_TOO_LARGE'
  | 'KNOWLEDGE_INVALID_UTF8'
  | 'KNOWLEDGE_INVALID_JSON'
  | 'KNOWLEDGE_JSON_DEPTH_EXCEEDED'
  | 'KNOWLEDGE_DUPLICATE_JSON_KEY'
  | 'KNOWLEDGE_NONFINITE_NUMBER'
  | 'KNOWLEDGE_SCHEMA_TYPE_ERROR'
  | 'KNOWLEDGE_MISSING_REQUIRED_PROPERTY'
  | 'KNOWLEDGE_UNKNOWN_PROPERTY'
  | 'KNOWLEDGE_UNSUPPORTED_VERSION'
  | 'KNOWLEDGE_UNSUPPORTED_DIALECT'
  | 'KNOWLEDGE_UNSUPPORTED_ACTIVATION'
  | 'KNOWLEDGE_UNSUPPORTED_CAPABILITY'
  | 'KNOWLEDGE_AUTOFIX_NOT_ALLOWED'
  | 'KNOWLEDGE_DEFAULT_ENABLED_NOT_ALLOWED'
  | 'KNOWLEDGE_INVALID_STATUS'
  | 'KNOWLEDGE_INVALID_VALUE'
  | 'KNOWLEDGE_DUPLICATE_RULE_ID'
  | 'KNOWLEDGE_DUPLICATE_ITEM'
  | 'KNOWLEDGE_UNKNOWN_OPERATOR'
  | 'KNOWLEDGE_INVALID_AST_KIND'
  | 'KNOWLEDGE_FORBIDDEN_PATH'
  | 'KNOWLEDGE_PATH_DEPTH_EXCEEDED'
  | 'KNOWLEDGE_INVALID_PROJECTION'
  | 'KNOWLEDGE_PREDICATE_DEPTH_EXCEEDED'
  | 'KNOWLEDGE_PREDICATE_COMPLEXITY_EXCEEDED'
  | 'KNOWLEDGE_GROUP_SIZE_EXCEEDED'
  | 'KNOWLEDGE_RULE_COUNT_EXCEEDED';

export interface RuleDiagnostic {
  readonly code: RuleDiagnosticCode;
  readonly message: string;
  readonly path: string;
  readonly ruleId?: string;
  readonly packPath?: string;
}

export type ValidationResult<T = RulePack> =
  | {
      readonly ok: true;
      readonly pack: T;
      readonly diagnostics: readonly [];
    }
  | {
      readonly ok: false;
      readonly pack: null;
      readonly diagnostics: readonly RuleDiagnostic[];
    };

export type JsonParseResult =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly diagnostics: readonly [];
    }
  | {
      readonly ok: false;
      readonly value: null;
      readonly diagnostics: readonly RuleDiagnostic[];
    };
