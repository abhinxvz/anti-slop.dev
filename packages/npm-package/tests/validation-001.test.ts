import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyFixesToWorkspace } from '../src/fixer/autofix';
import { analyzeSource } from '../src/index';
import { runScanPipeline } from '../src/orchestrator';
import { generateJsonReport } from '../src/reporter/json';
import { renderValidationTerminalReport } from '../src/reporter/terminal';
import {
  detectJsModuleType,
  executeLocalCommand,
  resolveValidationCommands,
  runCodeValidation,
  translateCommandOutput,
  translateJavaScriptError,
  translateTypeScriptError,
} from '../src/validation';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
const require = createRequire(import.meta.url);
const TEMP_DIRS: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of TEMP_DIRS.splice(0, TEMP_DIRS.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort cleanup on Windows handles
    }
  }
});

describe('VALIDATION-001: opt-in code validation and plain-English reporting', () => {
  it('keeps validation disabled by default and requires explicit authorization before running commands', async () => {
    const dir = createTempDir('antislop-val-auth-');
    const sentinelPath = path.join(dir, 'executed.txt');
    const sentinelCmd = `"${process.execPath}" -e "require('node:fs').writeFileSync('executed.txt', 'ran')"`;

    fs.writeFileSync(
      path.join(dir, '.antislop.json'),
      JSON.stringify({ verifyCommands: [sentinelCmd] }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      'export function ok(x) { return x + 1; }\n',
      'utf-8'
    );

    const baseline = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
    });
    expect(baseline.validation).toBeUndefined();
    expect(fs.existsSync(sentinelPath)).toBe(false);

    await expect(
      runScanPipeline({
        targetPath: dir,
        concurrency: 1,
        validate: true,
      })
    ).rejects.toThrow(/explicit authorization/i);
    expect(fs.existsSync(sentinelPath)).toBe(false);

    expect(() =>
      runCodeValidation({
        targetPath: dir,
        authorized: false,
        commands: [sentinelCmd],
      })
    ).toThrow(/explicit authorization/i);
    expect(fs.existsSync(sentinelPath)).toBe(false);
  });

  it('refuses automatic dependency installation commands without executing them', async () => {
    const dir = createTempDir('antislop-val-noinstall-');
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const a = 1;\n', 'utf-8');

    const badCommands = [
      'npm install left-pad',
      'npm i --save-dev lodash',
      'npm ci',
      'pnpm add zod',
      'yarn install',
      'bun add tsx',
    ];

    for (const cmd of badCommands) {
      expect(() =>
        resolveValidationCommands(dir, undefined, [cmd])
      ).toThrow(/never installs dependencies automatically/i);

      expect(() =>
        runCodeValidation({
          targetPath: dir,
          authorized: true,
          commands: [cmd],
        })
      ).toThrow(/never installs dependencies automatically/i);
    }
  });

  it('runs local TypeScript compiler validation when tsconfig + local typescript exist and continues slop detection on failure', async () => {
    const dir = createTempDir('antislop-val-tsc-');
    const tsMainPath = require.resolve('typescript');
    // node_modules/typescript/lib/typescript.js -> package root
    const tsPackageDir = path.dirname(path.dirname(tsMainPath));
    const tscBinDir = path.join(dir, 'node_modules', 'typescript', 'bin');
    fs.mkdirSync(tscBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(tscBinDir, 'tsc'),
      `require(${JSON.stringify(path.join(tsPackageDir, 'bin', 'tsc'))});\n`,
      'utf-8'
    );

    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'CommonJS',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      }),
      'utf-8'
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'broken.ts'),
      [
        'export function checkValue(a: boolean, b: boolean): number {',
        '  const nested = a ? 1 : b ? 2 : 3;',
        '  const count: number = "wrong";',
        '  return count + nested;',
        '}',
      ].join('\n'),
      'utf-8'
    );

    const baseline = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
    });
    const validated = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
      validate: true,
      authorizeCommands: true,
    });

    expect(validated.validation).toBeDefined();
    expect(validated.validation!.authorized).toBe(true);
    expect(validated.validation!.passed).toBe(false);
    expect(validated.validation!.totalCommands).toBe(1);
    expect(validated.validation!.failedCommands).toBe(1);

    const cmdResult = validated.validation!.results[0];
    expect(cmdResult.command).toContain('tsc');
    expect(cmdResult.passed).toBe(false);
    expect(cmdResult.exitCode).toBeTypeOf('number');
    expect(cmdResult.exitCode).not.toBe(0);
    expect(cmdResult.stdout + cmdResult.stderr).toContain('TS2322');

    const tsDiag = validated.validation!.diagnostics.find((d) => d.code === 'TS2322');
    expect(tsDiag).toBeDefined();
    expect(tsDiag!.category).toBe('typescript');
    expect(tsDiag!.file).toContain('broken.ts');
    expect(tsDiag!.line).toBe(3);
    expect(tsDiag!.column).toBeGreaterThan(0);
    expect(tsDiag!.originalMessage).toContain('TS2322');
    expect(tsDiag!.plainEnglish.toLowerCase()).toContain('cannot be assigned');
    expect(tsDiag!.suggestion.length).toBeGreaterThan(10);

    // Offline slop detection still ran and preserved exact issue IDs & score
    expect(validated.issues.some((i) => i.ruleId === 'LOGIC-001')).toBe(true);
    expect(validated.issues.map((i) => i.ruleId)).toEqual(
      baseline.issues.map((i) => i.ruleId)
    );
    expect(validated.score.slopIndex).toBe(baseline.score.slopIndex);
    expect(validated.score.grade).toBe(baseline.score.grade);
  }, 15000);

  it('validates local JavaScript syntax errors and preserves slop scanning on valid sibling files', async () => {
    const dir = createTempDir('antislop-val-js-');
    fs.writeFileSync(
      path.join(dir, 'syntax-err.js'),
      'export function bad( { return 1; }\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'sloppy.js'),
      'export function sloppy(a, b) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    const result = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
      validate: true,
      authorizeCommands: true,
    });

    expect(result.validation).toBeDefined();
    expect(result.validation!.passed).toBe(false);
    const syntaxDiag = result.validation!.diagnostics.find(
      (d) => d.code === 'SyntaxError'
    );
    expect(syntaxDiag).toBeDefined();
    expect(syntaxDiag!.category).toBe('javascript');
    expect(syntaxDiag!.file).toContain('syntax-err.js');
    expect(syntaxDiag!.line).toBe(1);
    expect(syntaxDiag!.originalMessage).toMatch(/SyntaxError:/);
    expect(syntaxDiag!.plainEnglish).toMatch(/syntax error/i);
    expect(syntaxDiag!.suggestion.length).toBeGreaterThan(10);

    // Offline slop scan still analyzed sloppy.js
    expect(result.issues.some((i) => i.ruleId === 'LOGIC-001')).toBe(true);
  }, 15000);

  it('respects explicit CommonJS and ES module types, handles ambiguous .js files via stdin, and never executes code', () => {
    const root = createTempDir('antislop-val-jsmodules-');
    const sentinel = path.join(root, 'should-never-exist.txt');
    const sideEffectStmt = `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'executed');`;

    // 1. Ambiguous directory (no package.json): valid CJS (with CJS-only top-level return),
    // valid ESM, and invalid ESM in nested subdir without executing top-level side effects.
    const ambigDir = path.join(root, 'ambig');
    fs.mkdirSync(path.join(ambigDir, 'sub'), { recursive: true });
    const ambigCjs = path.join(ambigDir, 'valid-cjs.js');
    const ambigEsm = path.join(ambigDir, 'valid-esm.js');
    const ambigBadSub = path.join(ambigDir, 'sub', 'broken-esm.js');
    fs.writeFileSync(ambigCjs, `${sideEffectStmt}\nreturn 0;\n`, 'utf-8');
    fs.writeFileSync(ambigEsm, 'export const answer = 42;\nexport default answer;\n', 'utf-8');
    fs.writeFileSync(
      ambigBadSub,
      `// line 1 comment\nexport function broken( { return 1; }\n`,
      'utf-8'
    );

    expect(detectJsModuleType(ambigCjs)).toBe('ambiguous');
    expect(detectJsModuleType(ambigEsm)).toBe('ambiguous');
    expect(detectJsModuleType(ambigBadSub)).toBe('ambiguous');

    const ambigOk = runCodeValidation({
      targetPath: ambigCjs,
      authorized: true,
    });
    expect(ambigOk.passed).toBe(true);
    expect(ambigOk.results[0].command).toContain('--input-type=commonjs');

    const ambigEsmOk = runCodeValidation({
      targetPath: ambigEsm,
      authorized: true,
    });
    expect(ambigEsmOk.passed).toBe(true);
    expect(ambigEsmOk.results[0].command).toContain('--input-type=module');

    const ambigFail = runCodeValidation({
      targetPath: ambigDir,
      authorized: true,
    });
    expect(ambigFail.passed).toBe(false);
    expect(ambigFail.diagnostics).toHaveLength(1);
    expect(ambigFail.diagnostics[0]).toMatchObject({
      code: 'SyntaxError',
      category: 'javascript',
      file: 'sub/broken-esm.js',
      line: 2,
    });
    expect(ambigFail.diagnostics[0].file).not.toContain('[stdin]');
    expect(fs.existsSync(sentinel)).toBe(false);

    // 2. Explicit "type": "commonjs" in package.json must reject ESM syntax and accept CJS
    const cjsPkgDir = path.join(root, 'explicit-cjs');
    fs.mkdirSync(cjsPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cjsPkgDir, 'package.json'),
      JSON.stringify({ name: 'explicit-cjs', type: 'commonjs' }),
      'utf-8'
    );
    const cjsValid = path.join(cjsPkgDir, 'ok.js');
    const cjsWithExport = path.join(cjsPkgDir, 'esm-in-cjs.js');
    fs.writeFileSync(cjsValid, `${sideEffectStmt}\nmodule.exports = 1;\n`, 'utf-8');
    fs.writeFileSync(cjsWithExport, 'export const bad = 1;\n', 'utf-8');

    expect(detectJsModuleType(cjsValid)).toBe('commonjs');
    expect(runCodeValidation({ targetPath: cjsValid, authorized: true }).passed).toBe(true);
    const cjsFail = runCodeValidation({ targetPath: cjsWithExport, authorized: true });
    expect(cjsFail.passed).toBe(false);
    expect(cjsFail.diagnostics[0]).toMatchObject({
      code: 'SyntaxError',
      file: 'esm-in-cjs.js',
      line: 1,
    });

    // 3. Explicit "type": "module" in package.json + .mjs / .cjs extensions
    const esmPkgDir = path.join(root, 'explicit-esm');
    fs.mkdirSync(esmPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(esmPkgDir, 'package.json'),
      JSON.stringify({ name: 'explicit-esm', type: 'module' }),
      'utf-8'
    );
    const esmValid = path.join(esmPkgDir, 'ok.js');
    const cjsExt = path.join(esmPkgDir, 'forced.cjs');
    const mjsExt = path.join(esmPkgDir, 'forced.mjs');
    fs.writeFileSync(esmValid, 'export const v = await Promise.resolve(1);\n', 'utf-8');
    fs.writeFileSync(cjsExt, 'export const invalidInCjs = 1;\n', 'utf-8');
    fs.writeFileSync(mjsExt, 'export function ok() { return 1; }\n', 'utf-8');

    expect(detectJsModuleType(esmValid)).toBe('module');
    expect(detectJsModuleType(cjsExt)).toBe('commonjs');
    expect(detectJsModuleType(mjsExt)).toBe('module');
    expect(runCodeValidation({ targetPath: esmValid, authorized: true }).passed).toBe(true);
    expect(runCodeValidation({ targetPath: mjsExt, authorized: true }).passed).toBe(true);
    expect(runCodeValidation({ targetPath: cjsExt, authorized: true }).passed).toBe(false);
    expect(fs.existsSync(sentinel)).toBe(false);
  }, 15000);

  it('deterministically translates common TypeScript and JavaScript errors with preserved originals and suggestions', () => {
    const tsCases: Array<[string, string, RegExp]> = [
      ['TS2304', "Cannot find name 'myVar'.", /not been declared/i],
      ['TS2307', "Cannot find module './missing'.", /could not be found/i],
      ['TS2322', "Type 'string' is not assignable to type 'number'.", /cannot be assigned/i],
      ['TS2339', "Property 'foo' does not exist on type 'Bar'.", /does not exist on type/i],
      [
        'TS2345',
        "Argument of type 'string' is not assignable to parameter of type 'number'.",
        /expects "number"/i,
      ],
      [
        'TS2551',
        "Property 'naem' does not exist on type 'User'. Did you mean 'name'?",
        /similar property "name"/i,
      ],
      ['TS2554', 'Expected 2 arguments, but got 1.', /expects 2/i],
      [
        'TS2741',
        "Property 'id' is missing in type '{}' but required in type 'User'.",
        /Required property "id" is missing/i,
      ],
      ['TS7006', "Parameter 'x' implicitly has an 'any' type.", /no explicit type annotation/i],
      ['TS2531', "Object is possibly 'null'.", /can be null/i],
      ['TS18048', "'user' is possibly 'undefined'.", /may be undefined/i],
      ['TS1005', "';' expected.", /TypeScript syntax error/i],
    ];

    for (const [code, message, expectedEnglish] of tsCases) {
      const translated = translateTypeScriptError(code, message);
      expect(translated.plainEnglish).toMatch(expectedEnglish);
      expect(translated.suggestion.length).toBeGreaterThan(10);
    }

    const jsCases: Array<[string, string, RegExp]> = [
      ['SyntaxError: Unexpected token }', 'SyntaxError', /JavaScript syntax error/i],
      ['ReferenceError: config is not defined', 'ReferenceError', /not declared in scope/i],
      [
        "ReferenceError: Cannot access 'item' before initialization",
        'ReferenceError',
        /declaration finished initializing/i,
      ],
      [
        "TypeError: Cannot read properties of undefined (reading 'name')",
        'TypeError',
        /read property "name" from undefined/i,
      ],
      ['TypeError: handler is not a function', 'TypeError', /not callable/i],
      ['TypeError: Assignment to constant variable.', 'TypeError', /declared with `const`/i],
      ['RangeError: Maximum call stack size exceeded', 'RangeError', /range limit exceeded/i],
      [
        "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './foo' imported from bar.mjs",
        'ERR_MODULE_NOT_FOUND',
        /could not locate module/i,
      ],
    ];

    for (const [message, expectedCode, expectedEnglish] of jsCases) {
      const translated = translateJavaScriptError(message);
      expect(translated.code).toBe(expectedCode);
      expect(translated.plainEnglish).toMatch(expectedEnglish);
      expect(translated.suggestion.length).toBeGreaterThan(10);
    }

    const parsedOutput = translateCommandOutput({
      command: 'npx tsc --noEmit',
      cwd: PACKAGE_ROOT,
      passed: false,
      exitCode: 2,
      signal: null,
      timedOut: false,
      durationMs: 42,
      stdout:
        "src/app.ts(14,9): error TS2339: Property 'length' does not exist on type 'number'.\n",
      stderr: '',
    });
    expect(parsedOutput).toHaveLength(1);
    expect(parsedOutput[0]).toMatchObject({
      code: 'TS2339',
      category: 'typescript',
      severity: 'error',
      file: 'src/app.ts',
      line: 14,
      column: 9,
      originalMessage: "TS2339: Property 'length' does not exist on type 'number'.",
    });
  });

  it('captures command timeouts cleanly and still runs offline slop detection', async () => {
    const dir = createTempDir('antislop-val-timeout-');
    fs.writeFileSync(
      path.join(dir, 'sample.ts'),
      'export function f(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    const slowCommand = `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`;
    const result = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
      validate: true,
      authorizeCommands: true,
      validateCommands: [slowCommand],
      validateTimeoutMs: 150,
    });

    expect(result.validation).toBeDefined();
    expect(result.validation!.passed).toBe(false);
    expect(result.validation!.timedOutCommands).toBe(1);
    expect(result.validation!.results[0].timedOut).toBe(true);
    expect(result.validation!.diagnostics[0]).toMatchObject({
      code: 'COMMAND_TIMEOUT',
      category: 'timeout',
    });
    expect(result.validation!.diagnostics[0].plainEnglish).toMatch(/timeout/i);
    expect(result.issues.some((i) => i.ruleId === 'LOGIC-001')).toBe(true);
  }, 15000);

  it('includes validation separately in JSON and terminal reports without affecting slop scoring or public APIs', async () => {
    const dir = createTempDir('antislop-val-report-');
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      'export function run(a, b) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    const failCommand = `"${process.execPath}" -e "console.error('TypeError: boom is not a function'); process.exit(2);"`;
    const withoutVal = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
    });
    const withVal = await runScanPipeline({
      targetPath: dir,
      concurrency: 1,
      validate: true,
      authorizeCommands: true,
      validateCommands: [failCommand],
    });

    const jsonNoVal = JSON.parse(
      generateJsonReport(
        withoutVal.issues,
        withoutVal.totalProcessedFiles,
        withoutVal.totalDurationMs,
        withoutVal.score,
        withoutVal.metrics,
        dir
      )
    );
    expect(jsonNoVal.validation).toBeUndefined();

    const jsonWithVal = JSON.parse(
      generateJsonReport(
        withVal.issues,
        withVal.totalProcessedFiles,
        withVal.totalDurationMs,
        withVal.score,
        withVal.metrics,
        dir,
        { validation: withVal.validation }
      )
    );
    const stripIssueId = ({ id: _id, ...rest }: Record<string, unknown>) => rest;
    expect(jsonWithVal.issues.map(stripIssueId)).toEqual(
      jsonNoVal.issues.map(stripIssueId)
    );
    expect(jsonWithVal.score).toEqual(jsonNoVal.score);
    expect(jsonWithVal.validation).toBeDefined();
    expect(jsonWithVal.validation.passed).toBe(false);
    expect(jsonWithVal.validation.diagnostics[0].plainEnglish).toContain('boom');
    expect(jsonWithVal.validation.diagnostics[0].originalMessage).toContain(
      'TypeError: boom is not a function'
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    renderValidationTerminalReport(withVal.validation!);
    const terminalOutput = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(terminalOutput).toContain('Code Validation');
    expect(terminalOutput).toContain('not callable');
    expect(terminalOutput).toContain('Original: TypeError: boom is not a function');
    expect(terminalOutput).toContain('→');

    // Existing public library API analyzeSource stays untouched
    const quickAnalysis = analyzeSource(
      'function f(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }',
      'test.ts'
    );
    expect(quickAnalysis.issues.some((i) => i.ruleId === 'LOGIC-001')).toBe(true);
  }, 15000);

  it('reuses shared command runner for atomic autofix verification rollback and supports CLI --validate --authorize-validation', () => {
    const dir = createTempDir('antislop-val-cli-');
    const jsPath = path.join(dir, 'sample.js');
    const sourceText = 'export function f(a, b) { return a ? 1 : b ? 2 : 3; }\n';
    fs.writeFileSync(jsPath, sourceText, 'utf-8');

    const okExec = executeLocalCommand(`"${process.execPath}" -e "console.log('ok')"`, {
      cwd: dir,
    });
    expect(okExec.passed).toBe(true);
    expect(okExec.stdout.trim()).toBe('ok');

    // Autofix verification reuse: rolls back edit if verifyCommand fails
    const editStart = sourceText.indexOf('b ? 2 : 3');
    const fixResult = applyFixesToWorkspace(
      [
        {
          id: 'fix-1',
          ruleId: 'LOGIC-001',
          category: 'logic',
          severity: 'warning',
          message: 'Nested conditional',
          confidence: 1,
          location: { file: jsPath, line: 1, column: 34 },
          fix: {
            start: editStart,
            end: editStart + 'b ? 2 : 3'.length,
            replacement: '0',
          },
        },
      ],
      dir,
      [`"${process.execPath}" -e "process.exit(3)"`]
    );
    expect(fixResult.rolledBack).toBe(true);
    expect(fixResult.verificationError).toContain('process.exit(3)');
    expect(fs.readFileSync(jsPath, 'utf-8')).toBe(sourceText);

    // CLI end-to-end with --validate and --authorize-validation writing JSON report
    const reportOut = path.join(dir, 'report.json');
    const cliRun = spawnSync(
      process.execPath,
      [
        DIST_CLI_PATH,
        'scan',
        dir,
        '--validate',
        '--authorize-validation',
        '--validate-cmd',
        `"${process.execPath}" -e "console.error('ReferenceError: missingVal is not defined'); process.exit(1);"`,
        '--format',
        'json',
        '--output',
        reportOut,
        '--no-upload',
      ],
      {
        cwd: PACKAGE_ROOT,
        encoding: 'utf-8',
        env: {
          ...process.env,
          GEMINI_API_KEY: undefined,
          GOOGLE_API_KEY: undefined,
          ANTISLOP_TOKEN: undefined,
          ANTISLOP_DASHBOARD_URL: undefined,
          ANTISLOP_AUTH_FILE: path.join(dir, 'auth.json'),
          ANTISLOP_AI_CONSENT_FILE: path.join(dir, 'consent.json'),
          ANTISLOP_COMMAND_AUTH_FILE: path.join(dir, 'command-auth.json'),
        },
      }
    );
    expect(cliRun.status).toBe(0);
    expect(cliRun.stderr).toContain('JSON report written');

    const report = JSON.parse(fs.readFileSync(reportOut, 'utf-8'));
    expect(report.validation).toBeDefined();
    expect(report.validation.passed).toBe(false);
    expect(report.validation.diagnostics[0].code).toBe('ReferenceError');
    expect(report.issues.some((i: { ruleId: string }) => i.ruleId === 'LOGIC-001')).toBe(
      true
    );
  }, 15000);
});
