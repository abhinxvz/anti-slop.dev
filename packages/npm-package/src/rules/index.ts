import type { Module } from '@swc/core';
import type { SlopIssue } from '@anti-slop/shared';
import { LineMap } from '../ast/visitor';

import { artifactRules } from './artifact.js';
import { logicRules } from './logic.js';
import { reactRules } from './react.js';
import { securityRules } from './security.js';
import { tailwindRules } from './tailwind.js';

/**
 * A heuristic rule that inspects an AST and produces SlopIssue findings.
 */
export interface SlopRule {
  /** Stable rule identifier, e.g. 'ARTIFACT-001' */
  id: string;
  /** Slop taxonomy category */
  category: SlopIssue['category'];
  /** Default severity for issues from this rule */
  severity: SlopIssue['severity'];
  /** Human-readable rule description */
  description: string;
  /**
   * Run this rule against a parsed AST.
   */
  check(ast: Module, source: string, filePath: string, lineMap: LineMap): SlopIssue[];
}

/**
 * The global registry of all active heuristic rules.
 */
export const ruleRegistry: SlopRule[] = [
  ...artifactRules,
  ...logicRules,
  ...securityRules,
  ...reactRules,
  ...tailwindRules,
];

export interface ExecuteRulesOptions {
  readonly excludedRuleIds?: ReadonlySet<string>;
}

/**
 * Execute all registered rules against an AST and return merged issues.
 * Respects inline `// antislop-ignore` or `// antislop-ignore RULE-ID` suppressions
 * on the flagged line or the line immediately preceding it.
 */
export function executeRules(
  ast: Module,
  source: string,
  filePath: string,
  lineMap: LineMap,
  options?: ExecuteRulesOptions
): SlopIssue[] {
  const issues: SlopIssue[] = [];
  const excluded = options?.excludedRuleIds;
  const lines = source.split('\n');

  const isSuppressed = (issue: SlopIssue): boolean => {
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
  };

  for (const rule of ruleRegistry) {
    if (excluded?.has(rule.id)) {
      continue;
    }
    try {
      const ruleIssues = rule.check(ast, source, filePath, lineMap);
      for (const issue of ruleIssues) {
        if (!isSuppressed(issue)) {
          issues.push(issue);
        }
      }
    } catch {
      // Swallow rule-level errors to avoid blocking the entire scan
    }
  }

  return issues;
}
