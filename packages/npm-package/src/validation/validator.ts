import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { AntiSlopProjectConfig } from '@anti-slop/shared';
import { IgnoreManager } from '../discovery/ignore-rules';
import {
  DEFAULT_VALIDATION_TIMEOUT_MS,
  executeLocalCommand,
  type CommandExecutionResult,
} from './runner';
import {
  translateCommandOutput,
  type TranslatedValidationDiagnostic,
} from './translator';

export interface CodeValidationCommandResult {
  readonly command: string;
  readonly cwd: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly diagnostics: readonly TranslatedValidationDiagnostic[];
  readonly spawnError?: string;
}

export interface CodeValidationReport {
  readonly authorized: boolean;
  readonly passed: boolean;
  readonly totalCommands: number;
  readonly passedCommands: number;
  readonly failedCommands: number;
  readonly timedOutCommands: number;
  readonly durationMs: number;
  readonly results: readonly CodeValidationCommandResult[];
  readonly diagnostics: readonly TranslatedValidationDiagnostic[];
}

export interface RunCodeValidationOptions {
  readonly targetPath: string;
  readonly projectConfig?: AntiSlopProjectConfig;
  readonly authorized?: boolean;
  readonly commands?: readonly string[];
  readonly timeoutMs?: number;
}

const DISALLOWED_INSTALL_COMMAND =
  /^\s*(?:npm\s+(?:i|install|ci)\b|pnpm\s+(?:i|install|add)\b|yarn\s+(?:install|add)\b|bun\s+(?:i|install|add)\b)/i;

const JS_SYNTAX_CHECK_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

const CJS_ESM_SYNTAX_MISMATCH =
  /Unexpected token 'export'|Cannot use import statement outside a module|Cannot use 'import\.meta' outside a module/i;

export type JsModuleType = 'module' | 'commonjs' | 'ambiguous';

type ValidationStep =
  | { readonly kind: 'command'; readonly command: string }
  | {
      readonly kind: 'js-syntax';
      readonly file: string;
      readonly moduleType: JsModuleType;
      readonly command: string;
    };

/**
 * Determine whether a JavaScript file has an explicit module format (.mjs, .cjs,
 * or nearest package.json "type") or is an ambiguous .js file.
 */
export function detectJsModuleType(filePath: string): JsModuleType {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mjs') return 'module';
  if (ext === '.cjs') return 'commonjs';
  if (ext !== '.js') return 'ambiguous';

  let curr = path.dirname(path.resolve(filePath));
  for (let depth = 0; depth < 16; depth++) {
    const pkgPath = path.join(curr, 'package.json');
    if (fs.existsSync(pkgPath) && fs.statSync(pkgPath).isFile()) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { type?: unknown };
        if (pkg.type === 'module') return 'module';
        if (pkg.type === 'commonjs') return 'commonjs';
      } catch {
        // Malformed nearest package.json: treat module type as ambiguous
      }
      return 'ambiguous';
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }

  return 'ambiguous';
}

function rewriteStdinLocations(output: string, filePath: string): string {
  if (!output) return output;
  return output.replace(/\[stdin\](?=[:.\s\r\n]|$)/g, () => filePath);
}

function runStdinNodeSyntaxCheck(
  filePath: string,
  inputType: 'commonjs' | 'module',
  source: string,
  cwd: string,
  timeoutMs: number
): CommandExecutionResult {
  const displayCommand = `"${process.execPath}" --check --input-type=${inputType} "${filePath}"`;
  const res = executeLocalCommand(process.execPath, {
    cwd,
    timeoutMs,
    args: ['--check', `--input-type=${inputType}`],
    input: source,
    displayCommand,
  });

  return {
    ...res,
    stdout: rewriteStdinLocations(res.stdout, filePath),
    stderr: rewriteStdinLocations(res.stderr, filePath),
  };
}

function runAmbiguousJsSyntaxCheck(
  filePath: string,
  cwd: string,
  timeoutMs: number
): CommandExecutionResult {
  let source: string;
  try {
    source = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      command: `"${process.execPath}" --check "${filePath}"`,
      cwd,
      passed: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: 0,
      stdout: '',
      stderr: '',
      spawnError: msg,
    };
  }

  const cjsResult = runStdinNodeSyntaxCheck(filePath, 'commonjs', source, cwd, timeoutMs);
  if (cjsResult.passed || cjsResult.timedOut) {
    return cjsResult;
  }

  const esmResult = runStdinNodeSyntaxCheck(filePath, 'module', source, cwd, timeoutMs);
  if (esmResult.passed || esmResult.timedOut) {
    return esmResult;
  }

  // Prefer the ESM parse failure when CommonJS rejected module-level export/import syntax,
  // preserving the actual syntax error inside an ES module file.
  return CJS_ESM_SYNTAX_MISMATCH.test(cjsResult.stderr) ? esmResult : cjsResult;
}

function runJsSyntaxCheckStep(
  step: Extract<ValidationStep, { kind: 'js-syntax' }>,
  cwd: string,
  timeoutMs: number
): CommandExecutionResult {
  if (step.moduleType === 'ambiguous') {
    return runAmbiguousJsSyntaxCheck(step.file, cwd, timeoutMs);
  }

  return executeLocalCommand(process.execPath, {
    cwd,
    timeoutMs,
    args: ['--check', step.file],
    displayCommand: step.command,
  });
}

function assertNoAutoInstallCommand(command: string): void {
  if (DISALLOWED_INSTALL_COMMAND.test(command)) {
    throw new Error(
      `Refusing to run package-installation command "${command}". AntiSlop never installs dependencies automatically.`
    );
  }
}

function findLocalTscBinary(startDir: string): string | null {
  let curr = startDir;
  for (let depth = 0; depth < 12; depth++) {
    const candidate = path.join(curr, 'node_modules', 'typescript', 'bin', 'tsc');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

function findNearestTsConfig(startDir: string): string | null {
  let curr = startDir;
  for (let depth = 0; depth < 8; depth++) {
    const candidate = path.join(curr, 'tsconfig.json');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    // Stop walking upward at a package boundary if a package.json exists without tsconfig
    if (fs.existsSync(path.join(curr, 'package.json'))) {
      break;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

function collectLocalJsFiles(rootDir: string, limit: number = 25): string[] {
  const results: string[] = [];
  const ignoreMgr = new IgnoreManager();
  ignoreMgr.loadIgnoreFiles(rootDir);

  const walk = (dir: string) => {
    if (results.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= limit) break;
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      if (ignoreMgr.isIgnored(entry.isDirectory() ? `${relPath}/` : relPath)) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        entry.isFile() &&
        JS_SYNTAX_CHECK_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        results.push(fullPath);
      }
    }
  };

  walk(rootDir);
  return results;
}

function resolveValidationSteps(
  resolvedTarget: string,
  projectConfig?: AntiSlopProjectConfig,
  explicitCommands?: readonly string[]
): { cwd: string; steps: ValidationStep[] } {
  const isFileTarget =
    fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isFile();
  const baseDir = isFileTarget ? path.dirname(resolvedTarget) : resolvedTarget;

  if (explicitCommands && explicitCommands.length > 0) {
    const cmds = explicitCommands.map((c) => c.trim()).filter((c) => c.length > 0);
    for (const cmd of cmds) {
      assertNoAutoInstallCommand(cmd);
    }
    return {
      cwd: baseDir,
      steps: cmds.map((command) => ({ kind: 'command', command })),
    };
  }

  if (projectConfig?.verifyCommands && projectConfig.verifyCommands.length > 0) {
    for (const cmd of projectConfig.verifyCommands) {
      assertNoAutoInstallCommand(cmd);
    }
    return {
      cwd: baseDir,
      steps: projectConfig.verifyCommands.map((command) => ({ kind: 'command', command })),
    };
  }

  const steps: ValidationStep[] = [];
  const tsconfigPath = findNearestTsConfig(baseDir);
  const localTsc = findLocalTscBinary(baseDir);
  if (tsconfigPath && localTsc) {
    steps.push({
      kind: 'command',
      command: `"${process.execPath}" "${localTsc}" --noEmit --pretty false -p "${tsconfigPath}"`,
    });
  }

  const pkgJsonPath = path.join(baseDir, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts;
      if (scripts && typeof scripts === 'object') {
        const hasLocalTscCheck = Boolean(tsconfigPath && localTsc);
        if (typeof scripts.typecheck === 'string' && !hasLocalTscCheck) {
          steps.push({ kind: 'command', command: 'npm run typecheck' });
        } else if (typeof scripts.check === 'string' && !hasLocalTscCheck) {
          steps.push({ kind: 'command', command: 'npm run check' });
        } else if (typeof scripts.build === 'string' && steps.length === 0) {
          steps.push({ kind: 'command', command: 'npm run build' });
        }
        if (
          typeof scripts.test === 'string' &&
          !/no test specified/i.test(scripts.test)
        ) {
          steps.push({ kind: 'command', command: 'npm test' });
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  if (steps.length === 0) {
    const jsFiles = isFileTarget
      ? JS_SYNTAX_CHECK_EXTENSIONS.has(path.extname(resolvedTarget).toLowerCase())
        ? [resolvedTarget]
        : []
      : collectLocalJsFiles(baseDir);
    for (const file of jsFiles) {
      const moduleType = detectJsModuleType(file);
      steps.push({
        kind: 'js-syntax',
        file,
        moduleType,
        command: `"${process.execPath}" --check "${file}"`,
      });
    }
  }

  return { cwd: baseDir, steps };
}

/**
 * Deterministically resolve project-local validation commands without installing dependencies.
 */
export function resolveValidationCommands(
  resolvedTarget: string,
  projectConfig?: AntiSlopProjectConfig,
  explicitCommands?: readonly string[]
): { cwd: string; commands: string[] } {
  const { cwd, steps } = resolveValidationSteps(
    resolvedTarget,
    projectConfig,
    explicitCommands
  );
  return {
    cwd,
    commands: steps.map((step) => step.command),
  };
}

/**
 * Run opt-in project-local code validation commands BEFORE offline slop scanning.
 * Requires explicit authorization before spawning any local command.
 */
export function runCodeValidation(
  options: RunCodeValidationOptions
): CodeValidationReport {
  if (options.authorized !== true) {
    throw new Error(
      'Code validation requires explicit authorization before executing project commands (pass --authorize-validation or authorizeCommands: true).'
    );
  }

  const resolvedTarget = path.resolve(process.cwd(), options.targetPath || '.');
  const { cwd, steps } = resolveValidationSteps(
    resolvedTarget,
    options.projectConfig,
    options.commands
  );

  const timeoutMs = options.timeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS;
  const start = performance.now();
  const results: CodeValidationCommandResult[] = [];
  const allDiagnostics: TranslatedValidationDiagnostic[] = [];
  let passedCommands = 0;
  let failedCommands = 0;
  let timedOutCommands = 0;

  for (const step of steps) {
    assertNoAutoInstallCommand(step.command);
    const execRes: CommandExecutionResult =
      step.kind === 'js-syntax'
        ? runJsSyntaxCheckStep(step, cwd, timeoutMs)
        : executeLocalCommand(step.command, {
            cwd,
            timeoutMs,
          });
    const diagnostics = translateCommandOutput(execRes);

    if (execRes.passed) {
      passedCommands++;
    } else {
      failedCommands++;
      if (execRes.timedOut) {
        timedOutCommands++;
      }
    }

    for (const d of diagnostics) {
      allDiagnostics.push(d);
    }

    results.push({
      ...execRes,
      diagnostics,
    });
  }

  return {
    authorized: true,
    passed: failedCommands === 0,
    totalCommands: steps.length,
    passedCommands,
    failedCommands,
    timedOutCommands,
    durationMs: Math.round(performance.now() - start),
    results,
    diagnostics: allDiagnostics,
  };
}
