import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  ExtractedImport,
  FileMetrics,
  FunctionFingerprint,
  SlopIssue,
} from '@anti-slop/shared';
import { parseSource } from '../ast/parser';
import { buildLineMap } from '../ast/visitor';
import { executeRules } from '../rules';
import { extractFunctionFingerprints } from '../analysis/clone-detector';
import { extractImportsFromAst } from '../analysis/import-audit';
import { computeFileMetrics } from '../analysis/metrics';
import {
  compileRulePack,
  hasAnyEligibleRule,
  resolveRuleLanguage,
} from '../knowledge';
import {
  createShadowBatchAccumulator,
  type LocalWorkerBatchResult,
  type LocalWorkerInboundMessage,
  type LocalWorkerOutboundMessage,
  type WorkerShadowInitData,
} from './shadow-contracts';

if (!parentPort) {
  throw new Error('anti-slop worker must be spawned via Node.js worker_threads');
}

const initData = workerData as WorkerShadowInitData | undefined;
const compiledProductionPack = initData?.productionPack
  ? compileRulePack(initData.productionPack)
  : undefined;
const productionRuntimeLimits = initData?.productionRuntimeLimits;
const excludedLegacyRuleIds = initData?.excludedLegacyRuleIds
  ? new Set(initData.excludedLegacyRuleIds)
  : undefined;
const compiledShadowPack = initData?.shadowPack
  ? compileRulePack(initData.shadowPack)
  : undefined;
const shadowRuntimeLimits = initData?.shadowRuntimeLimits;

parentPort.on('message', async (message: LocalWorkerInboundMessage) => {
  if (!parentPort) return;

  if (message.type === 'SHUTDOWN') {
    process.exit(0);
  }

  if (message.type === 'PROCESS_BATCH') {
    const { batchId, files } = message.payload;
    const startTime = performance.now();
    const issues: SlopIssue[] = [];
    const fingerprints: FunctionFingerprint[] = [];
    const imports: ExtractedImport[] = [];
    const fileMetrics: FileMetrics[] = [];
    const localAnalyzedFiles: string[] = [];
    const errors: Array<{ file: string; message: string }> = [];
    const productionAcc = compiledProductionPack
      ? createShadowBatchAccumulator(compiledProductionPack, productionRuntimeLimits)
      : undefined;
    const shadowAcc = compiledShadowPack
      ? createShadowBatchAccumulator(compiledShadowPack, shadowRuntimeLimits)
      : undefined;
    let processedFiles = 0;

    try {
      for (const file of files) {
        try {
          const ruleLanguage = resolveRuleLanguage(file.relativePath);
          if (!ruleLanguage) {
            productionAcc?.recordSkippedFile(file.relativePath);
            shadowAcc?.recordSkippedFile(file.relativePath);
            processedFiles++;
            continue;
          }

          const source = await fs.promises.readFile(file.absolutePath, 'utf-8');
          const parseResult = parseSource(source, file.absolutePath);

          if (parseResult.ast) {
            localAnalyzedFiles.push(file.relativePath);
            const lineMap = buildLineMap(source);
            const legacyIssues = executeRules(
              parseResult.ast,
              source,
              file.relativePath,
              lineMap,
              excludedLegacyRuleIds ? { excludedRuleIds: excludedLegacyRuleIds } : undefined
            );

            const allFileIssues = [...legacyIssues];
            if (productionAcc) {
              const prodEval = productionAcc.recordEvaluatedAst(
                parseResult.ast,
                source,
                file.relativePath,
                lineMap
              );
              if (!prodEval.complete) {
                errors.push({
                  file: file.relativePath,
                  message: prodEval.errorMessage ?? 'Incomplete declarative analysis.',
                });
              } else {
                for (let i = 0; i < prodEval.findings.length; i++) {
                  allFileIssues.push(prodEval.findings[i]);
                }
              }
            }

            for (let i = 0; i < allFileIssues.length; i++) {
              issues.push(allFileIssues[i]);
            }
            fingerprints.push(
              ...extractFunctionFingerprints(parseResult.ast, file.relativePath, lineMap)
            );
            imports.push(
              ...extractImportsFromAst(
                parseResult.ast,
                file.relativePath,
                file.absolutePath,
                lineMap
              )
            );
            fileMetrics.push(
              computeFileMetrics(parseResult.ast, source, lineMap, allFileIssues)
            );

            if (shadowAcc) {
              shadowAcc.recordEvaluatedAst(
                parseResult.ast,
                source,
                file.relativePath,
                lineMap
              );
            }
          } else if (parseResult.error) {
            const msg = `Parse error: ${parseResult.error}`;
            errors.push({
              file: file.relativePath,
              message: msg,
            });
            if (productionAcc && compiledProductionPack) {
              if (hasAnyEligibleRule(compiledProductionPack.pack.rules, file.relativePath)) {
                productionAcc.recordParseFailure(file.relativePath, msg);
              } else {
                productionAcc.recordSkippedFile(file.relativePath);
              }
            }
            if (shadowAcc && compiledShadowPack) {
              if (hasAnyEligibleRule(compiledShadowPack.pack.rules, file.relativePath)) {
                shadowAcc.recordParseFailure(file.relativePath, msg);
              } else {
                shadowAcc.recordSkippedFile(file.relativePath);
              }
            }
          }

          processedFiles++;
        } catch (err: any) {
          const msg = err?.message || 'Failed to read file';
          errors.push({
            file: file.relativePath,
            message: msg,
          });
          productionAcc?.recordReadFailure(file.relativePath, msg);
          shadowAcc?.recordReadFailure(file.relativePath, msg);
        }
      }

      const durationMs = Math.round(performance.now() - startTime);

      const result: LocalWorkerBatchResult = {
        batchId,
        processedFiles,
        durationMs,
        issues,
        fingerprints,
        imports,
        fileMetrics,
        errors,
        localAnalyzedFiles,
        ...(productionAcc ? { productionResult: productionAcc.finalize() } : {}),
        ...(shadowAcc ? { shadowResult: shadowAcc.finalize() } : {}),
      };

      const response: LocalWorkerOutboundMessage = {
        type: 'BATCH_SUCCESS',
        payload: result,
      };

      parentPort.postMessage(response);
    } catch (fatalErr: any) {
      const errorResponse: LocalWorkerOutboundMessage = {
        type: 'BATCH_ERROR',
        batchId,
        error: fatalErr?.message || 'Fatal worker thread error',
      };
      parentPort.postMessage(errorResponse);
    }
  }
});

const readyMessage: LocalWorkerOutboundMessage = { type: 'WORKER_READY' };
parentPort.postMessage(readyMessage);
