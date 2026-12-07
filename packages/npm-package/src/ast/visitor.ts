import type { Module } from '@swc/core';

const UTF8_BOM_CHAR_CODE = 0xfeff;
const UTF8_BOM_BYTE_LENGTH = 3;

/**
 * Raw SWC 1-based UTF-8 byte span.
 */
export interface SwcSpan {
  start: number;
  end: number;
}

/**
 * Discriminated result of validating an SWC AST span.
 */
export type SpanValidationResult =
  | { status: 'valid'; span: SwcSpan }
  | { status: 'missing' }
  | { status: 'invalid'; reason: string };

/**
 * Precomputed line-start byte offsets and UTF-8 <-> UTF-16 mapping
 * for accurate SWC span conversion.
 */
export interface LineMap {
  /** 0-based UTF-8 byte offset where each line starts */
  lineStarts: number[];
  /** Original source text */
  source: string;
  /** UTF-8 byte buffer of source */
  buffer: Buffer;
  /** Maps UTF-8 byte index -> 0-based UTF-16 string index */
  byteToChar: Int32Array;
  /** Byte length of a single leading UTF-8 BOM stripped by SWC (0 or 3) */
  bomByteOffset?: number;
}

function getBomByteOffset(lineMap: LineMap): number {
  if (typeof lineMap.bomByteOffset === 'number') {
    return lineMap.bomByteOffset;
  }
  return lineMap.source.charCodeAt(0) === UTF8_BOM_CHAR_CODE ? UTF8_BOM_BYTE_LENGTH : 0;
}

/**
 * Build a line and byte-to-char map from source text.
 * SWC spans are 1-based UTF-8 byte offsets (after stripping a single leading UTF-8 BOM if present),
 * whereas JS strings use 0-based UTF-16 code units of the original source.
 */
export function buildLineMap(source: string): LineMap {
  const buffer = Buffer.from(source, 'utf8');
  const byteToChar = new Int32Array(buffer.length + 1);
  const lineStarts: number[] = [0];
  const bomByteOffset =
    source.charCodeAt(0) === UTF8_BOM_CHAR_CODE ? UTF8_BOM_BYTE_LENGTH : 0;

  let byteIdx = 0;
  for (let charIdx = 0; charIdx < source.length; ) {
    const codePoint = source.codePointAt(charIdx)!;
    const charLen = codePoint > 0xffff ? 2 : 1;
    const byteLen =
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;

    if (codePoint === 10 /* '\n' */) {
      lineStarts.push(byteIdx + 1);
    }

    for (let b = 0; b < byteLen && byteIdx + b <= buffer.length; b++) {
      byteToChar[byteIdx + b] = charIdx;
    }

    byteIdx += byteLen;
    charIdx += charLen;
  }
  byteToChar[buffer.length] = source.length;

  return { lineStarts, source, buffer, byteToChar, bomByteOffset };
}

function isUtf8ContinuationByte(lineMap: LineMap, byteOffset: number): boolean {
  return (
    byteOffset >= 0 &&
    byteOffset < lineMap.buffer.length &&
    (lineMap.buffer[byteOffset] & 0xc0) === 0x80
  );
}

/**
 * Validate an SWC span, distinguishing missing spans from malformed/out-of-bounds spans.
 */
export function validateSwcSpan(
  span: unknown,
  lineMap?: LineMap
): SpanValidationResult {
  if (span === null || span === undefined) {
    return { status: 'missing' };
  }
  if (typeof span !== 'object' || Array.isArray(span)) {
    return { status: 'invalid', reason: 'Span must be a non-null object' };
  }

  const record = span as Record<string, unknown>;
  const start = Object.prototype.hasOwnProperty.call(record, 'start')
    ? record.start
    : undefined;
  const end = Object.prototype.hasOwnProperty.call(record, 'end')
    ? record.end
    : undefined;

  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end)
  ) {
    return {
      status: 'invalid',
      reason: 'Span start and end must be finite safe integers',
    };
  }

  if (start < 1) {
    return { status: 'invalid', reason: `Span start (${start}) must be >= 1` };
  }

  if (end < start) {
    return {
      status: 'invalid',
      reason: `Span end (${end}) must be >= span start (${start})`,
    };
  }

  if (lineMap) {
    const bomBytes = getBomByteOffset(lineMap);
    const maxSwcOffset = lineMap.buffer.length - bomBytes + 1;
    if (end > maxSwcOffset) {
      return {
        status: 'invalid',
        reason: `Span end (${end}) exceeds source byte limit (${maxSwcOffset})`,
      };
    }

    const startByte = start - 1 + bomBytes;
    const endByte = end - 1 + bomBytes;
    if (isUtf8ContinuationByte(lineMap, startByte)) {
      return {
        status: 'invalid',
        reason: `Span start (${start}) points inside a multibyte UTF-8 character`,
      };
    }
    if (isUtf8ContinuationByte(lineMap, endByte)) {
      return {
        status: 'invalid',
        reason: `Span end (${end}) points inside a multibyte UTF-8 character`,
      };
    }
  }

  return { status: 'valid', span: { start, end } };
}

function swcOffsetToBufferByteOffset(lineMap: LineMap, swcOffset: number): number {
  if (!Number.isSafeInteger(swcOffset) || swcOffset < 1) {
    throw new RangeError(`Invalid SWC byte offset: ${String(swcOffset)}`);
  }

  const bomBytes = getBomByteOffset(lineMap);
  const byteOffset = swcOffset - 1 + bomBytes;
  if (byteOffset < bomBytes || byteOffset > lineMap.buffer.length) {
    throw new RangeError(
      `SWC byte offset ${swcOffset} (mapped byte ${byteOffset}) is out of bounds [0..${lineMap.buffer.length}]`
    );
  }

  if (isUtf8ContinuationByte(lineMap, byteOffset)) {
    throw new RangeError(
      `SWC byte offset ${swcOffset} (mapped byte ${byteOffset}) points inside a multibyte UTF-8 character`
    );
  }

  return byteOffset;
}

/**
 * Convert an SWC 1-based byte offset to a 0-based UTF-16 character index.
 * Throws RangeError on invalid or out-of-bounds offsets rather than silently clamping.
 */
export function swcOffsetToCharIndex(lineMap: LineMap, swcOffset: number): number {
  const byteOffset = swcOffsetToBufferByteOffset(lineMap, swcOffset);
  return lineMap.byteToChar[byteOffset] ?? lineMap.source.length;
}

/**
 * Convert a validated SWC span `{ start, end }` to 0-based UTF-16 `{ start, end }` character indices.
 * Throws RangeError if the span is missing or invalid.
 */
export function swcSpanToCharRange(
  lineMap: LineMap,
  span: SwcSpan
): { start: number; end: number } {
  const validation = validateSwcSpan(span, lineMap);
  if (validation.status !== 'valid') {
    throw new RangeError(
      validation.status === 'missing'
        ? 'Missing SWC span'
        : `Invalid SWC span: ${validation.reason}`
    );
  }

  return {
    start: swcOffsetToCharIndex(lineMap, validation.span.start),
    end: swcOffsetToCharIndex(lineMap, validation.span.end),
  };
}

/**
 * Safely convert an SWC span to a 0-based UTF-16 character range, returning null if missing or invalid.
 */
export function trySwcSpanToCharRange(
  lineMap: LineMap,
  span: unknown
): { start: number; end: number } | null {
  const validation = validateSwcSpan(span, lineMap);
  if (validation.status !== 'valid') {
    return null;
  }

  return {
    start: swcOffsetToCharIndex(lineMap, validation.span.start),
    end: swcOffsetToCharIndex(lineMap, validation.span.end),
  };
}

/**
 * Compute a safe line-deletion range if the span is the only content on its line,
 * otherwise delete just the span itself.
 */
export function getStatementRemovalRange(
  lineMap: LineMap,
  span: SwcSpan
): { start: number; end: number } {
  const { start, end } = swcSpanToCharRange(lineMap, span);
  const src = lineMap.source;

  // Include optional trailing semicolon if not already inside span
  let adjustedEnd = end;
  while (adjustedEnd < src.length && (src[adjustedEnd] === ' ' || src[adjustedEnd] === '\t')) {
    adjustedEnd++;
  }
  if (src[adjustedEnd] === ';') {
    adjustedEnd++;
  } else {
    adjustedEnd = end;
  }

  // Check if nothing else precedes on this line
  let lineStart = start;
  while (lineStart > 0 && src[lineStart - 1] !== '\n') {
    if (src[lineStart - 1] !== ' ' && src[lineStart - 1] !== '\t') {
      return { start, end: adjustedEnd };
    }
    lineStart--;
  }

  // Check if nothing else follows on this line (optional trailing whitespace)
  let lineEnd = adjustedEnd;
  while (lineEnd < src.length && (src[lineEnd] === ' ' || src[lineEnd] === '\t')) {
    lineEnd++;
  }
  if (lineEnd === src.length || src[lineEnd] === '\n' || src[lineEnd] === '\r') {
    if (src[lineEnd] === '\r' && src[lineEnd + 1] === '\n') {
      lineEnd += 2;
    } else if (src[lineEnd] === '\n') {
      lineEnd += 1;
    }
    return { start: lineStart, end: lineEnd };
  }

  return { start, end: adjustedEnd };
}

/**
 * Safely compute a statement removal range, returning null if the span is missing or invalid.
 */
export function tryGetStatementRemovalRange(
  lineMap: LineMap,
  span: unknown
): { start: number; end: number } | null {
  const validation = validateSwcSpan(span, lineMap);
  if (validation.status !== 'valid') {
    return null;
  }
  return getStatementRemovalRange(lineMap, validation.span);
}

/**
 * Convert an SWC 1-based byte offset to a 1-based line and 1-based column.
 * Throws RangeError on invalid or out-of-bounds offsets.
 */
export function offsetToLineColumn(
  lineMap: LineMap,
  swcOffset: number
): { line: number; column: number } {
  const { lineStarts } = lineMap;
  const byteOffset = swcOffsetToBufferByteOffset(lineMap, swcOffset);

  // Binary search for the line containing this byte offset
  let low = 0;
  let high = lineStarts.length - 1;

  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (lineStarts[mid] <= byteOffset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  const lineStartChar = lineMap.byteToChar[lineStarts[low]] ?? 0;
  const targetChar = lineMap.byteToChar[byteOffset] ?? lineMap.source.length;

  return {
    line: low + 1,
    column: targetChar - lineStartChar + 1,
  };
}

/**
 * Safely convert an SWC span to a 1-based SourceLocation, returning null if missing or invalid.
 */
export function trySpanToSourceLocation(
  lineMap: LineMap,
  span: unknown,
  filePath: string
): { file: string; line: number; column: number; endLine: number; endColumn: number } | null {
  const validation = validateSwcSpan(span, lineMap);
  if (validation.status !== 'valid') {
    return null;
  }

  const startLoc = offsetToLineColumn(lineMap, validation.span.start);
  const endLoc = offsetToLineColumn(lineMap, validation.span.end);

  return {
    file: filePath,
    line: startLoc.line,
    column: startLoc.column,
    endLine: endLoc.line,
    endColumn: endLoc.column,
  };
}

/**
 * Check whether an arbitrary JS value is a typed SWC AST node
 * (non-null non-array object with an own non-empty string `type` property).
 */
export function isAstNode(value: unknown): value is Record<string, any> & { type: string } {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, 'type') &&
    typeof (value as Record<string, unknown>).type === 'string' &&
    ((value as Record<string, unknown>).type as string).length > 0
  );
}

/**
 * Callback invoked for each AST node during traversal.
 * Note: `parent` is the immediate enclosing object (which may be an untyped SWC wrapper).
 */
export type VisitorCallback = (node: any, parent: any | null) => void;

/**
 * Contextual metadata passed to `visitAstWithContext` callbacks.
 */
export interface AstTraversalContext {
  /** Immediate enclosing object (may be an untyped SWC wrapper such as ExprOrSpread) */
  rawParent: any | null;
  /** Nearest enclosing typed AST node (with own non-empty string `type`), or null at root */
  nearestTypedParent: any | null;
  /** 0-based object nesting depth from root */
  depth: number;
}

export type ContextualVisitorCallback = (
  node: Record<string, any> & { type: string },
  context: AstTraversalContext
) => boolean | void;

export interface AstTraversalStats {
  visitedTypedNodes: number;
  visitedUntypedObjects: number;
  visitedArrays: number;
  traversalSteps: number;
}

export interface VisitAstOptions {
  /** Optional maximum object nesting depth before pruning */
  maxDepth?: number;
  /** Optional maximum total traversal steps across typed nodes, untyped wrappers, keys, and array items */
  maxSteps?: number;
  /** Optional hook invoked when `maxDepth` is exceeded */
  onMaxDepthExceeded?: (node: unknown, depth: number) => void;
  /** Optional hook invoked when `maxSteps` is exceeded */
  onMaxStepsExceeded?: (steps: number, depth: number) => void;
  /** Optional hook invoked when a cyclic object/array reference is encountered */
  onCycleDetected?: (node: unknown, depth: number) => void;
  /** Optional mutable sink populated with traversal step statistics */
  traversalStats?: AstTraversalStats;
}

type TraversalFrame =
  | {
      kind: 'object';
      node: Record<string, any>;
      keys: string[];
      idx: number;
      childRawParent: Record<string, any>;
      childTypedParent: any | null;
      childDepth: number;
    }
  | {
      kind: 'array';
      arr: unknown[];
      rawParent: any | null;
      nearestTypedParent: any | null;
      depth: number;
      idx: number;
    };

function traverseAstIterative(
  root: unknown,
  onNode: (
    node: Record<string, any> & { type: string },
    rawParent: any | null,
    nearestTypedParent: any | null,
    depth: number
  ) => boolean | void,
  options?: VisitAstOptions
): void {
  const stats = options?.traversalStats;
  if (stats) {
    stats.visitedTypedNodes = 0;
    stats.visitedUntypedObjects = 0;
    stats.visitedArrays = 0;
    stats.traversalSteps = 0;
  }

  if (root === null || root === undefined || typeof root !== 'object') {
    return;
  }

  const maxDepth = options?.maxDepth;
  const maxSteps = options?.maxSteps;
  const ancestors = new Set<object>();
  const stack: TraversalFrame[] = [];
  let steps = 0;
  let visitedTypedNodes = 0;
  let visitedUntypedObjects = 0;
  let visitedArrays = 0;
  let aborted = false;

  const chargeStep = (depth: number): boolean => {
    steps++;
    if (maxSteps !== undefined && steps > maxSteps) {
      aborted = true;
      options?.onMaxStepsExceeded?.(steps, depth);
      return false;
    }
    return true;
  };

  const pushValue = (
    val: unknown,
    rawParent: any | null,
    nearestTypedParent: any | null,
    depth: number
  ): void => {
    if (aborted || val === null || val === undefined || typeof val !== 'object') {
      return;
    }
    if (ancestors.has(val)) {
      options?.onCycleDetected?.(val, depth);
      return;
    }
    if (maxDepth !== undefined && depth > maxDepth) {
      options?.onMaxDepthExceeded?.(val, depth);
      return;
    }
    if (!chargeStep(depth)) {
      return;
    }

    if (Array.isArray(val)) {
      visitedArrays++;
      if (val.length === 0) {
        return;
      }
      ancestors.add(val);
      stack.push({
        kind: 'array',
        arr: val,
        rawParent,
        nearestTypedParent,
        depth,
        idx: 0,
      });
      return;
    }

    const obj = val as Record<string, any>;
    const typed = isAstNode(obj);
    if (typed) {
      visitedTypedNodes++;
      const shouldDescend = onNode(obj, rawParent, nearestTypedParent, depth);
      if (aborted || shouldDescend === false) {
        return;
      }
    } else {
      visitedUntypedObjects++;
    }

    const keys = Object.keys(obj);
    if (keys.length === 0) {
      return;
    }

    ancestors.add(obj);
    stack.push({
      kind: 'object',
      node: obj,
      keys,
      idx: 0,
      childRawParent: obj,
      childTypedParent: typed ? obj : nearestTypedParent,
      childDepth: depth + 1,
    });
  };

  try {
    pushValue(root, null, null, 0);

    while (stack.length > 0 && !aborted) {
      const top = stack[stack.length - 1];
      if (top.kind === 'array') {
        if (top.idx >= top.arr.length) {
          ancestors.delete(top.arr);
          stack.pop();
          continue;
        }
        if (!chargeStep(top.depth)) {
          break;
        }
        const child = top.arr[top.idx++];
        if (child !== null && child !== undefined && typeof child === 'object') {
          pushValue(child, top.rawParent, top.nearestTypedParent, top.depth);
        }
      } else {
        if (top.idx >= top.keys.length) {
          ancestors.delete(top.node);
          stack.pop();
          continue;
        }
        if (!chargeStep(top.childDepth)) {
          break;
        }
        const key = top.keys[top.idx++];
        if (key === 'span' || key === 'type' || key === 'ctxt') {
          continue;
        }
        const child = top.node[key];
        if (child !== null && child !== undefined && typeof child === 'object') {
          pushValue(child, top.childRawParent, top.childTypedParent, top.childDepth);
        }
      }
    }
  } finally {
    if (stats) {
      stats.visitedTypedNodes = visitedTypedNodes;
      stats.visitedUntypedObjects = visitedUntypedObjects;
      stats.visitedArrays = visitedArrays;
      stats.traversalSteps = steps;
    }
  }
}

/**
 * Iteratively walk all typed AST nodes in an SWC AST Module in deterministic depth-first order.
 * Preserves legacy `parent` semantics (passing immediate enclosing objects, including untyped wrappers).
 */
export function visitAst(ast: Module, callback: VisitorCallback): void {
  traverseAstIterative(ast, (node, rawParent) => {
    callback(node, rawParent);
  });
}

/**
 * Iteratively walk all typed AST nodes with rich traversal context (`rawParent`, `nearestTypedParent`, `depth`)
 * and optional depth bounds / subtree pruning (`return false`).
 */
export function visitAstWithContext(
  ast: Module | Record<string, any>,
  callback: ContextualVisitorCallback,
  options?: VisitAstOptions
): void {
  traverseAstIterative(
    ast,
    (node, rawParent, nearestTypedParent, depth) =>
      callback(node, { rawParent, nearestTypedParent, depth }),
    options
  );
}
