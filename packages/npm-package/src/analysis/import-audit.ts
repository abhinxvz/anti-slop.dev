import type { Module } from '@swc/core';
import type { ExtractedImport, SlopIssue } from '@anti-slop/shared';
import fs from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { builtinModules } from 'node:module';
import { randomUUID } from 'node:crypto';
import { visitAst, offsetToLineColumn, type LineMap } from '../ast/visitor';

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m : `node:${m}`)),
]);

const RELATIVE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.jsx',
];

export interface LocalExtractedImport extends ExtractedImport {
  isTypeOnly?: boolean;
}

/**
 * Extract all static ES import and CommonJS require() specifiers from an AST.
 */
export function extractImportsFromAst(
  ast: Module,
  relativePath: string,
  absolutePath: string,
  lineMap: LineMap
): LocalExtractedImport[] {
  const imports: LocalExtractedImport[] = [];

  for (const item of ast.body) {
    if (item.type === 'ImportDeclaration' && item.source?.value) {
      const specifier = item.source.value;
      const loc = offsetToLineColumn(lineMap, item.source.span.start);
      const endLoc = offsetToLineColumn(lineMap, item.source.span.end);
      const isTypeOnly =
        Boolean((item as any).typeOnly) ||
        (Array.isArray(item.specifiers) &&
          item.specifiers.length > 0 &&
          item.specifiers.every((s: any) => Boolean(s.isTypeOnly)));
      imports.push({
        specifier,
        file: relativePath,
        absoluteFilePath: absolutePath,
        line: loc.line,
        column: loc.column,
        endLine: endLoc.line,
        endColumn: endLoc.column,
        isRelative: specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.',
        ...(isTypeOnly ? { isTypeOnly: true } : {}),
      });
    }
  }

  visitAst(ast, (node) => {
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'Identifier' &&
      node.callee.value === 'require' &&
      node.arguments?.[0]?.expression?.type === 'StringLiteral'
    ) {
      const specifier: string = node.arguments[0].expression.value;
      const loc = offsetToLineColumn(lineMap, node.span.start);
      const endLoc = offsetToLineColumn(lineMap, node.span.end);
      imports.push({
        specifier,
        file: relativePath,
        absoluteFilePath: absolutePath,
        line: loc.line,
        column: loc.column,
        endLine: endLoc.line,
        endColumn: endLoc.column,
        isRelative: specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.',
      });
    }
  });

  return imports;
}

function getPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

interface TsPathAlias {
  pattern: string;
  targets: string[];
  baseDir: string;
}

interface ParsedTsConfigOptions {
  baseUrlDir?: string;
  aliases: TsPathAlias[];
}

function getWorkspacePackageNames(
  rootDir: string,
  workspaceConfig: unknown,
  cache: Map<string, Set<string>>
): Set<string> {
  const workspacePatterns = Array.isArray(workspaceConfig)
    ? workspaceConfig
    : workspaceConfig &&
        typeof workspaceConfig === 'object' &&
        'packages' in workspaceConfig &&
        Array.isArray(workspaceConfig.packages)
      ? workspaceConfig.packages
      : [];
  if (workspacePatterns.length === 0) return new Set();

  const cached = cache.get(rootDir);
  if (cached) return cached;

  const manifestPatterns = workspacePatterns
    .filter((pattern: unknown): pattern is string => typeof pattern === 'string')
    .map((pattern: string) => path.posix.join(pattern.replace(/\\/g, '/'), 'package.json'));
  const packageNames = new Set<string>();
  for (const manifestPath of fg.sync(manifestPatterns, {
    cwd: rootDir,
    onlyFiles: true,
    dot: true,
  })) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, manifestPath), 'utf-8'));
      if (typeof manifest.name === 'string') packageNames.add(manifest.name);
    } catch {
      // Ignore malformed workspace package manifests.
    }
  }
  cache.set(rootDir, packageNames);
  return packageNames;
}

/**
 * Strip JSONC comments and trailing commas while preserving string literals untouched
 * (so tsconfig path globs and include patterns are never mangled).
 */
export function parseJsonc(raw: string): unknown {
  const input = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const out: string[] = [];
  let i = 0;
  let inString = false;

  while (i < input.length) {
    const ch = input[i];

    if (inString) {
      out.push(ch);
      if (ch === '\\') {
        if (i + 1 < input.length) {
          out.push(input[i + 1]);
          i += 2;
          continue;
        }
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      i++;
      continue;
    }

    // Line comment
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') {
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }

    // Trailing comma before '}' or ']' (ignoring whitespace and comments)
    if (ch === ',') {
      let j = i + 1;
      let nextNonWs = '';
      while (j < input.length) {
        const c = input[j];
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
          j++;
          continue;
        }
        if (c === '/' && input[j + 1] === '/') {
          j += 2;
          while (j < input.length && input[j] !== '\n' && input[j] !== '\r') j++;
          continue;
        }
        if (c === '/' && input[j + 1] === '*') {
          j += 2;
          while (j < input.length && !(input[j] === '*' && input[j + 1] === '/')) j++;
          j += 2;
          continue;
        }
        nextNonWs = c;
        break;
      }
      if (nextNonWs === '}' || nextNonWs === ']') {
        i++;
        continue;
      }
    }

    out.push(ch);
    i++;
  }

  return JSON.parse(out.join(''));
}

function resolveTsConfigExtendsPath(fromDir: string, extSpecifier: string): string | null {
  if (!extSpecifier || typeof extSpecifier !== 'string') return null;

  if (extSpecifier.startsWith('.') || path.isAbsolute(extSpecifier)) {
    const base = path.resolve(fromDir, extSpecifier);
    const candidates = [base, `${base}.json`, path.join(base, 'tsconfig.json')];
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    }
    return null;
  }

  // Package-based extends (e.g., "@tsconfig/next/tsconfig.json")
  let curr = fromDir;
  for (let depth = 0; depth < 12; depth++) {
    const nmBase = path.join(curr, 'node_modules', extSpecifier);
    const candidates = [nmBase, `${nmBase}.json`, path.join(nmBase, 'tsconfig.json')];
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

function loadTsConfigWithExtends(
  tsconfigPath: string,
  visited: Set<string> = new Set()
): ParsedTsConfigOptions {
  const absPath = path.resolve(tsconfigPath);
  if (visited.has(absPath) || !fs.existsSync(absPath)) {
    return { aliases: [] };
  }
  visited.add(absPath);

  let parsed: Record<string, any>;
  try {
    const raw = fs.readFileSync(absPath, 'utf-8');
    const obj = parseJsonc(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { aliases: [] };
    }
    parsed = obj as Record<string, any>;
  } catch {
    return { aliases: [] };
  }

  const configDir = path.dirname(absPath);
  let mergedBaseUrlDir: string | undefined;
  let mergedAliases = new Map<string, TsPathAlias>();

  const rawExtends = parsed.extends;
  const extendsList = Array.isArray(rawExtends)
    ? rawExtends
    : typeof rawExtends === 'string'
      ? [rawExtends]
      : [];

  for (const extSpec of extendsList) {
    if (typeof extSpec !== 'string') continue;
    const extPath = resolveTsConfigExtendsPath(configDir, extSpec);
    if (!extPath) continue;
    const baseOpts = loadTsConfigWithExtends(extPath, visited);
    if (baseOpts.baseUrlDir) {
      mergedBaseUrlDir = baseOpts.baseUrlDir;
    }
    for (const alias of baseOpts.aliases) {
      mergedAliases.set(alias.pattern, alias);
    }
  }

  const co = parsed.compilerOptions;
  if (co && typeof co === 'object') {
    if (typeof co.baseUrl === 'string' && co.baseUrl.length > 0) {
      mergedBaseUrlDir = path.resolve(configDir, co.baseUrl);
    }
    if (co.paths && typeof co.paths === 'object' && !Array.isArray(co.paths)) {
      // Child compilerOptions.paths overrides inherited paths patterns cleanly
      const effectiveBaseDir =
        typeof co.baseUrl === 'string' && co.baseUrl.length > 0
          ? path.resolve(configDir, co.baseUrl)
          : mergedBaseUrlDir ?? configDir;
      for (const [pattern, rawTargets] of Object.entries(co.paths)) {
        if (!Array.isArray(rawTargets)) continue;
        const targets = rawTargets.filter((t): t is string => typeof t === 'string');
        mergedAliases.set(pattern, {
          pattern,
          targets,
          baseDir: effectiveBaseDir,
        });
      }
    }
  }

  return {
    ...(mergedBaseUrlDir ? { baseUrlDir: mergedBaseUrlDir } : {}),
    aliases: Array.from(mergedAliases.values()),
  };
}

function collectDeclaredPackagesAndAliases(
  startDir: string,
  workspacePackageCache: Map<string, Set<string>>
): {
  packages: Set<string>;
  aliases: TsPathAlias[];
  baseUrlDirs: string[];
  hasPackageJson: boolean;
} {
  const packages = new Set<string>();
  const aliasesByPattern = new Map<string, TsPathAlias>();
  const baseUrlDirs: string[] = [];
  let hasPackageJson = false;
  let current = startDir;

  for (let depth = 0; depth < 16; depth++) {
    const pkgPath = path.join(current, 'package.json');
    if (fs.existsSync(pkgPath)) {
      hasPackageJson = true;
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          if (pkg[section] && typeof pkg[section] === 'object') {
            for (const dep of Object.keys(pkg[section])) {
              packages.add(dep);
            }
          }
        }

        for (const workspacePackage of getWorkspacePackageNames(
          current,
          pkg.workspaces,
          workspacePackageCache
        )) {
          packages.add(workspacePackage);
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    const tsconfigPath = path.join(current, 'tsconfig.json');
    if (fs.existsSync(tsconfigPath)) {
      const tsOpts = loadTsConfigWithExtends(tsconfigPath);
      if (tsOpts.baseUrlDir && !baseUrlDirs.includes(tsOpts.baseUrlDir)) {
        baseUrlDirs.push(tsOpts.baseUrlDir);
      }
      for (const alias of tsOpts.aliases) {
        if (!aliasesByPattern.has(alias.pattern)) {
          aliasesByPattern.set(alias.pattern, alias);
        }
      }
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return {
    packages,
    aliases: Array.from(aliasesByPattern.values()),
    baseUrlDirs,
    hasPackageJson,
  };
}

function moduleCandidateExists(baseDir: string, relativeSpecifier: string): boolean {
  const normalizedSpec = relativeSpecifier.replace(/\.(js|mjs|cjs)$/, '');
  const candidates =
    normalizedSpec === relativeSpecifier ? [relativeSpecifier] : [relativeSpecifier, normalizedSpec];

  for (const base of candidates) {
    const resolvedBase = path.resolve(baseDir, base);
    for (const ext of RELATIVE_EXTENSIONS) {
      const candidatePath = `${resolvedBase}${ext}`;
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        return true;
      }
    }
  }
  return false;
}

function matchesConfiguredAlias(
  specifier: string,
  aliases: readonly TsPathAlias[],
  baseUrlDirs: readonly string[]
): boolean {
  for (const alias of aliases) {
    const starIdx = alias.pattern.indexOf('*');
    if (starIdx === -1) {
      if (specifier === alias.pattern) {
        return true;
      }
      continue;
    }

    const prefix = alias.pattern.slice(0, starIdx);
    const suffix = alias.pattern.slice(starIdx + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      const stem = specifier.slice(prefix.length, specifier.length - suffix.length);
      // Guard bare catch-all "*" so missing npm packages still get caught unless a mapped target exists
      if (prefix === '' && suffix === '') {
        const resolved = alias.targets.some((t) =>
          moduleCandidateExists(alias.baseDir, t.replace('*', stem))
        );
        if (resolved) return true;
        continue;
      }
      return true;
    }
  }

  for (const baseUrlDir of baseUrlDirs) {
    if (moduleCandidateExists(baseUrlDir, specifier)) {
      return true;
    }
  }

  return false;
}

function relativeImportExists(fromFile: string, specifier: string): boolean {
  return moduleCandidateExists(path.dirname(fromFile), specifier);
}

/**
 * Audit extracted imports for broken relative paths and undeclared/hallucinated npm packages.
 */
export function auditImports(imports: ExtractedImport[]): SlopIssue[] {
  const issues: SlopIssue[] = [];
  const contextCache = new Map<string, ReturnType<typeof collectDeclaredPackagesAndAliases>>();
  const workspacePackageCache = new Map<string, Set<string>>();

  for (const imp of imports) {
    if (imp.isRelative) {
      if (!relativeImportExists(imp.absoluteFilePath, imp.specifier)) {
        issues.push({
          id: randomUUID(),
          ruleId: 'ARTIFACT-004',
          category: 'artifact',
          severity: 'error',
          source: 'cross-file',
          message: `Broken or hallucinated relative import "${imp.specifier}"`,
          explanation:
            'The imported local module does not exist on disk. AI code generation frequently invents plausible helper paths that were never created.',
          location: {
            file: imp.file,
            line: imp.line,
            column: imp.column,
            endLine: imp.endLine,
            endColumn: imp.endColumn,
          },
          remediationSuggestion: `Create "${imp.specifier}" or fix the import path.`,
        });
      }
      continue;
    }

    // Ignore URLs, node built-ins, virtual modules, and vscode host API
    if (
      NODE_BUILTINS.has(imp.specifier) ||
      imp.specifier === 'vscode' ||
      imp.specifier.startsWith('http://') ||
      imp.specifier.startsWith('https://') ||
      imp.specifier.startsWith('virtual:')
    ) {
      continue;
    }

    const dir = path.dirname(imp.absoluteFilePath);
    let ctx = contextCache.get(dir);
    if (!ctx) {
      ctx = collectDeclaredPackagesAndAliases(dir, workspacePackageCache);
      contextCache.set(dir, ctx);
    }

    if (!ctx.hasPackageJson) continue;

    if (matchesConfiguredAlias(imp.specifier, ctx.aliases, ctx.baseUrlDirs)) {
      continue;
    }

    const pkgName = getPackageName(imp.specifier);
    if (!ctx.packages.has(pkgName)) {
      issues.push({
        id: randomUUID(),
        ruleId: 'ARTIFACT-004',
        category: 'artifact',
        severity: 'error',
        source: 'cross-file',
        message: `Undeclared or hallucinated package import "${pkgName}"`,
        explanation:
          'This package is not listed in package.json dependencies. AI models frequently hallucinate plausible npm package names or forget to install them.',
        location: {
          file: imp.file,
          line: imp.line,
          column: imp.column,
          endLine: imp.endLine,
          endColumn: imp.endColumn,
        },
        remediationSuggestion: `Install "${pkgName}" in package.json or replace the import with an existing dependency.`,
      });
    }
  }

  return issues;
}
