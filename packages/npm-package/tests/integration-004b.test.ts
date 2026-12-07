import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlopIssue } from '@anti-slop/shared';
import { type AiSkillFinding } from '../src/index';
import { generateHtmlReport } from '../src/reporter/html';
import {
  formatGroupedFindingForAi,
  groupHybridFindings,
} from '../src/reporter/hybrid';
import { renderTerminalReport } from '../src/reporter/terminal';

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const DIST_CLI_PATH = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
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
      // Best-effort cleanup
    }
  }
});

function unescapeAttr(raw: string): string {
  return raw
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

describe('INTEGRATION-004B: reporting correctness, UX refinement, filtering, and Copy for AI', () => {
  it('prevents false merges for appendAll/CLONE-001 and runScanPipeline/buildDeclarativeReport and labels unverified AI locations approximate', () => {
    const dir = createTempDir('antislop-004b-merges-');

    const orchLines: string[] = [];
    for (let i = 1; i <= 5; i++) orchLines.push(`// line ${i}`);
    orchLines.push('export function buildDeclarativeReport(items: any[]) {'); // line 6
    for (let i = 7; i <= 15; i++) orchLines.push(`  const v${i} = ${i};`);
    orchLines.push('  return items;');
    orchLines.push('}'); // line 17
    for (let i = 18; i <= 29; i++) orchLines.push(`// spacer ${i}`);
    orchLines.push('export function runScanPipeline(opts: any) {'); // line 30
    orchLines.push('  return opts;');
    orchLines.push('}');
    fs.writeFileSync(path.join(dir, 'orchestrator.ts'), orchLines.join('\n'), 'utf-8');

    const contractLines = [
      'function appendAll<T>(target: T[], items: readonly T[]): void {',
      '  for (let i = 0; i < items.length; i++) target.push(items[i]);',
      '}',
      'export function cloneHelperA() { return appendAll([], [1, 2]); }',
      'export function cloneHelperB() { return appendAll([], [1, 2]); }',
    ];
    fs.writeFileSync(
      path.join(dir, 'shadow-contracts.ts'),
      contractLines.join('\n'),
      'utf-8'
    );

    const localIssues: SlopIssue[] = [
      {
        id: 'loc-clone',
        ruleId: 'CLONE-001',
        category: 'logic',
        severity: 'warning',
        message: 'Structural clone detected in `cloneHelperB` (duplicates `cloneHelperA`).',
        explanation: 'Identical AST structure detected.',
        location: { file: 'shadow-contracts.ts', line: 4, endLine: 5 },
        remediationSuggestion: 'Extract shared helper.',
      },
      {
        id: 'loc-build-complex',
        ruleId: 'LOGIC-004',
        category: 'logic',
        severity: 'warning',
        message: 'Function `buildDeclarativeReport` has high cyclomatic complexity (12).',
        explanation: 'Cyclomatic complexity exceeds threshold.',
        location: { file: 'orchestrator.ts', line: 6, endLine: 17 },
        remediationSuggestion: 'Decompose into focused helpers.',
      },
    ];

    const aiFindings: AiSkillFinding[] = [
      // False-merge candidate 1: appendAll loop advice near CLONE-001
      {
        file: 'shadow-contracts.ts',
        skillName: 'Claude Slop Detector',
        skillCategory: 'Abstraction',
        severity: 'info',
        pattern: 'Unnecessary abstraction helper `appendAll`',
        description: 'Replace `appendAll` helper loop with direct push.',
        suggestion: 'Inline target.push(...items) at call sites.',
        lineRange: { start: 1, end: 4 },
      },
      // False-merge candidate 2: runScanPipeline complexity pointing at line 10 (inside buildDeclarativeReport!)
      {
        file: 'orchestrator.ts',
        skillName: 'Architecture Vibe Detector',
        skillCategory: 'Architecture',
        severity: 'high',
        pattern: 'High cyclomatic complexity in `runScanPipeline`',
        description: '`runScanPipeline` orchestrator has too many responsibilities.',
        suggestion: 'Split `runScanPipeline` stages into modular steps.',
        lineRange: { start: 10, end: 12 }, // Hallucinated line; real runScanPipeline is line 30!
      },
      // True-merge candidate: matches semantics AND source identity of buildDeclarativeReport at line 6
      {
        file: 'orchestrator.ts',
        skillName: 'Unified AI Slop Detector',
        skillCategory: 'Comprehensive',
        severity: 'medium',
        pattern: 'High complexity in `buildDeclarativeReport`',
        description: '`buildDeclarativeReport` combines too many branches.',
        suggestion: 'Extract report sub-aggregators.',
        lineRange: { start: 6, end: 8 },
      },
    ];

    const grouped = groupHybridFindings(localIssues, aiFindings, { targetPath: dir });

    expect(grouped.rawLocalCount).toBe(2);
    expect(grouped.rawAiCount).toBe(3);
    expect(grouped.mergedCount).toBe(1);
    expect(grouped.localOnlyCount).toBe(1);
    expect(grouped.aiOnlyCount).toBe(2);
    expect(grouped.totalUniqueCount).toBe(4);

    // CLONE-001 remained local-only; appendAll advice remained separate ai-only
    const cloneCard = grouped.findings.find((f) => f.ruleId === 'CLONE-001');
    expect(cloneCard!.kind).toBe('local-only');
    expect(cloneCard!.aiNotes).toHaveLength(0);

    const appendAllCard = grouped.findings.find((f) => f.title.includes('appendAll'));
    expect(appendAllCard!.kind).toBe('ai-only');

    // buildDeclarativeReport merged ONLY with its matching AI observation (NOT runScanPipeline!)
    const buildCard = grouped.findings.find((f) => f.ruleId === 'LOGIC-004');
    expect(buildCard!.kind).toBe('merged');
    expect(buildCard!.aiNotes).toHaveLength(1);
    expect(buildCard!.aiNotes[0].pattern).toContain('buildDeclarativeReport');

    // runScanPipeline stayed separate AND its unverified hallucinated line 10 was labeled approximate
    const runScanCard = grouped.findings.find((f) =>
      f.title.includes('runScanPipeline')
    );
    expect(runScanCard).toBeDefined();
    expect(runScanCard!.kind).toBe('ai-only');
    expect(runScanCard!.locationApproximate).toBe(true);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    renderTerminalReport(localIssues, 2, 15, undefined, undefined, {
      targetPath: dir,
      groupedReport: grouped,
    });
    const terminalText = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(terminalText).toContain('~orchestrator.ts:10 (approx)');
  });

  it('renders collapsed-by-default findings, bounded snippets, severity highlighting, responsive styles, and complete audit summaries', () => {
    const dir = createTempDir('antislop-004b-summary-');
    const longLines: string[] = [];
    for (let i = 1; i <= 40; i++) {
      longLines.push(`export const line_${i} = ${i};`);
    }
    fs.writeFileSync(path.join(dir, 'big.ts'), longLines.join('\n'), 'utf-8');

    const issues: SlopIssue[] = [
      {
        id: 'e1',
        ruleId: 'ARTIFACT-002',
        category: 'artifact',
        severity: 'error',
        message: 'Leftover debugger statement',
        explanation: 'Remove debugger.',
        location: { file: 'big.ts', line: 20, column: 1, endColumn: 12 },
        remediationSuggestion: 'Delete line 20.',
        fix: { start: 0, end: 1, replacement: '' },
      },
    ];

    const grouped = groupHybridFindings(issues, [], { targetPath: dir });

    // Without validation -> explicitly shows NOT EXECUTED + metrics/gate/AI status
    const htmlNoVal = generateHtmlReport({
      targetPath: dir,
      totalFiles: 1,
      durationMs: 42,
      localDurationMs: 42,
      aiDurationMs: 0,
      score: {
        slopIndex: 18,
        grade: 'B',
        penalties: {
          artifact: 18,
          logic: 0,
          security: 0,
          tailwind: 0,
          component: 0,
          clones: 0,
          complexity: 0,
        },
      },
      metrics: {
        totalLines: 40,
        codeLines: 40,
        commentLines: 0,
        functionCount: 2,
        avgCyclomaticComplexity: 1.5,
        maxCyclomaticComplexity: 3,
        maxNestingDepth: 2,
        duplicateBlockCount: 0,
        narratorCommentCount: 1,
        fixableIssueCount: 1,
        architectureViolationCount: 2,
      },
      maintenanceImpact: {
        newIssuesCount: 1,
        preExistingIssuesCount: 0,
        estimatedDebtHours: 0.5,
        annualMaintenanceHours: 4,
        riskLevel: 'moderate',
      },
      aiAttribution: {
        aiAttributedCommits: [],
        aiDebtScore: 35,
        signals: {
          narratorComments: 1,
          unusedSpeculativeImports: 0,
          clonedHelpers: 0,
          placeholderStubs: 0,
          defensiveEmptyCatches: 0,
        },
      },
      gateResult: {
        passed: false,
        checks: [
          { name: 'Max Slop Index', passed: true, actual: 18, threshold: 40 },
          { name: 'Max New Errors', passed: false, actual: 1, threshold: 0 },
        ],
      },
      issues,
      groupedReport: grouped,
    });

    // Validation card always shown even when not executed
    expect(htmlNoVal).toContain('NOT EXECUTED');
    // Gate checks, maintenance impact, architecture metrics, and separate timings shown
    expect(htmlNoVal).toContain('Quality Gate &amp; Debt');
    expect(htmlNoVal).toContain('Max New Errors');
    expect(htmlNoVal).toContain('0.5h');
    expect(htmlNoVal).toContain('35/100');
    expect(htmlNoVal).toContain('Arch Violations');
    expect(htmlNoVal).toContain('Local: 42ms');
    expect(htmlNoVal).toContain('AI: 0ms');
    expect(htmlNoVal).toContain('Total: 42ms');

    // Findings collapsed by default (<details class="issue-item sev-error"...> has NO `open`),
    // while file section has `open` and bounded snippet expansion (`<= 17` lines, never 40 lines).
    expect(htmlNoVal).toMatch(/<details class="file-section"[^>]*\bopen>/);
    expect(htmlNoVal).not.toMatch(/<details class="issue-item[^"]*"[^>]*\bopen>/);
    expect(htmlNoVal).toContain('View Details');
    expect(htmlNoVal).toContain('Expand surrounding context (17 lines)');
    expect(htmlNoVal).not.toContain('line_1 ');
    expect(htmlNoVal).not.toContain('line_40 ');

    // Overflow & severity highlighting styles present
    expect(htmlNoVal).toContain('html, body { max-width: 100%; overflow-x: hidden; }');
    expect(htmlNoVal).toContain('.issue-item.sev-error .code-line.is-hit');
    expect(htmlNoVal).toContain('.issue-item.sev-warning .code-line.is-hit');
    expect(htmlNoVal).toContain('.issue-item.sev-info .code-line.is-hit');

    // With validation executed -> shows commands, exit codes, stdout, stderr, diagnostics & remediation
    const htmlWithVal = generateHtmlReport({
      targetPath: dir,
      totalFiles: 1,
      durationMs: 120,
      localDurationMs: 42,
      aiDurationMs: 78,
      score: {
        slopIndex: 18,
        grade: 'B',
        penalties: {
          artifact: 18,
          logic: 0,
          security: 0,
          tailwind: 0,
          component: 0,
          clones: 0,
          complexity: 0,
        },
      },
      metrics: {
        totalLines: 40,
        codeLines: 40,
        commentLines: 0,
        functionCount: 2,
        avgCyclomaticComplexity: 1.5,
        maxCyclomaticComplexity: 3,
        maxNestingDepth: 2,
        duplicateBlockCount: 0,
        narratorCommentCount: 1,
        fixableIssueCount: 1,
      },
      issues,
      validation: {
        authorized: true,
        passed: false,
        totalCommands: 1,
        passedCommands: 0,
        failedCommands: 1,
        timedOutCommands: 0,
        durationMs: 33,
        results: [
          {
            command: 'tsc --noEmit <script>xss</script>',
            cwd: dir,
            passed: false,
            exitCode: 2,
            signal: null,
            timedOut: false,
            durationMs: 33,
            stdout: 'stdout <img src=x> output',
            stderr: 'stderr TS2304 output',
            diagnostics: [
              {
                code: 'TS2304',
                category: 'typescript',
                severity: 'error',
                file: 'big.ts',
                line: 20,
                originalMessage: "TS2304: Cannot find name 'foo'",
                plainEnglish: 'The name "foo" is used before declaration.',
                suggestion: 'Declare or import "foo".',
              },
            ],
          },
        ],
        diagnostics: [],
      },
    });

    expect(htmlWithVal).toContain('EXIT 2');
    expect(htmlWithVal).toContain('stdout &lt;img src=x&gt; output');
    expect(htmlWithVal).toContain('stderr TS2304 output');
    expect(htmlWithVal).toContain('The name &quot;foo&quot; is used before declaration.');
    expect(htmlWithVal).toContain('&lt;script&gt;xss&lt;/script&gt;');
  });

  it('executes combined HTML filters and Copy for AI with credential-free XML and file:// clipboard fallback', () => {
    const dir = createTempDir('antislop-004b-dom-');
    fs.writeFileSync(
      path.join(dir, 'a.ts'),
      'export function a() { const SECRET_TOKEN = "secret"; debugger; return 1; }\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'b.tsx'),
      'export function b() { try { return 1; } catch (e) {} }\n',
      'utf-8'
    );

    const localIssues: SlopIssue[] = [
      {
        id: 'f-1',
        ruleId: 'ARTIFACT-002',
        category: 'artifact',
        severity: 'error',
        message: 'Debugger left in code',
        explanation: 'Debugger pauses execution.',
        location: { file: 'a.ts', line: 1, column: 54 },
        remediationSuggestion: 'Remove debugger.',
        fix: { start: 53, end: 62, replacement: '' },
      },
      {
        id: 'f-2',
        ruleId: 'LOGIC-002',
        category: 'logic',
        severity: 'warning',
        message: 'Empty catch swallows error',
        explanation: 'Catch block has no handling.',
        location: { file: 'b.tsx', line: 1, column: 38 },
        remediationSuggestion: 'Log or rethrow error.',
      },
    ];
    const aiFindings: AiSkillFinding[] = [
      {
        file: 'b.tsx',
        skillName: 'Unified AI Slop Detector',
        skillCategory: 'Comprehensive',
        severity: 'medium',
        pattern: 'Silent Error Swallowing',
        description: 'Empty catch hides runtime errors.',
        suggestion: 'Forward caught error to logger.',
        lineRange: { start: 1, end: 1 },
      },
      {
        file: 'b.tsx',
        skillName: 'Security Vibe Detector',
        skillCategory: 'Security',
        severity: 'high',
        pattern: 'Missing Auth Check',
        description: 'Handler lacks authorization guard.',
        suggestion: 'Enforce role check.',
        lineRange: { start: 1, end: 1 },
      },
    ];

    const grouped = groupHybridFindings(localIssues, aiFindings, { targetPath: dir });
    // Verify direct AI XML helper output format + zero source/credentials
    const sampleXml = formatGroupedFindingForAi(grouped.findings[0]);
    expect(sampleXml).toContain('<slop-issue ');
    expect(sampleXml).toContain('<description>');
    expect(sampleXml).toContain('<suggested-action>');
    expect(sampleXml).not.toContain('SECRET_TOKEN');
    expect(sampleXml).not.toContain('AIza');

    const html = generateHtmlReport({
      targetPath: dir,
      totalFiles: 2,
      durationMs: 20,
      score: {
        slopIndex: 25,
        grade: 'B',
        penalties: {
          artifact: 10,
          logic: 15,
          security: 0,
          tailwind: 0,
          component: 0,
          clones: 0,
          complexity: 0,
        },
      },
      metrics: {
        totalLines: 2,
        codeLines: 2,
        commentLines: 0,
        functionCount: 2,
        avgCyclomaticComplexity: 1,
        maxCyclomaticComplexity: 1,
        maxNestingDepth: 1,
        duplicateBlockCount: 0,
        narratorCommentCount: 0,
        fixableIssueCount: 1,
      },
      issues: localIssues,
      groupedReport: grouped,
    });

    // Extract inline script and run in minimal DOM sandbox to verify combined filtering + Copy for AI
    const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
    expect(scriptMatch).not.toBeNull();

    // Parse all rendered card attributes from HTML
    const cardRegex =
      /<details class="issue-item[^"]*"([\s\S]*?)>\s*<summary/g;
    interface MockEl {
      open: boolean;
      value: string;
      style: { display: string };
      textContent: string;
      attrs: Record<string, string>;
      classes: Set<string>;
      classList: {
        add(c: string): void;
        remove(c: string): void;
        contains(c: string): boolean;
      };
      listeners: Record<string, Array<(ev: any) => void>>;
      getAttribute(k: string): string | null;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: (ev: any) => void): void;
      dispatch(type: string, ev?: any): void;
      focus(): void;
      select(): void;
      querySelectorAll(sel: string): MockEl[];
      closest(sel: string): MockEl | null;
    }

    function mkEl(attrs: Record<string, string> = {}, textContent = ''): MockEl {
      const classes = new Set<string>();
      const listeners: Record<string, Array<(ev: any) => void>> = {};
      const el: MockEl = {
        open: false,
        value: 'all',
        style: { display: '' },
        textContent,
        attrs,
        classes,
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
        listeners,
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        setAttribute: (k, v) => {
          attrs[k] = v;
        },
        addEventListener: (t, fn) => {
          (listeners[t] = listeners[t] || []).push(fn);
        },
        dispatch: (t, ev) => {
          for (const fn of listeners[t] || []) fn.call(el, ev || { target: el });
        },
        focus: () => {},
        select: () => {},
        querySelectorAll: () => [],
        closest: () => null,
      };
      return el;
    }

    const cards: MockEl[] = [];
    for (const m of html.matchAll(cardRegex)) {
      const rawAttrs = m[1];
      const attrMap: Record<string, string> = {};
      for (const a of rawAttrs.matchAll(/(data-[a-z-]+)="([^"]*)"/g)) {
        attrMap[a[1]] = unescapeAttr(a[2]);
      }
      cards.push(mkEl(attrMap));
    }
    expect(cards).toHaveLength(3); // f-1 local-only, f-2 merged, Security AI-only

    const sectionA = mkEl({ 'data-section-file': 'a.ts' });
    const sectionB = mkEl({ 'data-section-file': 'b.tsx' });
    sectionA.open = true;
    sectionB.open = true;
    sectionA.querySelectorAll = () =>
      cards.filter((c) => c.getAttribute('data-file') === 'a.ts');
    sectionB.querySelectorAll = () =>
      cards.filter((c) => c.getAttribute('data-file') === 'b.tsx');
    const sections = [sectionA, sectionB];

    const searchBox = mkEl({}, '');
    searchBox.value = '';
    const catSelect = mkEl();
    const ruleSelect = mkEl();
    const fileSelect = mkEl();
    const visibleCountLabel = mkEl();
    const filterEmptyState = mkEl();
    const toggleAllFilesBtn = mkEl();
    const toggleAllFindingsBtn = mkEl();
    const copyFallbackModal = mkEl();
    const copyFallbackTextarea = mkEl();
    const closeCopyModalBtn = mkEl();
    const sevAll = mkEl({ 'data-filter-sev': 'all' });
    const sevWarn = mkEl({ 'data-filter-sev': 'warning' });
    const kindAll = mkEl({ 'data-filter-kind': 'all' });
    const kindMerged = mkEl({ 'data-filter-kind': 'merged' });
    const fixAll = mkEl({ 'data-filter-fixable': 'all' });
    const fixManual = mkEl({ 'data-filter-fixable': 'manual' });
    const resetBtn = mkEl({ 'data-reset-filters': '1' });
    const reportCopyBtn = mkEl({ 'data-copy-report': '1' }, 'Copy Report');
    reportCopyBtn.closest = (sel) => (sel === '[data-copy-report]' ? reportCopyBtn : null);

    let copiedViaExecCommand = '';
    const docListeners: Record<string, Array<(ev: any) => void>> = {};
    const mockDocument = {
      getElementById(id: string) {
        const map: Record<string, MockEl> = {
          searchBox,
          filterCategory: catSelect,
          filterRule: ruleSelect,
          filterFile: fileSelect,
          visibleCountLabel,
          filterEmptyState,
          toggleAllFilesBtn,
          toggleAllFindingsBtn,
          copyFallbackModal,
          copyFallbackTextarea,
          closeCopyModalBtn,
        };
        return map[id] || null;
      },
      querySelectorAll(sel: string) {
        if (sel === '#findingsContainer details.issue-item') return cards;
        if (sel === '#findingsContainer details.file-section') return sections;
        if (sel === '[data-filter-sev]') return [sevAll, sevWarn];
        if (sel === '[data-filter-kind]') return [kindAll, kindMerged];
        if (sel === '[data-filter-fixable]') return [fixAll, fixManual];
        if (sel === '[data-reset-filters]') return [resetBtn];
        if (sel.includes('data-filter-sev')) return [sevAll, sevWarn, kindAll, kindMerged, fixAll, fixManual];
        return [];
      },
      createElement() {
        return mkEl();
      },
      body: {
        appendChild(el: MockEl) {
          copiedViaExecCommand = el.value;
        },
        removeChild() {},
      },
      execCommand() {
        return true;
      },
      addEventListener(type: string, fn: (ev: any) => void) {
        (docListeners[type] = docListeners[type] || []).push(fn);
      },
    };

    vm.runInNewContext(scriptMatch![1], {
      document: mockDocument,
      navigator: {}, // No navigator.clipboard -> exercises file:// execCommand fallback
      setTimeout,
    });

    expect(visibleCountLabel.textContent).toBe('Showing 3 of 3 findings (2 file sections)');
    expect(filterEmptyState.style.display).toBe('none');

    // Combine filters: warning severity + merged source + b.tsx file (cards stay collapsed open === false!)
    sevWarn.dispatch('click');
    kindMerged.dispatch('click');
    fileSelect.value = 'b.tsx';
    fileSelect.dispatch('change');
    expect(visibleCountLabel.textContent).toBe('Showing 1 of 3 findings (1 file sections)');
    expect(cards.every((c) => c.open === false)).toBe(true);

    // Trigger Report-level Copy for AI while findings are collapsed & filtered
    for (const fn of docListeners.click || []) {
      fn({ target: reportCopyBtn, preventDefault: () => {}, stopPropagation: () => {} });
    }
    expect(copiedViaExecCommand).toContain('<slop-issue id="LOGIC-002"');
    expect(copiedViaExecCommand).toContain('<ai-observation skill="Unified AI Slop Detector">');
    expect(copiedViaExecCommand).not.toContain('ARTIFACT-002');
    expect(copiedViaExecCommand).not.toContain('Missing Auth Check');
    expect(copiedViaExecCommand).not.toContain('SECRET_TOKEN');

    // Contradictory filter -> empty state appears, then Reset Filters clears everything
    searchBox.value = 'does-not-exist-anywhere';
    searchBox.dispatch('input');
    expect(visibleCountLabel.textContent).toBe('Showing 0 of 3 findings (0 file sections)');
    expect(filterEmptyState.style.display).toBe('');

    resetBtn.dispatch('click');
    expect(visibleCountLabel.textContent).toBe('Showing 3 of 3 findings (2 file sections)');
    expect(filterEmptyState.style.display).toBe('none');
  });

  it('produces identical analysis and HTML rendering behavior between default interactive scan and explicit --format html', () => {
    const dir = createTempDir('antislop-004b-parity-');
    const ws = path.join(dir, 'repo');
    const cwdDefault = path.join(dir, 'cwd-default');
    const cwdExplicit = path.join(dir, 'cwd-explicit');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(cwdDefault, { recursive: true });
    fs.mkdirSync(cwdExplicit, { recursive: true });

    fs.writeFileSync(
      path.join(ws, 'app.ts'),
      'export function f(a: boolean, b: boolean) { return a ? 1 : b ? 2 : 3; }\n',
      'utf-8'
    );

    const env = { ...process.env };
    delete env.CI;
    delete env.GITHUB_ACTIONS;
    delete env.CONTINUOUS_INTEGRATION;
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
    const isolatedHome = path.join(dir, '.antislop-isolated');
    env.ANTISLOP_HOME = isolatedHome;
    env.ANTISLOP_AI_CONSENT_FILE = path.join(isolatedHome, 'consent.json');
    env.ANTISLOP_COMMAND_AUTH_FILE = path.join(isolatedHome, 'command-auth.json');

    execFileSync(process.execPath, [DIST_CLI_PATH, 'scan', ws], {
      cwd: cwdDefault,
      encoding: 'utf-8',
      env,
    });
    execFileSync(
      process.execPath,
      [DIST_CLI_PATH, 'scan', ws, '--format', 'html', '-o', 'explicit.html'],
      { cwd: cwdExplicit, encoding: 'utf-8', env }
    );

    const normalizeVolatileFields = (raw: string) =>
      raw
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<TS>')
        .replace(/(?:Compile|Local|AI|Total):\s*\d+ms/g, '<MS>')
        .replace(/·\s*\d+ms\b/g, '· <MS>');

    const defaultHtml = fs.readFileSync(
      path.join(cwdDefault, 'antislop-report.html'),
      'utf-8'
    );
    const explicitHtml = fs.readFileSync(
      path.join(cwdExplicit, 'explicit.html'),
      'utf-8'
    );

    expect(normalizeVolatileFields(explicitHtml)).toBe(
      normalizeVolatileFields(defaultHtml)
    );
  }, 20000);
});
