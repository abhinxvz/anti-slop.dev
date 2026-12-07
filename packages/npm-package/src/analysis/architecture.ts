import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  AntiSlopProjectConfig,
  ExtractedImport,
  SlopIssue,
} from '@anti-slop/shared';

const RESOLVE_EXTS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.jsx',
];

function resolveRelativeTarget(fromAbsFile: string, specifier: string): string | null {
  const dir = path.dirname(fromAbsFile);
  const stripped = specifier.replace(/\.(js|mjs|cjs)$/, '');
  for (const base of [specifier, stripped]) {
    const candidateBase = path.resolve(dir, base);
    for (const ext of RESOLVE_EXTS) {
      const full = `${candidateBase}${ext}`;
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return full;
      }
    }
  }
  return null;
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function matchesPrefixOrGlob(targetPath: string, pattern: string): boolean {
  const normTarget = normalizePosix(targetPath);
  const normPattern = normalizePosix(pattern).replace(/\/\*\*$/, '').replace(/\*$/, '');
  return normTarget === normPattern || normTarget.startsWith(`${normPattern}/`) || normTarget.startsWith(normPattern);
}

/**
 * Analyze workspace module dependency graph for circular dependencies (ARCH-001)
 * and configured layer boundary violations (ARCH-002).
 */
export function detectArchitectureViolations(
  imports: ExtractedImport[],
  workspaceRoot: string,
  config: AntiSlopProjectConfig
): SlopIssue[] {
  const issues: SlopIssue[] = [];
  const detectCycles = config.architecture?.detectCircularDependencies !== false;
  const boundaries = config.architecture?.boundaries ?? [];

  const graph = new Map<string, Map<string, ExtractedImport>>();

  for (const imp of imports) {
    const fromRel = normalizePosix(path.relative(workspaceRoot, imp.absoluteFilePath));

    let targetRelForBoundary = imp.specifier;
    let resolvedTargetAbs: string | null = null;

    if (imp.isRelative) {
      resolvedTargetAbs = resolveRelativeTarget(imp.absoluteFilePath, imp.specifier);
      if (resolvedTargetAbs) {
        const relTarget = normalizePosix(path.relative(workspaceRoot, resolvedTargetAbs));
        targetRelForBoundary = relTarget;

        const isTypeOnly = Boolean(
          (imp as ExtractedImport & { isTypeOnly?: boolean }).isTypeOnly
        );
        if (!isTypeOnly) {
          const edges = graph.get(fromRel) || new Map<string, ExtractedImport>();
          edges.set(relTarget, imp);
          graph.set(fromRel, edges);
        }
      }
    }

    // ARCH-002: Layer boundary enforcement
    for (const rule of boundaries) {
      if (!matchesPrefixOrGlob(fromRel, rule.from)) continue;

      const violated = rule.disallowImportFrom.some((disallowed) => {
        if (imp.isRelative && resolvedTargetAbs) {
          return matchesPrefixOrGlob(targetRelForBoundary, disallowed);
        }
        return (
          imp.specifier === disallowed ||
          imp.specifier.startsWith(`${disallowed}/`) ||
          matchesPrefixOrGlob(imp.specifier, disallowed)
        );
      });

      if (violated) {
        issues.push({
          id: randomUUID(),
          ruleId: 'ARCH-002',
          category: 'architecture',
          severity: 'error',
          source: 'architecture',
          message: `Architecture boundary violation (${rule.name}): "${fromRel}" imports "${imp.specifier}"`,
          explanation:
            rule.message ||
            `Module violates the "${rule.name}" architectural layer boundary, coupling layers that should remain decoupled.`,
          location: {
            file: imp.file,
            line: imp.line,
            column: imp.column,
            endLine: imp.endLine,
            endColumn: imp.endColumn,
          },
          remediationSuggestion: `Move shared types/contracts to an allowed lower layer or invert the dependency.`,
        });
      }
    }
  }

  // ARCH-001: Circular dependency detection across relative module edges
  if (detectCycles) {
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const seenCycles = new Set<string>();

    const dfs = (node: string) => {
      visited.add(node);
      onStack.add(node);
      stack.push(node);

      const neighbors = graph.get(node);
      if (neighbors) {
        for (const [nextNode, edgeImp] of neighbors.entries()) {
          if (!visited.has(nextNode)) {
            dfs(nextNode);
          } else if (onStack.has(nextNode)) {
            const cycleStartIdx = stack.indexOf(nextNode);
            const cycleNodes = [...stack.slice(cycleStartIdx), nextNode];
            const canonicalKey = [...cycleNodes.slice(0, -1)].sort().join('|');

            if (!seenCycles.has(canonicalKey)) {
              seenCycles.add(canonicalKey);
              issues.push({
                id: randomUUID(),
                ruleId: 'ARCH-001',
                category: 'architecture',
                severity: 'warning',
                source: 'architecture',
                message: `Circular module dependency: ${cycleNodes.join(' → ')}`,
                explanation:
                  'Circular imports create tight coupling, unpredictable initialization order, and fragile bundling.',
                location: {
                  file: edgeImp.file,
                  line: edgeImp.line,
                  column: edgeImp.column,
                  endLine: edgeImp.endLine,
                  endColumn: edgeImp.endColumn,
                },
                remediationSuggestion:
                  'Extract shared interfaces/helpers into a third module to break the cycle.',
              });
            }
          }
        }
      }

      stack.pop();
      onStack.delete(node);
    };

    for (const node of graph.keys()) {
      if (!visited.has(node)) {
        dfs(node);
      }
    }
  }

  return issues;
}
