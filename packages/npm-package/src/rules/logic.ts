import type { Module } from '@swc/core';
import type { SlopIssue } from '@anti-slop/shared';
import {
  visitAst,
  offsetToLineColumn,
  tryGetStatementRemovalRange,
  type LineMap,
} from '../ast/visitor';
import type { SlopRule } from './index';
import { randomUUID } from 'node:crypto';

/**
 * Compute cyclomatic complexity of a function body AST subtree.
 */
export function computeCyclomaticComplexity(fnNode: any): number {
  let complexity = 1;
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    switch (node.type) {
      case 'IfStatement':
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ConditionalExpression':
      case 'CatchClause':
        complexity++;
        break;
      case 'SwitchCase':
        if (node.test) complexity++;
        break;
      case 'BinaryExpression':
        if (node.operator === '&&' || node.operator === '||' || node.operator === '??') {
          complexity++;
        }
        break;
    }
    for (const key of Object.keys(node)) {
      if (key === 'span' || key === 'type') continue;
      // Do not inflate outer function complexity with nested function declarations
      if (
        node !== fnNode &&
        (node.type === 'FunctionDeclaration' ||
          node.type === 'FunctionExpression' ||
          node.type === 'ArrowFunctionExpression')
      ) {
        continue;
      }
      walk(node[key]);
    }
  };
  walk(fnNode.body ?? fnNode);
  return complexity;
}

/**
 * Extract significant lowercase tokens for narrator-comment detection.
 */
function tokenizeWords(text: string): string[] {
  const stopWords = new Set([
    'the', 'a', 'an', 'to', 'for', 'of', 'in', 'on', 'with', 'and', 'or', 'is', 'are',
    'this', 'that', 'const', 'let', 'var', 'return', 'if', 'else', 'new', 'async', 'await',
    'function', 'export', 'import', 'from', 'true', 'false', 'null', 'undefined',
  ]);
  // Split camelCase and punctuation
  const expanded = text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return expanded
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !stopWords.has(w));
}

/**
 * LOGIC-001: Detect nested ternary expressions.
 */
const nestedTernaryRule: SlopRule = {
  id: 'LOGIC-001',
  category: 'logic',
  severity: 'warning',
  description: 'Detect nested ternary expressions',

  check(ast: Module, _source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];
    const flaggedSpans = new Set<number>();

    visitAst(ast, (node) => {
      if (node.type === 'ConditionalExpression') {
        const unwrap = (expr: any): any => {
          if (expr && expr.type === 'ParenthesisExpression') {
            return unwrap(expr.expression);
          }
          return expr;
        };

        const consequent = unwrap(node.consequent);
        const alternate = unwrap(node.alternate);

        const hasNestedConsequent = consequent?.type === 'ConditionalExpression';
        const hasNestedAlternate = alternate?.type === 'ConditionalExpression';

        if ((hasNestedConsequent || hasNestedAlternate) && !flaggedSpans.has(node.span.start)) {
          flaggedSpans.add(node.span.start);
          const loc = offsetToLineColumn(lineMap, node.span.start);
          const endLoc = offsetToLineColumn(lineMap, node.span.end);

          issues.push({
            id: randomUUID(),
            ruleId: 'LOGIC-001',
            category: 'logic',
            severity: 'warning',
            source: 'ast',
            message: 'Nested ternary expression detected',
            explanation:
              'Nested ternary expressions reduce readability and are a common pattern in AI-generated code. Consider refactoring to if/else statements or a lookup map.',
            location: {
              file: filePath,
              line: loc.line,
              column: loc.column,
              endLine: endLoc.line,
              endColumn: endLoc.column,
            },
            remediationSuggestion:
              'Refactor nested ternary into if/else statements or extract into a named helper function.',
          });
        }
      }
    });

    return issues;
  },
};

/**
 * LOGIC-002: Detect empty catch blocks.
 */
const emptyCatchRule: SlopRule = {
  id: 'LOGIC-002',
  category: 'logic',
  severity: 'warning',
  description: 'Detect empty catch blocks',

  check(ast: Module, _source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];

    visitAst(ast, (node) => {
      if (node.type === 'CatchClause') {
        const body = node.body;
        if (body && body.type === 'BlockStatement' && (!body.stmts || body.stmts.length === 0)) {
          const loc = offsetToLineColumn(lineMap, node.span.start);
          const endLoc = offsetToLineColumn(lineMap, node.span.end);

          issues.push({
            id: randomUUID(),
            ruleId: 'LOGIC-002',
            category: 'logic',
            severity: 'warning',
            source: 'ast',
            message: 'Empty catch block silently swallows errors',
            explanation:
              'Empty catch blocks hide errors and make debugging difficult. AI-generated code often includes catch blocks that do nothing, leading to silent failures.',
            location: {
              file: filePath,
              line: loc.line,
              column: loc.column,
              endLine: endLoc.line,
              endColumn: endLoc.column,
            },
            remediationSuggestion:
              'Add error handling logic, re-throw the error, or add a comment explaining why the error is intentionally ignored.',
          });
        }
      }
    });

    return issues;
  },
};

/**
 * LOGIC-003: Detect unreachable statements after return/throw/break/continue.
 */
const unreachableCodeRule: SlopRule = {
  id: 'LOGIC-003',
  category: 'logic',
  severity: 'warning',
  description: 'Detect unreachable code after return, throw, break, or continue',

  check(ast: Module, _source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];
    const terminatingTypes = new Set([
      'ReturnStatement',
      'ThrowStatement',
      'BreakStatement',
      'ContinueStatement',
    ]);

    visitAst(ast, (node) => {
      if (
        (node.type !== 'BlockStatement' && node.type !== 'FunctionBody') ||
        !Array.isArray(node.stmts)
      ) {
        return;
      }

      let terminated = false;
      for (const stmt of node.stmts) {
        if (terminated) {
          // Skip hoisted FunctionDeclaration (valid JS/TS hoisting)
          if (stmt.type === 'FunctionDeclaration') continue;

          const loc = offsetToLineColumn(lineMap, stmt.span.start);
          const endLoc = offsetToLineColumn(lineMap, stmt.span.end);
          const fixSpan = tryGetStatementRemovalRange(lineMap, stmt.span);

          issues.push({
            id: randomUUID(),
            ruleId: 'LOGIC-003',
            category: 'logic',
            severity: 'warning',
            source: 'ast',
            message: 'Unreachable statement detected after control-flow termination',
            explanation:
              'Code following return, throw, break, or continue in the same block never executes and is often dead code left behind after AI edits.',
            location: {
              file: filePath,
              line: loc.line,
              column: loc.column,
              endLine: endLoc.line,
              endColumn: endLoc.column,
            },
            remediationSuggestion: 'Remove the unreachable statement.',
            ...(fixSpan
              ? {
                  fix: {
                    start: fixSpan.start,
                    end: fixSpan.end,
                    replacement: '',
                    title: 'Remove unreachable code',
                  },
                }
              : {}),
          });
          break;
        }
        if (terminatingTypes.has(stmt.type)) {
          terminated = true;
        }
      }
    });

    return issues;
  },
};

/**
 * LOGIC-004: Detect overly complex / "god" functions using deterministic cyclomatic complexity & line length.
 */
const godFunctionRule: SlopRule = {
  id: 'LOGIC-004',
  category: 'logic',
  severity: 'warning',
  description: 'Detect functions with excessive cyclomatic complexity or line count',

  check(ast: Module, _source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];
    const MAX_COMPLEXITY = 15;
    const MAX_LINES = 80;

    visitAst(ast, (node, parent) => {
      const isFunc =
        node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression' ||
        node.type === 'ClassMethod';

      if (
        !isFunc ||
        !node.body ||
        (node.body.type !== 'BlockStatement' && node.body.type !== 'FunctionBody')
      ) {
        return;
      }

      const startLoc = offsetToLineColumn(lineMap, node.span.start);
      const endLoc = offsetToLineColumn(lineMap, node.span.end);
      const lineCount = endLoc.line - startLoc.line + 1;
      const complexity = computeCyclomaticComplexity(node);

      if (complexity <= MAX_COMPLEXITY && lineCount <= MAX_LINES) return;

      let fnName = 'anonymous function';
      if (node.identifier?.value) {
        fnName = node.identifier.value;
      } else if (node.key?.value) {
        fnName = node.key.value;
      } else if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') {
        fnName = parent.id.value;
      }

      issues.push({
        id: randomUUID(),
        ruleId: 'LOGIC-004',
        category: 'logic',
        severity: 'warning',
        source: 'ast',
        message: `Function "${fnName}" is overly complex (complexity: ${complexity}, lines: ${lineCount})`,
        explanation:
          'Long, high-branching functions accumulate during vibe coding when features are appended inline instead of decomposed into focused helpers.',
        location: {
          file: filePath,
          line: startLoc.line,
          column: startLoc.column,
          endLine: endLoc.line,
          endColumn: endLoc.column,
        },
        remediationSuggestion:
          'Extract cohesive branches into smaller, single-purpose helper functions with early returns.',
      });
    });

    return issues;
  },
};

/**
 * LOGIC-005: Detect AI "narrator comments" that trivially restate the next line of code.
 */
const narratorCommentRule: SlopRule = {
  id: 'LOGIC-005',
  category: 'logic',
  severity: 'info',
  description: 'Detect redundant comments that merely restate the immediately following line',

  check(_ast: Module, source: string, filePath: string, _lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];
    const lines = source.split('\n');

    for (let i = 0; i < lines.length - 1; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith('//')) continue;

      // Skip directive / TODO / JSDoc / explanatory "why" comments
      const commentBody = trimmed.replace(/^\/\/\s*/, '');
      if (
        commentBody.length < 8 ||
        /^(eslint|@ts-|TODO|FIXME|NOTE|HACK|WARNING|Step \d|http|because|why)/i.test(commentBody) ||
        /\b(because|since|avoid|prevent|workaround|invariant|otherwise)\b/i.test(commentBody)
      ) {
        continue;
      }

      const nextLine = lines[i + 1].trim();
      if (!nextLine || nextLine.startsWith('//') || nextLine.startsWith('/*')) continue;

      const commentTokens = tokenizeWords(commentBody);
      const codeTokens = new Set(tokenizeWords(nextLine));
      if (commentTokens.length < 2 || codeTokens.size === 0) continue;

      const overlapCount = commentTokens.filter((t) => codeTokens.has(t)).length;
      const overlapRatio = overlapCount / commentTokens.length;

      if (overlapRatio >= 0.75 && overlapCount >= 2) {
        issues.push({
          id: randomUUID(),
          ruleId: 'LOGIC-005',
          category: 'logic',
          severity: 'info',
          source: 'ast',
          message: `Narrator comment restates the next line ("${commentBody.slice(0, 60)}")`,
          explanation:
            'LLM-generated code often narrates obvious syntax step-by-step instead of explaining non-obvious intent.',
          location: {
            file: filePath,
            line: i + 1,
            column: lines[i].indexOf('//') + 1,
            endLine: i + 1,
            endColumn: lines[i].length + 1,
          },
          remediationSuggestion:
            'Remove the redundant comment or rewrite it to explain *why* rather than *what*.',
        });
      }
    }

    return issues;
  },
};

export const logicRules: SlopRule[] = [
  nestedTernaryRule,
  emptyCatchRule,
  unreachableCodeRule,
  godFunctionRule,
  narratorCommentRule,
];
