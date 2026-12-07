import path from 'node:path';
import type { CommandExecutionResult } from './runner';

export type ValidationDiagnosticCategory =
  | 'typescript'
  | 'javascript'
  | 'module'
  | 'command'
  | 'timeout';

export interface TranslatedValidationDiagnostic {
  readonly code?: string;
  readonly category: ValidationDiagnosticCategory;
  readonly severity: 'error' | 'warning';
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly originalMessage: string;
  readonly plainEnglish: string;
  readonly suggestion: string;
}

interface TsMappingRule {
  readonly pattern: RegExp;
  readonly translate: (match: RegExpMatchArray, original: string) => {
    plainEnglish: string;
    suggestion: string;
  };
}

const TS_ERROR_MAPPINGS: ReadonlyMap<string, TsMappingRule> = new Map([
  [
    'TS2304',
    {
      pattern: /Cannot find name '([^']+)'/,
      translate: (m) => ({
        plainEnglish: `The name "${m[1]}" is used here, but it has not been declared or imported.`,
        suggestion: `Declare "${m[1]}", import it from the right module, or check for a spelling typo.`,
      }),
    },
  ],
  [
    'TS2307',
    {
      pattern: /Cannot find module '([^']+)'/,
      translate: (m) => ({
        plainEnglish: `The module or type declaration "${m[1]}" could not be found.`,
        suggestion: `Check the import path, ensure "${m[1]}" is declared in package.json, or add type declarations if needed.`,
      }),
    },
  ],
  [
    'TS2322',
    {
      pattern: /Type '([^']+)' is not assignable to type '([^']+)'/,
      translate: (m) => ({
        plainEnglish: `A value of type "${m[1]}" cannot be assigned where "${m[2]}" is expected.`,
        suggestion: `Adjust or convert the value to match "${m[2]}", or update the target type definition.`,
      }),
    },
  ],
  [
    'TS2339',
    {
      pattern: /Property '([^']+)' does not exist on type '([^']+)'/,
      translate: (m) => ({
        plainEnglish: `The property "${m[1]}" does not exist on type "${m[2]}".`,
        suggestion: `Check "${m[1]}" for typos, narrow the type first, or add "${m[1]}" to "${m[2]}".`,
      }),
    },
  ],
  [
    'TS2345',
    {
      pattern: /Argument of type '([^']+)' is not assignable to parameter of type '([^']+)'/,
      translate: (m) => ({
        plainEnglish: `An argument of type "${m[1]}" was passed, but the parameter expects "${m[2]}".`,
        suggestion: `Pass a value compatible with "${m[2]}" or update the function parameter type.`,
      }),
    },
  ],
  [
    'TS2551',
    {
      pattern: /Property '([^']+)' does not exist on type '([^']+)'\. Did you mean '([^']+)'\?/,
      translate: (m) => ({
        plainEnglish: `Property "${m[1]}" does not exist on "${m[2]}" (similar property "${m[3]}" exists).`,
        suggestion: `Replace "${m[1]}" with "${m[3]}" if intended, or declare "${m[1]}" on the type.`,
      }),
    },
  ],
  [
    'TS2554',
    {
      pattern: /Expected (\d+(?:-\d+)?) arguments?, but got (\d+)/,
      translate: (m) => ({
        plainEnglish: `This call passes ${m[2]} argument(s), but the function expects ${m[1]}.`,
        suggestion: 'Update the call arguments or function signature so the parameter count matches.',
      }),
    },
  ],
  [
    'TS2741',
    {
      pattern: /Property '([^']+)' is missing in type '([^']+)' but required in type '([^']+)'/,
      translate: (m) => ({
        plainEnglish: `Required property "${m[1]}" is missing from "${m[2]}" when used as "${m[3]}".`,
        suggestion: `Provide "${m[1]}" on the object or mark it optional on "${m[3]}" if appropriate.`,
      }),
    },
  ],
  [
    'TS7006',
    {
      pattern: /Parameter '([^']+)' implicitly has an 'any' type/,
      translate: (m) => ({
        plainEnglish: `Parameter "${m[1]}" has no explicit type annotation, so strict TypeScript rejects implicit "any".`,
        suggestion: `Add an explicit type annotation to parameter "${m[1]}".`,
      }),
    },
  ],
  [
    'TS18046',
    {
      pattern: /'([^']+)' is of type 'unknown'/,
      translate: (m) => ({
        plainEnglish: `Value "${m[1]}" has type "unknown", so TypeScript requires checking its type before use.`,
        suggestion: `Narrow "${m[1]}" with typeof, instanceof, or a type guard before reading properties or calling it.`,
      }),
    },
  ],
  [
    'TS2571',
    {
      pattern: /Object is of type 'unknown'/,
      translate: () => ({
        plainEnglish: 'This value has type "unknown" and cannot be accessed without narrowing first.',
        suggestion: 'Validate the runtime shape using typeof, instanceof, or a type guard first.',
      }),
    },
  ],
  [
    'TS2531',
    {
      pattern: /Object is possibly 'null'/,
      translate: () => ({
        plainEnglish: 'This value can be null at runtime, so direct property access or call is unsafe.',
        suggestion: 'Guard against null first, or use optional chaining (?.) / nullish coalescing (??).',
      }),
    },
  ],
  [
    'TS2532',
    {
      pattern: /Object is possibly 'undefined'/,
      translate: () => ({
        plainEnglish: 'This value can be undefined at runtime, so direct property access or call is unsafe.',
        suggestion: 'Check that the value is defined first, or use optional chaining (?.) / nullish coalescing (??).',
      }),
    },
  ],
  [
    'TS18047',
    {
      pattern: /'([^']+)' is possibly 'null'/,
      translate: (m) => ({
        plainEnglish: `"${m[1]}" may be null at runtime.`,
        suggestion: `Check \`if (${m[1]} !== null)\` or use optional chaining (?.) before accessing "${m[1]}".`,
      }),
    },
  ],
  [
    'TS18048',
    {
      pattern: /'([^']+)' is possibly 'undefined'/,
      translate: (m) => ({
        plainEnglish: `"${m[1]}" may be undefined at runtime.`,
        suggestion: `Check \`if (${m[1]} !== undefined)\` or use optional chaining (?.) before accessing "${m[1]}".`,
      }),
    },
  ],
]);

function normalizeDisplayPath(filePath: string, cwd: string): string {
  const cleaned = filePath.trim();
  if (path.isAbsolute(cleaned)) {
    const rel = path.relative(cwd, cleaned);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return cleaned.replace(/\\/g, '/');
}

export function translateTypeScriptError(
  code: string,
  rawMessage: string
): { plainEnglish: string; suggestion: string } {
  const mapping = TS_ERROR_MAPPINGS.get(code);
  if (mapping) {
    const match = rawMessage.match(mapping.pattern);
    if (match) {
      return mapping.translate(match, rawMessage);
    }
  }

  if (/^TS1\d{3}$/.test(code)) {
    return {
      plainEnglish: `TypeScript syntax error (${code}): ${rawMessage}`,
      suggestion:
        'Check for missing brackets, quotes, commas, or malformed syntax near the reported line.',
    };
  }

  return {
    plainEnglish: `TypeScript check failed (${code}): ${rawMessage}`,
    suggestion: 'Inspect the reported file location and resolve the TypeScript compiler error.',
  };
}

export function translateJavaScriptError(rawMessage: string): {
  code?: string;
  category: ValidationDiagnosticCategory;
  plainEnglish: string;
  suggestion: string;
} {
  const moduleNotFoundMatch =
    rawMessage.match(/Cannot find module '([^']+)'/) ??
    rawMessage.match(/Cannot find package '([^']+)' imported from/);
  if (moduleNotFoundMatch || rawMessage.includes('ERR_MODULE_NOT_FOUND')) {
    const modName = moduleNotFoundMatch?.[1] ?? 'requested module';
    return {
      code: 'ERR_MODULE_NOT_FOUND',
      category: 'module',
      plainEnglish: `Node.js could not locate module "${modName}".`,
      suggestion: `Verify the relative file path or ensure "${modName}" is installed in node_modules.`,
    };
  }

  if (/SyntaxError:/i.test(rawMessage)) {
    const detail = rawMessage.replace(/^.*SyntaxError:\s*/i, '').trim();
    return {
      code: 'SyntaxError',
      category: 'javascript',
      plainEnglish: `JavaScript syntax error: ${detail || 'the file contains invalid syntax.'}`,
      suggestion: 'Check for missing brackets, parentheses, quotes, or invalid tokens around this line.',
    };
  }

  const refUndef = rawMessage.match(/ReferenceError:\s*([A-Za-z0-9_$]+) is not defined/i);
  if (refUndef) {
    return {
      code: 'ReferenceError',
      category: 'javascript',
      plainEnglish: `Identifier "${refUndef[1]}" is referenced, but it is not declared in scope.`,
      suggestion: `Import or declare "${refUndef[1]}" before referencing it, or fix the spelling.`,
    };
  }

  const refTdz = rawMessage.match(/ReferenceError:\s*Cannot access '([^']+)' before initialization/i);
  if (refTdz) {
    return {
      code: 'ReferenceError',
      category: 'javascript',
      plainEnglish: `"${refTdz[1]}" was accessed before its let/const/class declaration finished initializing.`,
      suggestion: `Move the access below the declaration of "${refTdz[1]}" or break circular module evaluation.`,
    };
  }

  const propNull = rawMessage.match(
    /TypeError:\s*Cannot read properties of (undefined|null)(?: \(reading '([^']+)'\))?/i
  );
  if (propNull) {
    const propText = propNull[2] ? ` property "${propNull[2]}"` : ' a property';
    return {
      code: 'TypeError',
      category: 'javascript',
      plainEnglish: `Runtime tried to read${propText} from ${propNull[1]}.`,
      suggestion: `Ensure the object exists before accessing${propText}, or guard with optional chaining (?.).`,
    };
  }

  const notFn = rawMessage.match(/TypeError:\s*([^\n]+?) is not a function/i);
  if (notFn) {
    return {
      code: 'TypeError',
      category: 'javascript',
      plainEnglish: `Code tried to call "${notFn[1]}" as a function, but its runtime value is not callable.`,
      suggestion: `Verify the import/export shape and ensure "${notFn[1]}" is a function before calling it.`,
    };
  }

  if (/TypeError:\s*Assignment to constant variable/i.test(rawMessage)) {
    return {
      code: 'TypeError',
      category: 'javascript',
      plainEnglish: 'Code attempted to reassign a variable declared with `const`.',
      suggestion: 'Change `const` to `let` if reassignment is intentional, or assign to a new variable.',
    };
  }

  if (/RangeError:/i.test(rawMessage)) {
    const detail = rawMessage.replace(/^.*RangeError:\s*/i, '').trim();
    return {
      code: 'RangeError',
      category: 'javascript',
      plainEnglish: `Runtime range limit exceeded: ${detail}`,
      suggestion: 'Check for infinite recursion, oversized allocations, or invalid numeric bounds.',
    };
  }

  return {
    category: 'javascript',
    plainEnglish: `Execution failed: ${rawMessage}`,
    suggestion: 'Inspect the original error output and reported file location to fix the failure.',
  };
}

/**
 * Parse stdout/stderr from a local compiler, runtime, build, or test command into
 * deterministic plain-English diagnostics while preserving original error messages
 * and file locations.
 */
export function translateCommandOutput(
  result: CommandExecutionResult
): TranslatedValidationDiagnostic[] {
  if (result.timedOut) {
    return [
      {
        code: 'COMMAND_TIMEOUT',
        category: 'timeout',
        severity: 'error',
        originalMessage: `Command "${result.command}" timed out after ${result.durationMs}ms.`,
        plainEnglish: `The validation command did not finish before the timeout (${result.durationMs}ms).`,
        suggestion:
          'Check for hanging watches/servers in the command, or raise --validate-timeout.',
      },
    ];
  }

  if (result.passed) {
    return [];
  }

  const combined = [result.stderr, result.stdout, result.spawnError]
    .filter((s): s is string => Boolean(s && s.trim().length > 0))
    .join('\n');
  const lines = combined.split(/\r?\n/);
  const diagnostics: TranslatedValidationDiagnostic[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (diag: TranslatedValidationDiagnostic) => {
    const key = `${diag.code ?? ''}|${diag.file ?? ''}|${diag.line ?? ''}|${diag.column ?? ''}|${diag.originalMessage}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    diagnostics.push(diag);
  };

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i].trimEnd();
    if (!lineText) continue;

    // 1. TypeScript tsc output:
    // Format A: file.ts(12,5): error TS2322: ...
    // Format B: file.ts:12:5 - error TS2322: ...
    const tscParen = lineText.match(
      /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/
    );
    const tscColon = !tscParen
      ? lineText.match(/^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s*(.+)$/)
      : null;
    const tscMatch = tscParen ?? tscColon;
    if (tscMatch) {
      const file = normalizeDisplayPath(tscMatch[1], result.cwd);
      const lineNum = parseInt(tscMatch[2], 10);
      const colNum = parseInt(tscMatch[3], 10);
      const severity = tscMatch[4] === 'warning' ? 'warning' : 'error';
      const code = tscMatch[5];
      const msg = tscMatch[6].trim();
      const translated = translateTypeScriptError(code, msg);
      pushUnique({
        code,
        category: 'typescript',
        severity,
        file,
        line: lineNum,
        column: colNum,
        originalMessage: `${code}: ${msg}`,
        plainEnglish: translated.plainEnglish,
        suggestion: translated.suggestion,
      });
      continue;
    }

    // 2. Node.js / JS Error line: `SyntaxError: ...`, `ReferenceError: ...`, `TypeError: ...`, `RangeError: ...`, `Error: Cannot find module ...`
    if (
      /^(?:[A-Za-z]+Error|Error):\s+/.test(lineText.trim()) ||
      lineText.includes('ERR_MODULE_NOT_FOUND')
    ) {
      const errMsg = lineText.trim();
      let locFile: string | undefined;
      let locLine: number | undefined;
      let locCol: number | undefined;

      // Look backward for `node --check` header `path/file.js:12`
      for (let back = i - 1; back >= Math.max(0, i - 6); back--) {
        const prev = lines[back].trim();
        const checkLoc = prev.match(/^([^(].+?):(\d+)(?::(\d+))?$/);
        if (checkLoc && !prev.startsWith('at ')) {
          locFile = normalizeDisplayPath(checkLoc[1], result.cwd);
          locLine = parseInt(checkLoc[2], 10);
          if (checkLoc[3]) locCol = parseInt(checkLoc[3], 10);
          break;
        }
      }

      // Or look forward for stack frame `at ... (file:line:col)` or `at file:line:col`
      if (!locFile) {
        for (let fwd = i + 1; fwd < Math.min(lines.length, i + 6); fwd++) {
          const next = lines[fwd].trim();
          const frame =
            next.match(/at\s+.*?\((.+?):(\d+):(\d+)\)$/) ??
            next.match(/^at\s+(.+?):(\d+):(\d+)$/);
          if (frame && !frame[1].startsWith('node:')) {
            const rawFramePath = frame[1].startsWith('file:///')
              ? /^file:\/\/\/[A-Za-z]:/.test(frame[1])
                ? frame[1].slice('file:///'.length)
                : frame[1].slice('file://'.length)
              : frame[1];
            locFile = normalizeDisplayPath(rawFramePath, result.cwd);
            locLine = parseInt(frame[2], 10);
            locCol = parseInt(frame[3], 10);
            break;
          }
        }
      }

      const translated = translateJavaScriptError(errMsg);
      pushUnique({
        ...(translated.code ? { code: translated.code } : {}),
        category: translated.category,
        severity: 'error',
        ...(locFile ? { file: locFile } : {}),
        ...(locLine !== undefined ? { line: locLine } : {}),
        ...(locCol !== undefined ? { column: locCol } : {}),
        originalMessage: errMsg,
        plainEnglish: translated.plainEnglish,
        suggestion: translated.suggestion,
      });
    }
  }

  if (diagnostics.length === 0) {
    const trimmedFallback = combined.trim().split(/\r?\n/).slice(-5).join('\n');
    const summaryMsg =
      result.spawnError ??
      (trimmedFallback || `Command exited with code ${String(result.exitCode)}`);
    pushUnique({
      category: 'command',
      severity: 'error',
      originalMessage: summaryMsg,
      plainEnglish: `Validation command "${result.command}" failed with exit code ${String(result.exitCode)}.`,
      suggestion: 'Review the original command output to inspect the build, test, or compiler error.',
    });
  }

  return diagnostics;
}
