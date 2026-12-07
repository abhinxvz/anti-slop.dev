import type { DiscoveredFile, SlopScoreBreakdown } from '@anti-slop/shared';
import { AI_ANALYZABLE_EXTENSIONS } from '../discovery/file-types';
import type { AiScanReport } from '../ai';
import type { LocalWorkerBatchResult } from '../workers/shadow-contracts';
import { resolveRuleLanguage } from '../knowledge/eligibility';

export type FileAnalysisStatus =
  | 'analyzed'
  | 'unsupported'
  | 'skipped'
  | 'failed'
  | 'not_requested';

export interface ScanFileCoverage {
  readonly file: string;
  readonly extension: string;
  readonly localStatus: FileAnalysisStatus;
  readonly aiStatus: FileAnalysisStatus;
}

export interface ScanCoverage {
  readonly discoveredFiles: number;
  readonly locallyAnalyzedFiles: number;
  readonly localUnsupportedFiles: number;
  readonly localSkippedFiles: number;
  readonly localFailedFiles: number;
  readonly aiEligibleFiles: number;
  readonly aiAnalyzedFiles: number;
  readonly aiUnsupportedFiles: number;
  readonly aiSkippedFiles: number;
  readonly aiNotRequestedFiles: number;
  readonly aiFailedFiles: number;
  readonly discoveryIgnoredFiles: number;
  readonly deterministicAvailable: boolean;
  readonly files: readonly ScanFileCoverage[];
}

export function createEmptySlopScore(): SlopScoreBreakdown {
  return {
    slopIndex: 0,
    grade: 'A',
    penalties: {
      artifact: 0,
      logic: 0,
      security: 0,
      tailwind: 0,
      component: 0,
      clones: 0,
      complexity: 0,
      architecture: 0,
    },
  };
}

export function buildScanCoverage(
  discoveredFiles: readonly DiscoveredFile[],
  batchResults: readonly LocalWorkerBatchResult[],
  options: {
    readonly localSkipped?: boolean;
    readonly aiReport?: AiScanReport;
    readonly aiSkipped?: boolean;
    readonly aiFailed?: boolean;
    readonly discoveryIgnoredFiles?: number;
  } = {}
): ScanCoverage {
  const locallyAnalyzed = new Set(
    batchResults.flatMap((batch) => batch.localAnalyzedFiles ?? [])
  );
  const aiAnalyzed = new Set(options.aiReport?.analyzedFiles.map((file) => file.file) ?? []);
  const aiFailed = new Set(options.aiReport?.errors.map((error) => error.file) ?? []);
  const aiSelected = new Set(options.aiReport?.hotspotFiles ?? []);

  const files = discoveredFiles.map((file): ScanFileCoverage => {
    const localStatus: FileAnalysisStatus = options.localSkipped
      ? 'skipped'
      : locallyAnalyzed.has(file.relativePath)
        ? 'analyzed'
        : !resolveRuleLanguage(file.relativePath)
          ? 'unsupported'
          : 'failed';
    const aiEligible = AI_ANALYZABLE_EXTENSIONS.has(file.extension.toLowerCase());
    let aiStatus: FileAnalysisStatus;
    if (!aiEligible) {
      aiStatus = 'unsupported';
    } else if (options.aiReport) {
      aiStatus = aiAnalyzed.has(file.relativePath)
        ? 'analyzed'
        : aiFailed.has(file.relativePath) || aiSelected.has(file.relativePath)
          ? 'failed'
          : 'skipped';
    } else {
      aiStatus = options.aiFailed
        ? 'failed'
        : options.aiSkipped
          ? 'skipped'
          : 'not_requested';
    }

    return {
      file: file.relativePath,
      extension: file.extension,
      localStatus,
      aiStatus,
    };
  });
  const count = (status: FileAnalysisStatus, stage: 'localStatus' | 'aiStatus') =>
    files.filter((file) => file[stage] === status).length;

  return {
    discoveredFiles: files.length,
    locallyAnalyzedFiles: count('analyzed', 'localStatus'),
    localUnsupportedFiles: count('unsupported', 'localStatus'),
    localSkippedFiles: count('skipped', 'localStatus'),
    localFailedFiles: count('failed', 'localStatus'),
    aiEligibleFiles: files.filter(
      (file) => AI_ANALYZABLE_EXTENSIONS.has(file.extension.toLowerCase())
    ).length,
    aiAnalyzedFiles: count('analyzed', 'aiStatus'),
    aiUnsupportedFiles: count('unsupported', 'aiStatus'),
    aiSkippedFiles: count('skipped', 'aiStatus'),
    aiNotRequestedFiles: count('not_requested', 'aiStatus'),
    aiFailedFiles: count('failed', 'aiStatus'),
    discoveryIgnoredFiles: options.discoveryIgnoredFiles ?? 0,
    deterministicAvailable: count('analyzed', 'localStatus') > 0,
    files,
  };
}
