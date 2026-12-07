import type { RuleDefinition, RuleLanguage, RulePack } from './types';

/**
 * Explicit allowlist of declarative rules enabled in normal CLI scans.
 * Excludes binding, shadowing, broad type-style, and legacy debugger rules.
 */
export const DEFAULT_PRODUCTION_DECLARATIVE_RULE_IDS: ReadonlySet<string> = new Set([
  'LOGIC-001',
  'LOGIC-002',
  'LOGIC-007',
  'LOGIC-008',
  'LOGIC-009',
  'LOGIC-010',
  'LOGIC-013',
  'LOGIC-017',
  'LOGIC-018',
  'LOGIC-022',
  'LOGIC-023',
  'LOGIC-024',
  'LOGIC-025',
  'REACT-005',
  'REACT-009',
  'REACT-010',
]);

/**
 * Legacy rules replaced by their declarative equivalents in `contextual-kb004.json`.
 * Excluded from legacy `executeRules()` inside `analyzeSource()` to prevent duplicate
 * findings while retaining legacy `REACT-001` for library backward compatibility.
 */
export const DEFAULT_LIBRARY_REPLACED_LEGACY_RULE_IDS: ReadonlySet<string> = new Set([
  'LOGIC-001',
  'LOGIC-002',
]);

/**
 * Legacy rules excluded during normal CLI scans because they are replaced
 * by declarative equivalents (LOGIC-001, LOGIC-002) or excluded as noisy (REACT-001).
 */
export const DEFAULT_CLI_EXCLUDED_LEGACY_RULE_IDS: ReadonlySet<string> = new Set([
  'LOGIC-001',
  'LOGIC-002',
  'REACT-001',
]);

/**
 * Return a frozen RulePack restricted to (or excluding) rules in `ruleIds`.
 */
export function selectRulePackRules(
  pack: RulePack,
  ruleIds: ReadonlySet<string>,
  mode: 'include' | 'exclude'
): RulePack {
  const selected = pack.rules.filter((rule) =>
    mode === 'include' ? ruleIds.has(rule.id) : !ruleIds.has(rule.id)
  );
  return Object.freeze({
    ...pack,
    rules: Object.freeze(selected),
  });
}

const EXTENSION_TO_LANGUAGE: ReadonlyMap<string, RuleLanguage> = new Map([
  ['.js', 'js'],
  ['.mjs', 'js'],
  ['.cjs', 'js'],
  ['.jsx', 'jsx'],
  ['.ts', 'ts'],
  ['.mts', 'ts'],
  ['.cts', 'ts'],
  ['.tsx', 'tsx'],
]);

/**
 * Map a file path to its declarative rule language tag using case-insensitive suffix matching.
 * Returns `null` for unsupported file extensions.
 */
export function resolveRuleLanguage(filePath: string): RuleLanguage | null {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return null;
  }

  const normalized = filePath.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const baseName = slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1);
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx <= 0) {
    return null;
  }

  const ext = baseName.slice(dotIdx).toLowerCase();
  return EXTENSION_TO_LANGUAGE.get(ext) ?? null;
}

/**
 * Determine whether a file path is a TypeScript declaration file (`.d.ts`, `.d.mts`, `.d.cts`),
 * matched case-insensitively.
 */
export function isDeclarationFile(filePath: string): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return false;
  }
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith('.d.ts') ||
    lower.endsWith('.d.mts') ||
    lower.endsWith('.d.cts')
  );
}

/**
 * Determine whether a declarative rule is eligible to run against `filePath`.
 */
export function isRuleEligibleForFile(
  rule: RuleDefinition,
  filePath: string,
  resolvedLanguage?: RuleLanguage | null
): boolean {
  const lang = resolvedLanguage !== undefined ? resolvedLanguage : resolveRuleLanguage(filePath);
  if (!lang) {
    return false;
  }
  if (!rule.languages.includes(lang)) {
    return false;
  }
  if (rule.excludeDeclarationFiles === true && isDeclarationFile(filePath)) {
    return false;
  }
  return true;
}

/**
 * Determine whether any declarative rule in a rule set is eligible to evaluate `filePath`.
 */
export function hasAnyEligibleRule(
  rules: readonly RuleDefinition[],
  filePath: string
): boolean {
  const lang = resolveRuleLanguage(filePath);
  if (!lang) {
    return false;
  }
  for (let i = 0; i < rules.length; i++) {
    if (isRuleEligibleForFile(rules[i], filePath, lang)) {
      return true;
    }
  }
  return false;
}
