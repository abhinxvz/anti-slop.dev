import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { SlopIssue, SlopScoreBreakdown } from '@anti-slop/shared';
import { analyzeSource } from './index';
import {
  configureCliVscodeRuntime,
  createCliExtensionContext,
  loadExtensionAiModules,
  resetCliVscodeRuntime,
} from './ai';
import { loadProjectConfig } from './config/loader';
import { runCodeValidation } from './validation';
import { supportsDeterministicAst } from './ast/parser';

export interface RefactorOptions {
  readonly consent?: boolean;
  readonly apiKey?: string;
  readonly model?: string;
  readonly apply?: boolean;
  readonly validate?: boolean;
  readonly authorizeValidation?: boolean;
  readonly validateCommands?: readonly string[];
  readonly validateTimeoutMs?: number;
  readonly approve?: () => Promise<boolean>;
  readonly requestTimeoutMs?: number;
  readonly fileTimeoutMs?: number;
  readonly logger?: (message: string) => void;
  readonly beforeApproval?: (candidate: RefactorCandidate) => void | Promise<void>;
}

export interface RefactorCandidate {
  readonly diff: string;
  readonly summary: string;
  readonly configuredModel: string;
  readonly actualModel: string;
  readonly before: {
    readonly issues: readonly SlopIssue[];
    readonly score: SlopScoreBreakdown;
  };
  readonly after: {
    readonly issues: readonly SlopIssue[];
    readonly score: SlopScoreBreakdown;
  };
}

export interface RefactorReport {
  readonly originalPath: string;
  readonly summary: string;
  readonly before: {
    readonly issues: readonly SlopIssue[];
    readonly score: SlopScoreBreakdown;
  };
  readonly after: {
    readonly issues: readonly SlopIssue[];
    readonly score: SlopScoreBreakdown;
  };
  readonly diff: string;
  readonly applied: boolean;
  readonly rolledBack: boolean;
  readonly verificationPassed?: boolean;
  readonly model: string;
  readonly configuredModel: string;
  readonly actualModel: string;
}

function loadRefactorPromptTemplate(): string {
  const candidates = [
    path.resolve(__dirname, 'refactor', 'prompt.json'),
    path.resolve(__dirname, '../dist/ai/refactor-prompt.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const data = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as { template?: string };
        if (typeof data.template === 'string' && data.template.includes('refactoredCode')) {
          return data.template;
        }
      }
    } catch {
      // Try next build-time asset.
    }
  }
  throw new Error(
    'Verified refactor prompt asset is unavailable. Rebuild the npm package with scripts/build-extension-ai.cjs.'
  );
}

function renderRefactorPrompt(
  template: string,
  fileName: string,
  issueList: string,
  beforeScore: number,
  code: string
): string {
  return template
    .replaceAll('${fileName}', fileName)
    .replaceAll('${issueList}', issueList)
    .replaceAll('${beforeAnalysis.score.slopIndex}', String(beforeScore))
    .replaceAll('${code}', code);
}

function parseJsonResponse(raw: string): { summary?: string; refactoredCode: string } {
  let jsonText = raw.trim();
  const fenced = jsonText.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/i);
  if (fenced) jsonText = fenced[1];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Refactor model returned malformed JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Refactor model returned a non-object JSON response.');
  }
  const candidate = parsed as { summary?: unknown; refactoredCode?: unknown };
  if (typeof candidate.refactoredCode !== 'string' || !candidate.refactoredCode.trim()) {
    throw new Error('Refactor model returned empty or missing refactoredCode.');
  }
  if (candidate.summary !== undefined && typeof candidate.summary !== 'string') {
    throw new Error('Refactor model returned a malformed summary.');
  }
  return {
    ...(typeof candidate.summary === 'string' ? { summary: candidate.summary } : {}),
    refactoredCode: candidate.refactoredCode,
  };
}

function publicExports(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/\bexport\s+(?:const|let|var|type|interface)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/\bexport\s*\{\s*([^}]+)\}/g)) {
    for (const item of match[1].split(',')) {
      const name = item.trim().split(/\s+as\s+/i)[0]?.trim();
      if (name) names.add(name);
    }
  }
  if (/\bexport\s+default\b/.test(source)) names.add('default');
  return [...names].sort();
}

export function createUnifiedDiff(filePath: string, before: string, after: string): string {
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  const n = oldLines.length;
  const m = newLines.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = oldLines[i] === newLines[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && oldLines[i] === newLines[j]) {
      lines.push(` ${oldLines[i]}`);
      i++;
      j++;
    } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
      lines.push(`+${newLines[j++]}`);
    } else {
      lines.push(`-${oldLines[i++]}`);
    }
  }
  return lines.join('\n');
}

export async function promptRefactorApproval(): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question('Apply this verified refactor? (yes/no): ');
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export function validateRefactorEligibility(targetPath: string, consent: boolean): string {
  if (!consent) {
    throw new Error(
      'Verified AI refactoring requires explicit AI consent (pass --ai-consent).'
    );
  }

  const resolved = path.resolve(process.cwd(), targetPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`Refactor target must be one existing file: ${resolved}`);
  }
  if (!supportsDeterministicAst(resolved)) {
    throw new Error(
      'Verified AI refactoring currently requires a JavaScript/TypeScript file (.js, .jsx, .mjs, .cjs, .ts, .tsx, .mts, .cts); AI refactoring for other languages is not supported.'
    );
  }

  const original = fs.readFileSync(resolved, 'utf-8');
  const before = analyzeSource(original, path.basename(resolved), {
    absolutePath: resolved,
    auditLocalImports: true,
  });
  if (before.parseError) {
    throw new Error(`Original file is not valid syntax: ${before.parseError}`);
  }
  if (!before.score) {
    throw new Error('Deterministic baseline is unavailable for this source file.');
  }
  if (before.issues.length === 0) {
    throw new Error(`${path.basename(resolved)} has no deterministic findings to refactor.`);
  }

  return resolved;
}

export async function runVerifiedRefactor(
  targetPath: string,
  options: RefactorOptions = {}
): Promise<RefactorReport> {
  const resolved = validateRefactorEligibility(targetPath, options.consent === true);

  const original = fs.readFileSync(resolved, 'utf-8');
  const fileName = path.basename(resolved);
  const before = analyzeSource(original, fileName, {
    absolutePath: resolved,
    auditLocalImports: true,
  });
  if (before.parseError) {
    throw new Error(`Original file is not valid syntax: ${before.parseError}`);
  }
  if (!before.score) {
    throw new Error('Deterministic baseline is unavailable for this source file.');
  }

  const issueItems = before.issues.map(
    (issue) => `- [${issue.ruleId}] Line ${issue.location.line}: ${issue.message} -> ${issue.remediationSuggestion ?? 'Refactor safely'}`
  );
  if (issueItems.length === 0) {
    throw new Error(`${fileName} has no deterministic findings to refactor.`);
  }

  const controller = new AbortController();
  const deadline = setTimeout(() => {
    controller.abort(new DOMException('AI refactor request exceeded the 90 second deadline.', 'TimeoutError'));
  }, options.fileTimeoutMs ?? 90_000);

  const { geminiClient } = loadExtensionAiModules();
  configureCliVscodeRuntime({
    geminiApiKey: options.apiKey,
    model: options.model,
    logger: options.logger,
  });
  const context = createCliExtensionContext();
  const geminiService = geminiClient.GeminiService.getInstance(context);
  if (!(await geminiService.ensureInitialized())) {
    clearTimeout(deadline);
    throw new Error('Gemini API key is not configured.');
  }

  const { key } = await geminiService.getApiKey();
  const configuredModel = geminiService.getActiveModelName();
  let actualModel = configuredModel;

  try {
    const prompt = renderRefactorPrompt(
      loadRefactorPromptTemplate(),
      fileName,
      issueItems.join('\n'),
      before.score.slopIndex,
      original
    );
    const raw = await geminiService.generateWithRetry(prompt, {
      customModel: options.model ?? configuredModel,
      maxRetries: 3,
      jsonMode: true,
      abortSignal: controller.signal,
      requestTimeoutMs: options.requestTimeoutMs ?? 60_000,
      onRetryNotice: options.logger,
    });
    actualModel = geminiService.getActiveModelName();
    const parsed = parseJsonResponse(raw);
    const after = analyzeSource(parsed.refactoredCode, fileName, {
      absolutePath: resolved,
      auditLocalImports: true,
    });
    if (after.parseError) {
      throw new Error(`Model output has invalid syntax: ${after.parseError}`);
    }
    if (!after.score) {
      throw new Error('Refactor rejected: deterministic verification is unavailable for the model output.');
    }

    if (JSON.stringify(publicExports(original)) !== JSON.stringify(publicExports(parsed.refactoredCode))) {
      throw new Error('Refactor rejected: public exports changed.');
    }
    if (
      after.score.slopIndex > before.score.slopIndex ||
      after.issues.length > before.issues.length ||
      after.issues.filter((issue) => issue.severity === 'error').length >
        before.issues.filter((issue) => issue.severity === 'error').length ||
      after.issues.some(
        (issue) => !before.issues.some((beforeIssue) => beforeIssue.ruleId === issue.ruleId)
      )
    ) {
      throw new Error(
        `Refactor rejected: deterministic regression (${before.score.slopIndex} -> ${after.score.slopIndex}, ${before.issues.length} -> ${after.issues.length} issues).`
      );
    }

    const diff = createUnifiedDiff(path.basename(resolved), original, parsed.refactoredCode);
    if (!options.apply) {
      return {
        originalPath: resolved,
        summary: parsed.summary ?? '',
        before: { issues: before.issues, score: before.score },
        after: { issues: after.issues, score: after.score },
        diff,
        applied: false,
        rolledBack: false,
        model: actualModel,
        configuredModel,
        actualModel,
      };
    }

    const candidate: RefactorCandidate = {
      diff,
      summary: parsed.summary ?? '',
      configuredModel,
      actualModel,
      before: { issues: before.issues, score: before.score },
      after: { issues: after.issues, score: after.score },
    };
    await options.beforeApproval?.(candidate);
    const approved = options.approve ? await options.approve() : await promptRefactorApproval();
    if (!approved) {
      throw new Error('Refactor application cancelled by user.');
    }
    if (fs.readFileSync(resolved, 'utf-8') !== original) {
      throw new Error('Refactor rejected: source changed while the AI proposal was generated.');
    }

    fs.writeFileSync(resolved, parsed.refactoredCode, 'utf-8');
    let verificationPassed: boolean | undefined;
    if (options.validate) {
      if (options.authorizeValidation !== true) {
        fs.writeFileSync(resolved, original, 'utf-8');
        throw new Error(
          'Verification requires separate validation authorization (pass --authorize-validation).'
        );
      }
      const { config: projectConfig } = loadProjectConfig(resolved);
      const verification = runCodeValidation({
        targetPath: resolved,
        projectConfig,
        authorized: true,
        commands: options.validateCommands,
        timeoutMs: options.validateTimeoutMs,
      });
      verificationPassed = verification.passed;
      if (!verification.passed) {
        fs.writeFileSync(resolved, original, 'utf-8');
        return {
          originalPath: resolved,
          summary: parsed.summary ?? '',
          before: { issues: before.issues, score: before.score },
          after: { issues: after.issues, score: after.score },
          diff,
          applied: false,
          rolledBack: true,
          verificationPassed,
          model: actualModel,
          configuredModel,
          actualModel,
        };
      }
    }

    return {
      originalPath: resolved,
      summary: parsed.summary ?? '',
      before: { issues: before.issues, score: before.score },
      after: { issues: after.issues, score: after.score },
      diff,
      applied: true,
      rolledBack: false,
      verificationPassed,
      model: actualModel,
      configuredModel,
      actualModel,
    };
  } finally {
    clearTimeout(deadline);
    resetCliVscodeRuntime();
  }
}
