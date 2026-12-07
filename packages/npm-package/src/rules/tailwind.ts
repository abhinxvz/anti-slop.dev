import type { Module } from '@swc/core';
import type { SlopIssue } from '@anti-slop/shared';
import {
  visitAst,
  offsetToLineColumn,
  trySwcSpanToCharRange,
  type LineMap,
} from '../ast/visitor';
import type { SlopRule } from './index';
import { randomUUID } from 'node:crypto';

/**
 * Mutually exclusive Tailwind CSS utility groups.
 * Utilities sharing a group conflict when present on the same element (without distinct responsive/state prefixes).
 */
const TAILWIND_CONFLICT_GROUPS: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'display',
    regex: /^(block|inline-block|inline|flex|inline-flex|grid|inline-grid|table|hidden)$/,
  },
  {
    label: 'position',
    regex: /^(static|fixed|absolute|relative|sticky)$/,
  },
  {
    label: 'text-align',
    regex: /^text-(left|center|right|justify|start|end)$/,
  },
  {
    label: 'justify-content',
    regex: /^justify-(normal|start|end|center|between|around|evenly|stretch)$/,
  },
  {
    label: 'align-items',
    regex: /^items-(start|end|center|baseline|stretch)$/,
  },
  {
    label: 'flex-direction',
    regex: /^flex-(row|row-reverse|col|col-reverse)$/,
  },
  {
    label: 'overflow',
    regex: /^overflow-(auto|hidden|clip|visible|scroll)$/,
  },
  {
    label: 'padding-all',
    regex: /^p-(\d+(\.\d+)?|px|auto)$/,
  },
  {
    label: 'margin-all',
    regex: /^m-(\d+(\.\d+)?|px|auto)$/,
  },
  {
    label: 'width',
    regex: /^w-(\d+(\.\d+)?|full|screen|auto|min|max|fit|\d+\/\d+)$/,
  },
  {
    label: 'height',
    regex: /^h-(\d+(\.\d+)?|full|screen|auto|min|max|fit)$/,
  },
];

function splitVariantPrefix(token: string): { prefix: string; utility: string } {
  const lastColon = token.lastIndexOf(':');
  if (lastColon === -1) {
    return { prefix: '', utility: token };
  }
  return {
    prefix: token.slice(0, lastColon + 1),
    utility: token.slice(lastColon + 1),
  };
}

/**
 * Extract static className string literals from JSX attributes (`className="..."` or `className={'...'}`).
 */
function findJsxClassAttributes(
  ast: Module
): Array<{ rawValue: string; valueNode: any; attrNode: any; isStringLiteral: boolean }> {
  const matches: Array<{
    rawValue: string;
    valueNode: any;
    attrNode: any;
    isStringLiteral: boolean;
  }> = [];

  visitAst(ast, (node) => {
    if (node.type !== 'JSXAttribute' || !node.value) return;
    const attrName =
      node.name?.type === 'Identifier'
        ? node.name.value
        : node.name?.name?.value;

    if (attrName !== 'className' && attrName !== 'class') return;

    if (node.value.type === 'StringLiteral' && typeof node.value.value === 'string') {
      matches.push({
        rawValue: node.value.value,
        valueNode: node.value,
        attrNode: node,
        isStringLiteral: true,
      });
    } else if (
      node.value.type === 'JSXExpressionContainer' &&
      node.value.expression?.type === 'StringLiteral'
    ) {
      matches.push({
        rawValue: node.value.expression.value,
        valueNode: node.value.expression,
        attrNode: node,
        isStringLiteral: true,
      });
    }
  });

  return matches;
}

/**
 * TAILWIND-001: Detect conflicting Tailwind CSS utility classes in JSX className attributes.
 */
const conflictingTailwindRule: SlopRule = {
  id: 'TAILWIND-001',
  category: 'tailwind-css',
  severity: 'warning',
  description: 'Detect conflicting Tailwind CSS utility classes on the same JSX element',

  check(ast: Module, _source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    if (!/\.[jt]sx$/i.test(filePath)) return [];

    const issues: SlopIssue[] = [];
    const attrs = findJsxClassAttributes(ast);

    for (const attr of attrs) {
      const tokens = attr.rawValue.trim().split(/\s+/).filter(Boolean);
      const seenByGroup = new Map<string, string>();

      for (const token of tokens) {
        const { prefix, utility } = splitVariantPrefix(token);
        for (const group of TAILWIND_CONFLICT_GROUPS) {
          if (group.regex.test(utility)) {
            const key = `${prefix}${group.label}`;
            const previous = seenByGroup.get(key);
            if (previous && previous !== token) {
              const loc = offsetToLineColumn(lineMap, attr.attrNode.span.start);
              const endLoc = offsetToLineColumn(lineMap, attr.attrNode.span.end);
              issues.push({
                id: randomUUID(),
                ruleId: 'TAILWIND-001',
                category: 'tailwind-css',
                severity: 'warning',
                source: 'ast',
                message: `Conflicting Tailwind ${group.label} classes: "${previous}" and "${token}"`,
                explanation:
                  'AI UI generation frequently appends new Tailwind classes without removing earlier conflicting utilities in the same CSS property group.',
                location: {
                  file: filePath,
                  line: loc.line,
                  column: loc.column,
                  endLine: endLoc.line,
                  endColumn: endLoc.column,
                },
                remediationSuggestion: `Keep only the intended ${group.label} utility ("${previous}" or "${token}").`,
              });
            } else {
              seenByGroup.set(key, token);
            }
            break;
          }
        }
      }
    }

    return issues;
  },
};

/**
 * TAILWIND-002: Detect duplicate Tailwind CSS utility classes and provide deterministic deduplication.
 */
const duplicateTailwindRule: SlopRule = {
  id: 'TAILWIND-002',
  category: 'tailwind-css',
  severity: 'info',
  description: 'Detect duplicate Tailwind CSS classes in JSX className attributes',

  check(ast: Module, source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    if (!/\.[jt]sx$/i.test(filePath)) return [];

    const issues: SlopIssue[] = [];
    const attrs = findJsxClassAttributes(ast);

    for (const attr of attrs) {
      const tokens = attr.rawValue.trim().split(/\s+/).filter(Boolean);
      const unique: string[] = [];
      const seen = new Set<string>();
      const duplicates: string[] = [];

      for (const token of tokens) {
        if (seen.has(token)) {
          duplicates.push(token);
        } else {
          seen.add(token);
          unique.push(token);
        }
      }

      if (duplicates.length > 0) {
        const loc = offsetToLineColumn(lineMap, attr.attrNode.span.start);
        const endLoc = offsetToLineColumn(lineMap, attr.attrNode.span.end);
        const valueRange = trySwcSpanToCharRange(lineMap, attr.valueNode.span);
        const rawLiteral = valueRange ? source.slice(valueRange.start, valueRange.end) : '';
        const quote = rawLiteral.startsWith("'") ? "'" : '"';

        issues.push({
          id: randomUUID(),
          ruleId: 'TAILWIND-002',
          category: 'tailwind-css',
          severity: 'info',
          source: 'ast',
          message: `Duplicate Tailwind class(es): ${Array.from(new Set(duplicates)).join(', ')}`,
          explanation:
            'Repeated utility classes bloat JSX markup and indicate rushed AI edits.',
          location: {
            file: filePath,
            line: loc.line,
            column: loc.column,
            endLine: endLoc.line,
            endColumn: endLoc.column,
          },
          remediationSuggestion: 'Remove duplicate class names.',
          ...(attr.isStringLiteral && valueRange
            ? {
                fix: {
                  start: valueRange.start,
                  end: valueRange.end,
                  replacement: `${quote}${unique.join(' ')}${quote}`,
                  title: 'Deduplicate Tailwind classes',
                },
              }
            : {}),
        });
      }
    }

    return issues;
  },
};

export const tailwindRules: SlopRule[] = [conflictingTailwindRule, duplicateTailwindRule];
