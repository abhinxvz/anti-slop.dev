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

const CLI_FRAMEWORK_PACKAGES = new Set([
  'commander',
  'yargs',
  'cac',
  'meow',
  'oclif',
  'inquirer',
  '@clack/prompts',
]);

const DEBUG_CONSOLE_METHODS = new Set(['log', 'debug', 'trace']);

function isLegitimateCliOrLoggingModule(
  ast: Module,
  source: string,
  filePath: string
): boolean {
  if (/^#!/.test(source.trimStart())) {
    return true;
  }

  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (
    /(?:^|\/)(?:cli|bin|scripts?|log(?:ger|ging)?|reporters?|terminal|stdout)(?:\.[^/]+|\/|$)/.test(
      normalized
    )
  ) {
    return true;
  }

  for (const item of ast.body) {
    if (
      item.type === 'ImportDeclaration' &&
      typeof item.source?.value === 'string' &&
      CLI_FRAMEWORK_PACKAGES.has(item.source.value)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * ARTIFACT-001: Detect console debug calls (`console.log` / `console.debug` / `console.trace`)
 * outside CLI/logger/reporter contexts. Never auto-removes statements because call arguments can
 * execute side effects.
 */
const consoleCallRule: SlopRule = {
  id: 'ARTIFACT-001',
  category: 'artifact',
  severity: 'warning',
  description: 'Detect console debug calls while preserving legitimate logging, CLI output, and side effects',

  check(ast: Module, source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    if (isLegitimateCliOrLoggingModule(ast, source, filePath)) {
      return [];
    }

    const issues: SlopIssue[] = [];

    visitAst(ast, (node) => {
      if (
        node.type === 'CallExpression' &&
        node.callee?.type === 'MemberExpression' &&
        node.callee.object?.type === 'Identifier' &&
        node.callee.object.value === 'console' &&
        node.callee.property?.type === 'Identifier' &&
        DEBUG_CONSOLE_METHODS.has(node.callee.property.value)
      ) {
        const method = node.callee.property.value;
        const loc = offsetToLineColumn(lineMap, node.span.start);
        const endLoc = offsetToLineColumn(lineMap, node.span.end);

        issues.push({
          id: randomUUID(),
          ruleId: 'ARTIFACT-001',
          category: 'artifact',
          severity: 'warning',
          source: 'ast',
          message: `console.${method}() call left in code`,
          explanation:
            'Console debug statements left in application logic may expose internal state or clutter output. Automatic removal is disabled because call arguments may carry side effects.',
          location: {
            file: filePath,
            line: loc.line,
            column: loc.column,
            endLine: endLoc.line,
            endColumn: endLoc.column,
          },
          remediationSuggestion: `Remove this console.${method}() call manually if debugging-only (preserve any side-effecting arguments), or replace it with a structured logger.`,
        });
      }
    });

    return issues;
  },
};

/**
 * ARTIFACT-002: Detect `debugger` statements.
 */
const debuggerStatementRule: SlopRule = {
  id: 'ARTIFACT-002',
  category: 'artifact',
  severity: 'error',
  description: 'Detect debugger statements',

  check(ast: Module, _source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];

    visitAst(ast, (node) => {
      if (node.type === 'DebuggerStatement') {
        const loc = offsetToLineColumn(lineMap, node.span.start);
        const endLoc = offsetToLineColumn(lineMap, node.span.end);
        const fixSpan = tryGetStatementRemovalRange(lineMap, node.span);

        issues.push({
          id: randomUUID(),
          ruleId: 'ARTIFACT-002',
          category: 'artifact',
          severity: 'error',
          source: 'ast',
          message: 'debugger statement left in code',
          explanation:
            'Debugger statements pause script execution and should never appear in production code. They are a common leftover from AI-assisted development sessions.',
          location: {
            file: filePath,
            line: loc.line,
            column: loc.column,
            endLine: endLoc.line,
            endColumn: endLoc.column,
          },
          remediationSuggestion: 'Remove the debugger statement.',
          ...(fixSpan
            ? {
                fix: {
                  start: fixSpan.start,
                  end: fixSpan.end,
                  replacement: '',
                  title: 'Remove debugger statement',
                },
              }
            : {}),
        });
      }
    });

    return issues;
  },
};

/**
 * ARTIFACT-003: Detect unresolved AI placeholders and stub implementations.
 */
const placeholderStubRule: SlopRule = {
  id: 'ARTIFACT-003',
  category: 'artifact',
  severity: 'warning',
  description: 'Detect AI-generated placeholders and unimplemented stub throws',

  check(ast: Module, source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];
    const lines = source.split('\n');
    const placeholderRegex =
      /\b(YOUR_API_KEY_HERE|YOUR_SECRET_KEY|INSERT_API_KEY|REPLACE_WITH_[A-Z0-9_]+|TODO:\s*(?:implement|add error handling|replace)|FIXME:\s*(?:implement|replace))\b/i;

    lines.forEach((lineText, idx) => {
      const match = lineText.match(placeholderRegex);
      if (match && match.index !== undefined) {
        const lineNum = idx + 1;
        const col = match.index + 1;
        issues.push({
          id: randomUUID(),
          ruleId: 'ARTIFACT-003',
          category: 'artifact',
          severity: 'warning',
          source: 'ast',
          message: `Unresolved AI placeholder "${match[0]}"`,
          explanation:
            'AI assistants frequently leave template placeholders or unimplemented TODO markers that break runtime behavior if shipped.',
          location: {
            file: filePath,
            line: lineNum,
            column: col,
            endLine: lineNum,
            endColumn: col + match[0].length,
          },
          remediationSuggestion:
            'Replace the placeholder with a real implementation or environment configuration.',
        });
      }
    });

    // Also detect `throw new Error('Not implemented')` stubs via AST
    visitAst(ast, (node) => {
      if (
        node.type === 'ThrowStatement' &&
        node.argument?.type === 'NewExpression' &&
        node.argument.callee?.type === 'Identifier' &&
        node.argument.callee.value === 'Error' &&
        Array.isArray(node.argument.arguments) &&
        node.argument.arguments[0]?.expression?.type === 'StringLiteral'
      ) {
        const msg: string = node.argument.arguments[0].expression.value || '';
        if (/not implemented|todo|unimplemented/i.test(msg)) {
          const loc = offsetToLineColumn(lineMap, node.span.start);
          const endLoc = offsetToLineColumn(lineMap, node.span.end);
          issues.push({
            id: randomUUID(),
            ruleId: 'ARTIFACT-003',
            category: 'artifact',
            severity: 'warning',
            source: 'ast',
            message: `Unimplemented stub throw: "${msg}"`,
            explanation:
              'Throwing a "Not implemented" Error is a common AI scaffolding stub that crashes at runtime if not completed.',
            location: {
              file: filePath,
              line: loc.line,
              column: loc.column,
              endLine: endLoc.line,
              endColumn: endLoc.column,
            },
            remediationSuggestion: 'Implement the function body or remove the dead stub.',
          });
        }
      }
    });

    return issues;
  },
};

/**
 * ARTIFACT-006: Detect unused ES module imports within a file.
 */
const unusedImportRule: SlopRule = {
  id: 'ARTIFACT-006',
  category: 'artifact',
  severity: 'warning',
  description: 'Detect unused imported bindings in a module',

  check(ast: Module, _source: string, filePath: string, lineMap: LineMap): SlopIssue[] {
    const issues: SlopIssue[] = [];
    const referencedNames = new Set<string>();

    interface ImportBinding {
      localName: string;
      specifierNode: any;
      declarationNode: any;
      totalSpecifiers: number;
    }

    const importBindings: ImportBinding[] = [];
    const importNodeSet = new Set<any>();

    // Pass 1: collect all ImportDeclaration nodes and their local bindings
    for (const item of ast.body) {
      if (item.type === 'ImportDeclaration') {
        importNodeSet.add(item);
        const specs = item.specifiers || [];
        for (const spec of specs) {
          const localName = spec.local?.value;
          if (localName) {
            importBindings.push({
              localName,
              specifierNode: spec,
              declarationNode: item,
              totalSpecifiers: specs.length,
            });
          }
        }
      }
    }

    if (importBindings.length === 0) {
      return issues;
    }

    // Pass 2: collect all Identifier references outside ImportDeclarations
    const isInsideImport = new Set<any>();
    for (const decl of importNodeSet) {
      visitAst({ ...ast, body: [decl] }, (n) => isInsideImport.add(n));
    }

    visitAst(ast, (node, parent) => {
      if (isInsideImport.has(node)) return;
      if (node.type === 'Identifier' && typeof node.value === 'string') {
        // Ignore non-computed property names on member expressions (obj.prop)
        if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) {
          return;
        }
        referencedNames.add(node.value);
      }
    });

    // Track declarations where all specifiers are unused so we can offer a clean full-line removal
    const unusedCountByDecl = new Map<any, number>();
    for (const binding of importBindings) {
      // Preserve classic `import React from 'react'` in JSX files for older JSX transforms
      if (binding.localName === 'React' && /\.[jt]sx$/i.test(filePath)) {
        continue;
      }
      if (!referencedNames.has(binding.localName)) {
        unusedCountByDecl.set(
          binding.declarationNode,
          (unusedCountByDecl.get(binding.declarationNode) || 0) + 1
        );
      }
    }

    const fixedDecls = new Set<any>();

    for (const binding of importBindings) {
      if (binding.localName === 'React' && /\.[jt]sx$/i.test(filePath)) {
        continue;
      }
      if (!referencedNames.has(binding.localName)) {
        const declUnusedCount = unusedCountByDecl.get(binding.declarationNode) || 0;
        const allUnused = declUnusedCount === binding.totalSpecifiers;
        const targetNode = allUnused ? binding.declarationNode : binding.specifierNode;
        const loc = offsetToLineColumn(lineMap, targetNode.span.start);
        const endLoc = offsetToLineColumn(lineMap, targetNode.span.end);

        let fix;
        if (allUnused && !fixedDecls.has(binding.declarationNode)) {
          fixedDecls.add(binding.declarationNode);
          const removal = tryGetStatementRemovalRange(lineMap, binding.declarationNode.span);
          if (removal) {
            fix = {
              start: removal.start,
              end: removal.end,
              replacement: '',
              title: `Remove unused import statement`,
            };
          }
        }

        issues.push({
          id: randomUUID(),
          ruleId: 'ARTIFACT-006',
          category: 'artifact',
          severity: 'warning',
          source: 'ast',
          message: `Unused import "${binding.localName}"`,
          explanation:
            'AI code generation frequently adds speculative imports that are never referenced in the module, inflating bundle size and obscuring real dependencies.',
          location: {
            file: filePath,
            line: loc.line,
            column: loc.column,
            endLine: endLoc.line,
            endColumn: endLoc.column,
          },
          remediationSuggestion: `Remove unused import "${binding.localName}".`,
          ...(fix ? { fix } : {}),
        });
      }
    }

    return issues;
  },
};

export const artifactRules: SlopRule[] = [
  consoleCallRule,
  debuggerStatementRule,
  placeholderStubRule,
  unusedImportRule,
];
