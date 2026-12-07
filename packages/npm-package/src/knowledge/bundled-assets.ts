import fs from 'node:fs';
import path from 'node:path';

function readJsonFromPaths(candidates: readonly string[]): unknown | null {
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return JSON.parse(fs.readFileSync(candidate, 'utf-8')) as unknown;
      }
    } catch {
      // Try next fallback candidate
    }
  }
  return null;
}

/**
 * Load parsed JSON data for the bundled contextual knowledge rule pack.
 * Overwritten in compiled `dist/knowledge/bundled-assets.js` with a static
 * relative `require('../rules/contextual-kb004.json')` so bundlers (e.g. esbuild)
 * inline the rule asset cleanly without needing a repository directory at runtime.
 */
export function getBundledContextualRulePackData(): unknown | null {
  return readJsonFromPaths([
    path.resolve(__dirname, '../rules/contextual-kb004.json'),
    path.resolve(__dirname, '../../rules/contextual-kb004.json'),
  ]);
}

/**
 * Load parsed JSON data for the bundled structural v0.2 rule pack.
 */
export function getBundledStructuralRulePackData(): unknown | null {
  return readJsonFromPaths([
    path.resolve(__dirname, '../rules/structural-v0.2.json'),
    path.resolve(__dirname, '../../rules/structural-v0.2.json'),
  ]);
}
