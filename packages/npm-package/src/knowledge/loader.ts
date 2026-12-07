import fs from 'node:fs';
import path from 'node:path';
import {
  getBundledContextualRulePackData,
  getBundledStructuralRulePackData,
} from './bundled-assets';
import { createDiagnostic } from './diagnostics';
import { resolveValidationLimits } from './limits';
import type {
  JsonParseResult,
  RuleDiagnostic,
  ValidationLimits,
  ValidationResult,
} from './types';
import { validateRulePack } from './validator';

export interface ParseRulePackJsonOptions {
  readonly limits?: Partial<ValidationLimits>;
  readonly packPath?: string;
}

type ParserContainerFrame =
  | {
      kind: 'object';
      target: Record<string, unknown>;
      seenKeys: Set<string>;
      path: string;
      expecting: 'key_or_end' | 'colon' | 'value' | 'comma_or_end';
      pendingKey?: string;
    }
  | {
      kind: 'array';
      target: unknown[];
      path: string;
      expecting: 'value_or_end' | 'comma_or_end';
    };

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isJsonWhitespace(ch: number): boolean {
  return ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d;
}

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length && isJsonWhitespace(text.charCodeAt(pos))) {
    pos++;
  }
  return pos;
}

function scanJsonString(
  text: string,
  startPos: number,
  currentPath: string,
  packPath?: string
): { ok: true; value: string; nextPos: number } | { ok: false; diagnostic: RuleDiagnostic } {
  let i = startPos + 1; // skip opening '"'
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x22 /* '"' */) {
      const rawSlice = text.slice(startPos, i + 1);
      try {
        const decoded = JSON.parse(rawSlice) as string;
        return { ok: true, value: decoded, nextPos: i + 1 };
      } catch (err: any) {
        return {
          ok: false,
          diagnostic: createDiagnostic(
            'KNOWLEDGE_INVALID_JSON',
            `Invalid JSON string escape at ${currentPath}: ${err?.message || 'malformed string'}`,
            currentPath,
            { packPath }
          ),
        };
      }
    }
    if (code === 0x5c /* '\\' */) {
      i += 2;
      continue;
    }
    if (code < 0x20) {
      return {
        ok: false,
        diagnostic: createDiagnostic(
          'KNOWLEDGE_INVALID_JSON',
          `Unescaped control character in JSON string at ${currentPath}`,
          currentPath,
          { packPath }
        ),
      };
    }
    i++;
  }

  return {
    ok: false,
    diagnostic: createDiagnostic(
      'KNOWLEDGE_INVALID_JSON',
      `Unterminated JSON string at ${currentPath}`,
      currentPath,
      { packPath }
    ),
  };
}

function scanJsonNumber(
  text: string,
  startPos: number,
  currentPath: string,
  packPath?: string
): { ok: true; value: number; nextPos: number } | { ok: false; diagnostic: RuleDiagnostic } {
  let pos = startPos;
  const len = text.length;

  if (pos < len && text.charCodeAt(pos) === 0x2d /* '-' */) {
    pos++;
  }

  if (pos >= len) {
    return {
      ok: false,
      diagnostic: createDiagnostic(
        'KNOWLEDGE_INVALID_JSON',
        `Malformed JSON number at offset ${startPos}`,
        currentPath,
        { packPath }
      ),
    };
  }

  const firstDigit = text.charCodeAt(pos);
  if (firstDigit === 0x30 /* '0' */) {
    pos++;
  } else if (firstDigit >= 0x31 && firstDigit <= 0x39 /* '1'..'9' */) {
    pos++;
    while (pos < len && isAsciiDigit(text.charCodeAt(pos))) {
      pos++;
    }
  } else {
    return {
      ok: false,
      diagnostic: createDiagnostic(
        'KNOWLEDGE_INVALID_JSON',
        `Malformed JSON number at offset ${startPos}`,
        currentPath,
        { packPath }
      ),
    };
  }

  // Optional fractional part
  if (pos < len && text.charCodeAt(pos) === 0x2e /* '.' */) {
    pos++;
    if (pos >= len || !isAsciiDigit(text.charCodeAt(pos))) {
      return {
        ok: false,
        diagnostic: createDiagnostic(
          'KNOWLEDGE_INVALID_JSON',
          `Malformed JSON number fraction at offset ${startPos}`,
          currentPath,
          { packPath }
        ),
      };
    }
    while (pos < len && isAsciiDigit(text.charCodeAt(pos))) {
      pos++;
    }
  }

  // Optional exponent part
  if (pos < len && (text.charCodeAt(pos) === 0x65 /* 'e' */ || text.charCodeAt(pos) === 0x45 /* 'E' */)) {
    pos++;
    if (pos < len && (text.charCodeAt(pos) === 0x2b /* '+' */ || text.charCodeAt(pos) === 0x2d /* '-' */)) {
      pos++;
    }
    if (pos >= len || !isAsciiDigit(text.charCodeAt(pos))) {
      return {
        ok: false,
        diagnostic: createDiagnostic(
          'KNOWLEDGE_INVALID_JSON',
          `Malformed JSON number exponent at offset ${startPos}`,
          currentPath,
          { packPath }
        ),
      };
    }
    while (pos < len && isAsciiDigit(text.charCodeAt(pos))) {
      pos++;
    }
  }

  if (pos < len) {
    const nextCh = text.charCodeAt(pos);
    if (
      !isJsonWhitespace(nextCh) &&
      nextCh !== 0x2c /* ',' */ &&
      nextCh !== 0x5d /* ']' */ &&
      nextCh !== 0x7d /* '}' */
    ) {
      return {
        ok: false,
        diagnostic: createDiagnostic(
          'KNOWLEDGE_INVALID_JSON',
          `Unexpected character '${text[pos]}' after JSON number at offset ${pos}`,
          currentPath,
          { packPath }
        ),
      };
    }
  }

  const rawToken = text.slice(startPos, pos);
  let num: number;
  try {
    num = JSON.parse(rawToken) as number;
  } catch (err: any) {
    return {
      ok: false,
      diagnostic: createDiagnostic(
        'KNOWLEDGE_INVALID_JSON',
        `Invalid JSON number at ${currentPath}: ${err?.message || 'parse failed'}`,
        currentPath,
        { packPath }
      ),
    };
  }

  if (!Number.isFinite(num)) {
    return {
      ok: false,
      diagnostic: createDiagnostic(
        'KNOWLEDGE_NONFINITE_NUMBER',
        `Non-finite numeric value or overflow (${rawToken.length > 64 ? `${rawToken.slice(0, 64)}...` : rawToken}) at ${currentPath}`,
        currentPath,
        { packPath }
      ),
    };
  }

  return { ok: true, value: num, nextPos: pos };
}

/**
 * Strictly parse rule-pack JSON text using an iterative bounded parser.
 * - Rejects files/strings exceeding `maxPackBytes`
 * - Rejects leading UTF-8 BOM (`\uFEFF`)
 * - Rejects duplicate JSON object keys (including equivalent escaped keys)
 * - Rejects non-finite numbers and numeric overflow (e.g. `1e309`)
 * - Rejects excessive JSON nesting depth before recursive AST/schema validation
 */
export function parseRulePackJson(
  text: string,
  options?: ParseRulePackJsonOptions
): JsonParseResult {
  const limits = resolveValidationLimits(options?.limits);
  const packPath = options?.packPath;

  if (typeof text !== 'string') {
    return {
      ok: false,
      value: null,
      diagnostics: [
        createDiagnostic(
          'KNOWLEDGE_INVALID_JSON',
          'Rule pack input must be a JSON string.',
          '$',
          { packPath }
        ),
      ],
    };
  }

  if (Buffer.byteLength(text, 'utf8') > limits.maxPackBytes) {
    return {
      ok: false,
      value: null,
      diagnostics: [
        createDiagnostic(
          'KNOWLEDGE_PACK_TOO_LARGE',
          `Rule pack exceeds maximum allowed size of ${limits.maxPackBytes} bytes.`,
          '$',
          { packPath }
        ),
      ],
    };
  }

  if (text.charCodeAt(0) === 0xfeff) {
    return {
      ok: false,
      value: null,
      diagnostics: [
        createDiagnostic(
          'KNOWLEDGE_INVALID_JSON',
          'UTF-8 BOM is not permitted in rule-pack JSON.',
          '$',
          { packPath }
        ),
      ],
    };
  }

  const stack: ParserContainerFrame[] = [];
  let rootValue: unknown = undefined;
  let hasRoot = false;
  let pos = skipWhitespace(text, 0);

  if (pos >= text.length) {
    return {
      ok: false,
      value: null,
      diagnostics: [
        createDiagnostic('KNOWLEDGE_INVALID_JSON', 'Empty JSON input.', '$', { packPath }),
      ],
    };
  }

  const fail = (diagnostic: RuleDiagnostic): JsonParseResult => ({
    ok: false,
    value: null,
    diagnostics: [diagnostic],
  });

  const currentPath = (): string => {
    if (stack.length === 0) return '$';
    const top = stack[stack.length - 1];
    if (top.kind === 'object') {
      return top.pendingKey !== undefined ? `${top.path}.${top.pendingKey}` : top.path;
    }
    return `${top.path}[${top.target.length}]`;
  };

  const attachValue = (val: unknown): void => {
    if (stack.length === 0) {
      rootValue = val;
      hasRoot = true;
      return;
    }
    const top = stack[stack.length - 1];
    if (top.kind === 'object') {
      const key = top.pendingKey!;
      Object.defineProperty(top.target, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      top.pendingKey = undefined;
      top.expecting = 'comma_or_end';
    } else {
      top.target.push(val);
      top.expecting = 'comma_or_end';
    }
  };

  while (true) {
    pos = skipWhitespace(text, pos);

    if (stack.length === 0) {
      if (hasRoot) {
        if (pos < text.length) {
          return fail(
            createDiagnostic(
              'KNOWLEDGE_INVALID_JSON',
              `Unexpected trailing token at offset ${pos}`,
              '$',
              { packPath }
            )
          );
        }
        return { ok: true, value: rootValue, diagnostics: [] };
      }
    } else {
      const top = stack[stack.length - 1];

      if (top.kind === 'object') {
        if (top.expecting === 'key_or_end') {
          if (pos >= text.length) {
            return fail(
              createDiagnostic('KNOWLEDGE_INVALID_JSON', 'Unexpected end of JSON object.', top.path, {
                packPath,
              })
            );
          }
          if (text.charCodeAt(pos) === 0x7d /* '}' */) {
            pos++;
            stack.pop();
            attachValue(top.target);
            continue;
          }
          if (text.charCodeAt(pos) !== 0x22 /* '"' */) {
            return fail(
              createDiagnostic(
                'KNOWLEDGE_INVALID_JSON',
                `Expected object property key string at offset ${pos}`,
                top.path,
                { packPath }
              )
            );
          }
          const strRes = scanJsonString(text, pos, top.path, packPath);
          if (!strRes.ok) return fail(strRes.diagnostic);
          pos = strRes.nextPos;
          const keyPath = `${top.path}.${strRes.value}`;
          if (top.seenKeys.has(strRes.value)) {
            return fail(
              createDiagnostic(
                'KNOWLEDGE_DUPLICATE_JSON_KEY',
                `Duplicate JSON object key "${strRes.value}" at ${keyPath}`,
                keyPath,
                { packPath }
              )
            );
          }
          top.seenKeys.add(strRes.value);
          top.pendingKey = strRes.value;
          top.expecting = 'colon';
          continue;
        }

        if (top.expecting === 'colon') {
          if (text.charCodeAt(pos) !== 0x3a /* ':' */) {
            return fail(
              createDiagnostic(
                'KNOWLEDGE_INVALID_JSON',
                `Expected ':' after object key at offset ${pos}`,
                currentPath(),
                { packPath }
              )
            );
          }
          pos++;
          top.expecting = 'value';
          continue;
        }

        if (top.expecting === 'comma_or_end') {
          if (pos >= text.length) {
            return fail(
              createDiagnostic('KNOWLEDGE_INVALID_JSON', 'Unexpected end of JSON object.', top.path, {
                packPath,
              })
            );
          }
          const ch = text.charCodeAt(pos);
          if (ch === 0x7d /* '}' */) {
            pos++;
            stack.pop();
            attachValue(top.target);
            continue;
          }
          if (ch === 0x2c /* ',' */) {
            pos++;
            pos = skipWhitespace(text, pos);
            if (text.charCodeAt(pos) === 0x7d /* '}' */) {
              return fail(
                createDiagnostic(
                  'KNOWLEDGE_INVALID_JSON',
                  `Trailing comma in JSON object at offset ${pos}`,
                  top.path,
                  { packPath }
                )
              );
            }
            top.expecting = 'key_or_end';
            continue;
          }
          return fail(
            createDiagnostic(
              'KNOWLEDGE_INVALID_JSON',
              `Expected ',' or '}' in JSON object at offset ${pos}`,
              top.path,
              { packPath }
            )
          );
        }
      } else {
        // Array frame
        if (top.expecting === 'value_or_end') {
          if (pos >= text.length) {
            return fail(
              createDiagnostic('KNOWLEDGE_INVALID_JSON', 'Unexpected end of JSON array.', top.path, {
                packPath,
              })
            );
          }
          if (text.charCodeAt(pos) === 0x5d /* ']' */) {
            pos++;
            stack.pop();
            attachValue(top.target);
            continue;
          }
        } else if (top.expecting === 'comma_or_end') {
          if (pos >= text.length) {
            return fail(
              createDiagnostic('KNOWLEDGE_INVALID_JSON', 'Unexpected end of JSON array.', top.path, {
                packPath,
              })
            );
          }
          const ch = text.charCodeAt(pos);
          if (ch === 0x5d /* ']' */) {
            pos++;
            stack.pop();
            attachValue(top.target);
            continue;
          }
          if (ch === 0x2c /* ',' */) {
            pos++;
            pos = skipWhitespace(text, pos);
            if (text.charCodeAt(pos) === 0x5d /* ']' */) {
              return fail(
                createDiagnostic(
                  'KNOWLEDGE_INVALID_JSON',
                  `Trailing comma in JSON array at offset ${pos}`,
                  top.path,
                  { packPath }
                )
              );
            }
            top.expecting = 'value_or_end';
            continue;
          }
          return fail(
            createDiagnostic(
              'KNOWLEDGE_INVALID_JSON',
              `Expected ',' or ']' in JSON array at offset ${pos}`,
              top.path,
              { packPath }
            )
          );
        }
      }
    }

    // Parse next JSON value at `pos`
    if (pos >= text.length) {
      return fail(
        createDiagnostic('KNOWLEDGE_INVALID_JSON', 'Unexpected end of JSON input.', currentPath(), {
          packPath,
        })
      );
    }

    const ch = text.charCodeAt(pos);
    const valPath = currentPath();

    if (ch === 0x7b /* '{' */) {
      if (stack.length + 1 > limits.maxJsonNestingDepth) {
        return fail(
          createDiagnostic(
            'KNOWLEDGE_JSON_DEPTH_EXCEEDED',
            `JSON nesting depth exceeds maximum of ${limits.maxJsonNestingDepth}.`,
            valPath,
            { packPath }
          )
        );
      }
      pos++;
      stack.push({
        kind: 'object',
        target: {},
        seenKeys: new Set<string>(),
        path: valPath,
        expecting: 'key_or_end',
      });
      continue;
    }

    if (ch === 0x5b /* '[' */) {
      if (stack.length + 1 > limits.maxJsonNestingDepth) {
        return fail(
          createDiagnostic(
            'KNOWLEDGE_JSON_DEPTH_EXCEEDED',
            `JSON nesting depth exceeds maximum of ${limits.maxJsonNestingDepth}.`,
            valPath,
            { packPath }
          )
        );
      }
      pos++;
      stack.push({
        kind: 'array',
        target: [],
        path: valPath,
        expecting: 'value_or_end',
      });
      continue;
    }

    if (ch === 0x22 /* '"' */) {
      const strRes = scanJsonString(text, pos, valPath, packPath);
      if (!strRes.ok) return fail(strRes.diagnostic);
      pos = strRes.nextPos;
      attachValue(strRes.value);
      continue;
    }

    if (ch === 0x2d /* '-' */ || (ch >= 0x30 && ch <= 0x39)) {
      const numRes = scanJsonNumber(text, pos, valPath, packPath);
      if (!numRes.ok) return fail(numRes.diagnostic);
      pos = numRes.nextPos;
      attachValue(numRes.value);
      continue;
    }

    if (text.startsWith('true', pos)) {
      pos += 4;
      attachValue(true);
      continue;
    }
    if (text.startsWith('false', pos)) {
      pos += 5;
      attachValue(false);
      continue;
    }
    if (text.startsWith('null', pos)) {
      pos += 4;
      attachValue(null);
      continue;
    }

    return fail(
      createDiagnostic(
        'KNOWLEDGE_INVALID_JSON',
        `Unexpected token '${text[pos]}' at offset ${pos}`,
        valPath,
        { packPath }
      )
    );
  }
}

/**
 * Safely read, UTF-8 decode, parse, and validate an explicit local rule-pack JSON file.
 */
export function loadRulePack(
  filePath: string,
  customLimits?: Partial<ValidationLimits>
): ValidationResult {
  const limits = resolveValidationLimits(customLimits);
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return {
      ok: false,
      pack: null,
      diagnostics: [
        createDiagnostic(
          'KNOWLEDGE_FILE_UNREADABLE',
          'Rule pack file path must be a non-empty string.',
          '$'
        ),
      ],
    };
  }

  let fd: number | undefined;
  let bytes: Buffer;
  try {
    // Stat before opening so non-regular files (e.g. POSIX named pipes/FIFOs) are rejected without blocking.
    const preStat = fs.statSync(filePath);
    if (!preStat.isFile()) {
      return {
        ok: false,
        pack: null,
        diagnostics: [
          createDiagnostic(
            'KNOWLEDGE_FILE_UNREADABLE',
            `Rule pack path is not a regular file: ${filePath}`,
            '$',
            { packPath: filePath }
          ),
        ],
      };
    }

    if (preStat.size > limits.maxPackBytes) {
      return {
        ok: false,
        pack: null,
        diagnostics: [
          createDiagnostic(
            'KNOWLEDGE_PACK_TOO_LARGE',
            `Rule pack file (${preStat.size} bytes) exceeds maximum allowed size of ${limits.maxPackBytes} bytes.`,
            '$',
            { packPath: filePath }
          ),
        ],
      };
    }

    const openFlags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    fd = fs.openSync(filePath, openFlags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return {
        ok: false,
        pack: null,
        diagnostics: [
          createDiagnostic(
            'KNOWLEDGE_FILE_UNREADABLE',
            `Rule pack path is not a regular file: ${filePath}`,
            '$',
            { packPath: filePath }
          ),
        ],
      };
    }

    if (stat.size > limits.maxPackBytes) {
      return {
        ok: false,
        pack: null,
        diagnostics: [
          createDiagnostic(
            'KNOWLEDGE_PACK_TOO_LARGE',
            `Rule pack file (${stat.size} bytes) exceeds maximum allowed size of ${limits.maxPackBytes} bytes.`,
            '$',
            { packPath: filePath }
          ),
        ],
      };
    }

    const maxRead = limits.maxPackBytes + 1;
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(Math.max(stat.size + 1, 1024), 65536));
    let totalBytes = 0;

    while (true) {
      const remainingAllowance = maxRead - totalBytes;
      if (remainingAllowance <= 0) break;
      const toRead = Math.min(scratch.length, remainingAllowance);
      const bytesRead = fs.readSync(fd, scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      totalBytes += bytesRead;
      if (totalBytes > limits.maxPackBytes) {
        return {
          ok: false,
          pack: null,
          diagnostics: [
            createDiagnostic(
              'KNOWLEDGE_PACK_TOO_LARGE',
              `Rule pack file exceeds maximum allowed size of ${limits.maxPackBytes} bytes.`,
              '$',
              { packPath: filePath }
            ),
          ],
        };
      }
    }

    bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
  } catch (err: any) {
    const code =
      err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
        ? 'KNOWLEDGE_FILE_NOT_FOUND'
        : 'KNOWLEDGE_FILE_UNREADABLE';
    return {
      ok: false,
      pack: null,
      diagnostics: [
        createDiagnostic(
          code,
          err?.message || `Failed to read rule pack file: ${filePath}`,
          '$',
          { packPath: filePath }
        ),
      ],
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (err: any) {
    return {
      ok: false,
      pack: null,
      diagnostics: [
        createDiagnostic(
          'KNOWLEDGE_INVALID_UTF8',
          `Rule pack contains invalid UTF-8 bytes: ${err?.message || 'decode error'}`,
          '$',
          { packPath: filePath }
        ),
      ],
    };
  }

  const parsed = parseRulePackJson(text, { limits, packPath: filePath });
  if (!parsed.ok) {
    return {
      ok: false,
      pack: null,
      diagnostics: parsed.diagnostics,
    };
  }

  return validateRulePack(parsed.value, { limits, packPath: filePath });
}

/**
 * Resolve the bundled runtime v0.2 structural rule-pack JSON asset path.
 * Prioritizes `dist/rules/structural-v0.2.json` when running compiled output,
 * falling back to `rules/structural-v0.2.json` in uncompiled source/test runs.
 */
export function resolveDefaultShadowRulePackPath(): string {
  const candidates = [
    path.resolve(__dirname, '../rules/structural-v0.2.json'),
    path.resolve(__dirname, '../../rules/structural-v0.2.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

/**
 * Resolve the bundled runtime contextual kb004 rule-pack JSON asset path.
 * Prioritizes `dist/rules/contextual-kb004.json` when running compiled output,
 * falling back to `rules/contextual-kb004.json` in uncompiled source/test runs.
 */
export function resolveDefaultKnowledgeRulePackPath(): string {
  const candidates = [
    path.resolve(__dirname, '../rules/contextual-kb004.json'),
    path.resolve(__dirname, '../../rules/contextual-kb004.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

function loadBundledPack(
  resolvedPath: string,
  getBundledData: () => unknown | null
): ValidationResult {
  if (fs.existsSync(resolvedPath)) {
    return loadRulePack(resolvedPath);
  }
  const bundled = getBundledData();
  if (bundled !== null) {
    return validateRulePack(bundled, { packPath: resolvedPath });
  }
  return loadRulePack(resolvedPath);
}

/**
 * Load and validate the bundled production contextual kb004 rule pack from disk
 * when available, or from bundler-inlined JSON assets in bundled environments.
 */
export function loadBundledDefaultKnowledgeRulePack(): ValidationResult {
  return loadBundledPack(
    resolveDefaultKnowledgeRulePackPath(),
    getBundledContextualRulePackData
  );
}

/**
 * Load and validate the bundled structural v0.2 rule pack from disk or inlined bundle assets.
 */
export function loadBundledDefaultShadowRulePack(): ValidationResult {
  return loadBundledPack(
    resolveDefaultShadowRulePackPath(),
    getBundledStructuralRulePackData
  );
}
