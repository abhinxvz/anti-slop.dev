import type { RuleDiagnostic, RuleDiagnosticCode } from './types';

export function createDiagnostic(
  code: RuleDiagnosticCode,
  message: string,
  path: string,
  options?: { ruleId?: string; packPath?: string }
): RuleDiagnostic {
  return Object.freeze({
    code,
    message,
    path,
    ...(options?.ruleId !== undefined ? { ruleId: options.ruleId } : {}),
    ...(options?.packPath !== undefined ? { packPath: options.packPath } : {}),
  });
}

export function attachPackPath(
  diagnostics: readonly RuleDiagnostic[],
  packPath?: string
): readonly RuleDiagnostic[] {
  if (!packPath) {
    return Object.freeze([...diagnostics]);
  }
  return Object.freeze(
    diagnostics.map((d) =>
      d.packPath === packPath ? d : Object.freeze({ ...d, packPath })
    )
  );
}

/**
 * Format an untrusted JS value for diagnostic messages without invoking
 * arbitrary `.toString()`, `.valueOf()`, or `[Symbol.toPrimitive]` methods.
 */
export function formatUntrustedValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  switch (typeof value) {
    case 'string': {
      const truncated = value.length > 64 ? `${value.slice(0, 64)}...` : value;
      return JSON.stringify(truncated);
    }
    case 'number':
      if (Number.isFinite(value)) {
        return Object.is(value, -0) ? '-0' : String(value);
      }
      return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'bigint':
      return `${value.toString()}n`;
    case 'symbol':
      return '[symbol]';
    case 'function':
      return '[function]';
    case 'object':
      return Array.isArray(value) ? `[array(${value.length})]` : '[object]';
    default:
      return '[unknown]';
  }
}
