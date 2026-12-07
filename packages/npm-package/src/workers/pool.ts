import { Worker } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import type { WorkerBatchTask } from '@anti-slop/shared';
import type { RulePack, RuntimeBudgetLimits } from '../knowledge';
import { getDefaultConcurrency } from './batcher';
import {
  createShadowBatchAccumulator,
  type LocalWorkerBatchResult,
  type LocalWorkerInboundMessage,
  type LocalWorkerOutboundMessage,
  type WorkerShadowInitData,
} from './shadow-contracts';

interface QueuedBatchTask {
  task: WorkerBatchTask;
  resolve: (res: LocalWorkerBatchResult) => void;
  reject: (err: Error) => void;
}

interface WorkerState {
  id: number;
  worker: Worker;
  isBusy: boolean;
  failed: boolean;
  currentBatchId?: number;
  activeTask?: {
    queued: QueuedBatchTask;
    messageHandler: (msg: LocalWorkerOutboundMessage) => void;
  };
}

export interface WorkerPoolShadowOptions {
  readonly productionPack?: RulePack;
  readonly productionRuntimeLimits?: Partial<RuntimeBudgetLimits>;
  readonly excludedLegacyRuleIds?: readonly string[];
  readonly shadowPack?: RulePack;
  readonly shadowRuntimeLimits?: Partial<RuntimeBudgetLimits>;
}

export class WorkerPool {
  private size: number;
  private workerScriptPath: string;
  private shadowOptions?: WorkerPoolShadowOptions;
  private workers: WorkerState[] = [];
  private taskQueue: QueuedBatchTask[] = [];
  private isTerminated: boolean = false;

  constructor(
    size: number = getDefaultConcurrency(),
    customWorkerScript?: string,
    shadowOptions?: WorkerPoolShadowOptions
  ) {
    this.size = Math.max(1, size);
    this.workerScriptPath = customWorkerScript || this.resolveWorkerScript();
    this.shadowOptions = shadowOptions;
  }

  /**
   * Locate the compiled worker script.
   */
  private resolveWorkerScript(): string {
    const directJs = path.join(__dirname, 'worker.js');
    if (fs.existsSync(directJs)) {
      return directJs;
    }

    const distJs = path.join(__dirname, '../../dist/workers/worker.js');
    if (fs.existsSync(distJs)) {
      return distJs;
    }

    return directJs;
  }

  /**
   * Initialize all worker threads in the pool.
   */
  public async initialize(): Promise<void> {
    if (this.workers.length > 0 || this.isTerminated) {
      return;
    }

    // Check if worker script exists (if not, we'll run fallback inline execution)
    if (!fs.existsSync(this.workerScriptPath)) {
      return;
    }

    const initPromises: Promise<void>[] = [];

    for (let i = 0; i < this.size; i++) {
      initPromises.push(
        this.spawnWorker(i + 1).catch(() => {
          // Gracefully handle worker startup timeout/failure; falls back to inline execution
        })
      );
    }

    await Promise.all(initPromises);
  }

  private async spawnWorker(id: number): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const hasInitOpts = Boolean(
          this.shadowOptions?.productionPack ||
            this.shadowOptions?.shadowPack ||
            (this.shadowOptions?.excludedLegacyRuleIds &&
              this.shadowOptions.excludedLegacyRuleIds.length > 0)
        );
        const workerData: WorkerShadowInitData | undefined = hasInitOpts
          ? {
              ...(this.shadowOptions?.productionPack
                ? { productionPack: this.shadowOptions.productionPack }
                : {}),
              ...(this.shadowOptions?.productionRuntimeLimits
                ? { productionRuntimeLimits: this.shadowOptions.productionRuntimeLimits }
                : {}),
              ...(this.shadowOptions?.excludedLegacyRuleIds
                ? { excludedLegacyRuleIds: this.shadowOptions.excludedLegacyRuleIds }
                : {}),
              ...(this.shadowOptions?.shadowPack
                ? { shadowPack: this.shadowOptions.shadowPack }
                : {}),
              ...(this.shadowOptions?.shadowRuntimeLimits
                ? { shadowRuntimeLimits: this.shadowOptions.shadowRuntimeLimits }
                : {}),
            }
          : undefined;
        const worker = new Worker(
          this.workerScriptPath,
          workerData ? { workerData } : undefined
        );
        const state: WorkerState = {
          id,
          worker,
          isBusy: false,
          failed: false,
        };

        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          worker.off('message', onInitialMessage);
          worker.off('error', onStartupError);
          worker.off('exit', onStartupExit);
          try {
            void worker.terminate();
          } catch {}
          reject(new Error(`Worker ${id} initialization timed out`));
        }, 2000);

        const onStartupError = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.off('message', onInitialMessage);
          worker.off('exit', onStartupExit);
          reject(err);
        };

        const onStartupExit = (code: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.off('message', onInitialMessage);
          worker.off('error', onStartupError);
          reject(new Error(`Worker ${id} exited during initialization with code ${code}`));
        };

        const onInitialMessage = (msg: LocalWorkerOutboundMessage) => {
          if (msg.type === 'WORKER_READY' && !settled) {
            settled = true;
            clearTimeout(timer);
            worker.off('message', onInitialMessage);
            worker.off('error', onStartupError);
            worker.off('exit', onStartupExit);
            this.setupWorkerListeners(state);
            this.workers.push(state);
            resolve();
          }
        };

        worker.on('message', onInitialMessage);
        worker.once('error', onStartupError);
        worker.once('exit', onStartupExit);
      } catch (err) {
        reject(err);
      }
    });
  }

  private removeWorkerFromPool(workerId: number): void {
    this.workers = this.workers.filter((w) => w.id !== workerId);
  }

  private rejectQueuedTasks(err: Error): void {
    while (this.taskQueue.length > 0) {
      const queued = this.taskQueue.shift();
      queued?.reject(err);
    }
  }

  private failWorker(state: WorkerState, rawError: unknown): void {
    const err =
      rawError instanceof Error
        ? rawError
        : new Error(String(rawError || `Worker ${state.id} failed unexpectedly`));

    const alreadyFailed = state.failed;
    state.failed = true;
    this.removeWorkerFromPool(state.id);

    const active = state.activeTask;
    state.activeTask = undefined;
    state.isBusy = false;
    state.currentBatchId = undefined;

    if (active) {
      state.worker.off('message', active.messageHandler);
      active.queued.reject(err);
    }

    if (!alreadyFailed) {
      try {
        void state.worker.terminate();
      } catch {}
    }

    if (this.workers.some((w) => !w.failed)) {
      this.dispatchNext();
    } else {
      this.rejectQueuedTasks(err);
    }
  }

  private setupWorkerListeners(state: WorkerState): void {
    state.worker.on('error', (err) => {
      this.failWorker(state, err);
    });

    state.worker.on('exit', (code) => {
      this.removeWorkerFromPool(state.id);
      if (state.failed) {
        if (!this.workers.some((w) => !w.failed)) {
          this.rejectQueuedTasks(
            new Error(`Worker ${state.id} exited with code ${code}; no workers remain`)
          );
        }
        return;
      }

      if (state.activeTask || this.taskQueue.length > 0) {
        const exitError = new Error(
          `Worker ${state.id} exited unexpectedly with code ${code}`
        );
        if (state.activeTask) {
          this.failWorker(state, exitError);
        } else if (!this.workers.some((w) => !w.failed)) {
          this.rejectQueuedTasks(exitError);
        } else {
          this.dispatchNext();
        }
      }
    });
  }

  /**
   * Execute a collection of batch tasks across the worker pool.
   */
  public async executeBatches(batches: WorkerBatchTask[]): Promise<LocalWorkerBatchResult[]> {
    if (batches.length === 0) {
      return [];
    }

    if (this.isTerminated) {
      throw new Error('WorkerPool has been terminated');
    }

    // If workers couldn't be spawned (e.g. running uncompiled in direct unit tests),
    // perform fast inline execution as a safe fallback
    if (this.workers.length === 0) {
      return this.executeInline(batches);
    }

    const taskPromises = batches.map((task) => {
      return new Promise<LocalWorkerBatchResult>((resolve, reject) => {
        this.taskQueue.push({ task, resolve, reject });
        this.dispatchNext();
      });
    });

    return Promise.all(taskPromises);
  }

  private dispatchNext(): void {
    while (this.taskQueue.length > 0) {
      if (this.isTerminated) {
        this.rejectQueuedTasks(new Error('WorkerPool terminated before queued batches ran'));
        return;
      }

      const healthyWorkers = this.workers.filter((w) => !w.failed);
      if (healthyWorkers.length === 0) {
        this.rejectQueuedTasks(new Error('No healthy workers available in pool'));
        return;
      }

      const idleWorker = healthyWorkers.find((w) => !w.isBusy);
      if (!idleWorker) {
        return;
      }

      const nextTask = this.taskQueue.shift();
      if (!nextTask) {
        return;
      }

      const { task, resolve, reject } = nextTask;
      idleWorker.isBusy = true;
      idleWorker.currentBatchId = task.batchId;

      const messageHandler = (msg: LocalWorkerOutboundMessage) => {
        if (msg.type === 'BATCH_SUCCESS' && msg.payload.batchId === task.batchId) {
          idleWorker.worker.off('message', messageHandler);
          idleWorker.activeTask = undefined;
          idleWorker.isBusy = false;
          idleWorker.currentBatchId = undefined;
          resolve(msg.payload);
          this.dispatchNext();
        } else if (msg.type === 'BATCH_ERROR' && msg.batchId === task.batchId) {
          idleWorker.worker.off('message', messageHandler);
          idleWorker.activeTask = undefined;
          idleWorker.isBusy = false;
          idleWorker.currentBatchId = undefined;
          reject(new Error(`Worker batch ${task.batchId} failed: ${msg.error}`));
          this.dispatchNext();
        }
      };

      idleWorker.activeTask = { queued: nextTask, messageHandler };
      idleWorker.worker.on('message', messageHandler);

      const inboundMsg: LocalWorkerInboundMessage = {
        type: 'PROCESS_BATCH',
        payload: task,
      };

      try {
        idleWorker.worker.postMessage(inboundMsg);
      } catch (postErr) {
        this.failWorker(idleWorker, postErr);
      }
    }
  }

  /**
   * Fallback in-line execution for development or single-thread environments.
   */
  private async executeInline(batches: WorkerBatchTask[]): Promise<LocalWorkerBatchResult[]> {
    // Dynamic imports to avoid loading parser in the main thread unless needed
    const { parseSource } = await import('../ast/parser.js');
    const { buildLineMap } = await import('../ast/visitor.js');
    const { executeRules } = await import('../rules/index.js');
    const { extractFunctionFingerprints } = await import('../analysis/clone-detector.js');
    const { extractImportsFromAst } = await import('../analysis/import-audit.js');
    const { computeFileMetrics } = await import('../analysis/metrics.js');
    const {
      compileRulePack,
      hasAnyEligibleRule,
      resolveRuleLanguage,
    } = await import('../knowledge/index.js');

    const compiledProductionPack = this.shadowOptions?.productionPack
      ? compileRulePack(this.shadowOptions.productionPack)
      : undefined;
    const productionRuntimeLimits = this.shadowOptions?.productionRuntimeLimits;
    const excludedLegacyRuleIds = this.shadowOptions?.excludedLegacyRuleIds
      ? new Set(this.shadowOptions.excludedLegacyRuleIds)
      : undefined;
    const compiledShadowPack = this.shadowOptions?.shadowPack
      ? compileRulePack(this.shadowOptions.shadowPack)
      : undefined;
    const shadowRuntimeLimits = this.shadowOptions?.shadowRuntimeLimits;

    const results: LocalWorkerBatchResult[] = [];

    for (const batch of batches) {
      const startTime = Date.now();
      const errors: Array<{ file: string; message: string }> = [];
      const issues: import('@anti-slop/shared').SlopIssue[] = [];
      const fingerprints: import('@anti-slop/shared').FunctionFingerprint[] = [];
      const imports: import('@anti-slop/shared').ExtractedImport[] = [];
      const fileMetrics: import('@anti-slop/shared').FileMetrics[] = [];
      const localAnalyzedFiles: string[] = [];
      const productionAcc = compiledProductionPack
        ? createShadowBatchAccumulator(compiledProductionPack, productionRuntimeLimits)
        : undefined;
      const shadowAcc = compiledShadowPack
        ? createShadowBatchAccumulator(compiledShadowPack, shadowRuntimeLimits)
        : undefined;
      let processedFiles = 0;

      for (const file of batch.files) {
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

      results.push({
        batchId: batch.batchId,
        processedFiles,
        durationMs: Date.now() - startTime,
        issues,
        fingerprints,
        imports,
        fileMetrics,
        errors,
        localAnalyzedFiles,
        ...(productionAcc ? { productionResult: productionAcc.finalize() } : {}),
        ...(shadowAcc ? { shadowResult: shadowAcc.finalize() } : {}),
      });
    }

    return results;
  }

  /**
   * Gracefully terminate all active workers.
   */
  public async terminate(): Promise<void> {
    this.isTerminated = true;
    const termErr = new Error('WorkerPool terminated');
    this.rejectQueuedTasks(termErr);

    const workersSnapshot = [...this.workers];
    this.workers = [];

    const shutdownPromises = workersSnapshot.map((w) => {
      w.failed = true;
      const active = w.activeTask;
      w.activeTask = undefined;
      w.isBusy = false;
      w.currentBatchId = undefined;
      if (active) {
        w.worker.off('message', active.messageHandler);
        active.queued.reject(termErr);
      }
      const msg: LocalWorkerInboundMessage = { type: 'SHUTDOWN' };
      try {
        w.worker.postMessage(msg);
      } catch {}
      return w.worker.terminate();
    });

    await Promise.all(shutdownPromises);
  }
}
