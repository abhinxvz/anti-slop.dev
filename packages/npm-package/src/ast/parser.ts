import type { Module, ParserConfig } from '@swc/core';
import fs from 'node:fs';
import path from 'node:path';

export interface ParseResult {
  ast: Module | null;
  error?: string;
}

type SwcModule = {
  parseSync: (src: string, options?: any) => Module;
};

let cachedSwc: SwcModule | null | undefined;

function loadSwc(filePathHint?: string): SwcModule | null {
  if (cachedSwc) return cachedSwc;

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedSwc = require('@swc/core') as SwcModule;
    return cachedSwc;
  } catch {
    // When running inside a bundled VSIX without native node_modules,
    // attempt to resolve @swc/core from ancestor workspace node_modules.
  }

  if (filePathHint && path.isAbsolute(filePathHint)) {
    let dir = path.dirname(filePathHint);
    for (let depth = 0; depth < 8; depth++) {
      const candidate = path.join(dir, 'node_modules', '@swc', 'core');
      if (fs.existsSync(candidate)) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          cachedSwc = require(candidate) as SwcModule;
          return cachedSwc;
        } catch {
          // try parent
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  return null;
}

function getParserConfig(filePath: string): ParserConfig | null {
  const ext = path.extname(filePath).toLowerCase();

  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return { syntax: 'typescript', tsx: false, decorators: true, dynamicImport: true };

    case '.tsx':
      return { syntax: 'typescript', tsx: true, decorators: true, dynamicImport: true };

    case '.jsx':
      return { syntax: 'ecmascript', jsx: true, decorators: true, dynamicImport: true };

    case '.js':
    case '.mjs':
    case '.cjs':
      return { syntax: 'ecmascript', jsx: false, decorators: true, dynamicImport: true };
    default:
      return null;
  }
}

export function supportsDeterministicAst(filePath: string): boolean {
  return getParserConfig(filePath) !== null;
}

/**
 * Parse source code into an SWC AST Module.
 * Never throws — syntax errors or missing native bindings are captured gracefully.
 */
export function parseSource(source: string, filePath: string): ParseResult {
  const swc = loadSwc(filePath);
  if (!swc) {
    return {
      ast: null,
      error: 'SWC parser binary (@swc/core) not found in runtime or workspace node_modules.',
    };
  }

  try {
    const config = getParserConfig(filePath);
    if (!config) {
      return {
        ast: null,
        error: `Deterministic AST analysis supports JavaScript/TypeScript only; "${path.extname(filePath) || 'extensionless'}" requires AI-only or unsupported-language handling.`,
      };
    }
    const ast = swc.parseSync(source, {
      ...config,
      comments: false,
      script: false,
      target: 'es2022',
    });

    return { ast };
  } catch (err: any) {
    return {
      ast: null,
      error: err?.message || `Failed to parse ${filePath}`,
    };
  }
}
