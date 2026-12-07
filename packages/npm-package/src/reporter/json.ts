import fs from 'node:fs';
import path from 'node:path';
import type {
  AiDebtAttribution,
  CodebaseMetrics,
  MaintenanceImpact,
  QualityGateResult,
  SlopIssue,
  SlopScoreBreakdown,
} from '@anti-slop/shared';
import type { AiScanReport } from '../ai';
import type { CodeValidationReport } from '../validation';
import type { CliStageSummary } from './hybrid';
import type { ScanCoverage } from '../analysis/coverage';
import type {
  ShadowDiagnostic,
  ShadowIncompleteFile,
  ShadowScanReport,
} from '../workers/shadow-contracts';

export interface JsonScanReport {
  schemaVersion: '1.1.0';
  generatedAt: string;
  targetPath: string;
  totalFiles: number;
  durationMs: number;
  diffScoped?: boolean;
  score: SlopScoreBreakdown | null;
  metrics: CodebaseMetrics;
  aiAttribution?: AiDebtAttribution;
  maintenanceImpact?: MaintenanceImpact;
  gateResult?: QualityGateResult | null;
  summary: {
    totalIssues: number;
    errors: number;
    warnings: number;
    info: number;
    fixable: number;
  };
  issues: SlopIssue[];
  incompleteFiles?: ShadowIncompleteFile[];
  diagnostics?: ShadowDiagnostic[];
  validation?: CodeValidationReport;
  shadow?: ShadowScanReport;
  ai?: AiScanReport;
  localSkipped?: boolean;
  stages?: CliStageSummary;
  coverage?: ScanCoverage;
}

export function generateJsonReport(
  issues: SlopIssue[],
  totalFiles: number,
  durationMs: number,
  score: SlopScoreBreakdown | null,
  metrics: CodebaseMetrics,
  targetPath: string = '.',
  extras?: {
    diffScoped?: boolean;
    aiAttribution?: AiDebtAttribution;
    maintenanceImpact?: MaintenanceImpact;
    gateResult?: QualityGateResult | null;
    productionAnalysis?: ShadowScanReport;
    validation?: CodeValidationReport;
    shadow?: ShadowScanReport;
    ai?: AiScanReport;
    localSkipped?: boolean;
    stages?: CliStageSummary;
    coverage?: ScanCoverage;
  }
): string {
  const hasIncompleteProduction = Boolean(
    extras?.productionAnalysis &&
      (!extras.productionAnalysis.complete ||
        extras.productionAnalysis.incompleteFiles.length > 0)
  );
  const payload: JsonScanReport = {
    schemaVersion: '1.1.0',
    generatedAt: new Date().toISOString(),
    targetPath,
    totalFiles,
    durationMs,
    ...(extras?.diffScoped !== undefined ? { diffScoped: extras.diffScoped } : {}),
    score,
    metrics,
    ...(extras?.aiAttribution ? { aiAttribution: extras.aiAttribution } : {}),
    ...(extras?.maintenanceImpact ? { maintenanceImpact: extras.maintenanceImpact } : {}),
    ...(extras?.gateResult !== undefined ? { gateResult: extras.gateResult } : {}),
    summary: {
      totalIssues: issues.length,
      errors: issues.filter((i) => i.severity === 'error').length,
      warnings: issues.filter((i) => i.severity === 'warning').length,
      info: issues.filter((i) => i.severity === 'info' || i.severity === 'hint').length,
      fixable: issues.filter((i) => Boolean(i.fix)).length,
    },
    issues,
    ...(hasIncompleteProduction && extras?.productionAnalysis
      ? {
          incompleteFiles: extras.productionAnalysis.incompleteFiles,
          diagnostics: extras.productionAnalysis.diagnostics,
        }
      : {}),
    ...(extras?.validation ? { validation: extras.validation } : {}),
    ...(extras?.shadow ? { shadow: extras.shadow } : {}),
    ...(extras?.ai ? { ai: extras.ai } : {}),
    ...(extras?.localSkipped !== undefined ? { localSkipped: extras.localSkipped } : {}),
    ...(extras?.stages ? { stages: extras.stages } : {}),
    ...(extras?.coverage ? { coverage: extras.coverage } : {}),
  };

  return JSON.stringify(payload, null, 2);
}

export function writeJsonReport(
  content: string,
  outputPath: string = 'antislop-report.json'
): string {
  const resolvedPath = path.resolve(process.cwd(), outputPath);
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(resolvedPath, content, 'utf-8');
  return resolvedPath;
}
