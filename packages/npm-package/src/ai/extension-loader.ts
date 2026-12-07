import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { CliExtensionContext } from './vscode-adapter';

export interface ExtensionModelCapabilities {
  id: string;
  displayName: string;
  tier: 'free' | 'paid';
  structuredJson: boolean;
  thinkingLevels: string[];
  contextWindowTokens: number;
  bestFor: string;
}

export interface ExtensionModelsModule {
  readonly GEMINI_MODEL_CAPABILITIES: Record<string, ExtensionModelCapabilities>;
  readonly DEFAULT_GEMINI_MODEL: string;
  resolveSupportedModel(configuredModel?: string): string;
  getFallbackModelChain(primaryModel: string): string[];
}

export interface ExtensionFinding {
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  pattern: string;
  description: string;
  suggestion: string;
  lineRange?: { start: number; end: number };
}

export interface ExtensionSkillResult {
  skillName: string;
  category: string;
  score: number;
  findings: ExtensionFinding[];
  timestamp: Date;
}

export interface ExtensionSkillAnalysisResult {
  fileName: string;
  results: ExtensionSkillResult[];
  overallScore: number;
  timestamp: Date;
}

export interface ExtensionBaseSkill {
  readonly name: string;
  readonly category: string;
  readonly description: string;
  getPrompt(code: string, fileName: string): string;
  parseResponse(response: string): ExtensionSkillResult;
}

export interface ExtensionGenerateOptions {
  customModel?: string;
  maxRetries?: number;
  onRetryNotice?: (msg: string) => void;
  jsonMode?: boolean;
  abortSignal?: AbortSignal;
  requestTimeoutMs?: number;
}

export interface ExtensionGeminiService {
  refreshModelConfig(): void;
  getActiveModelName(): string;
  getActiveModelCapabilities(): ExtensionModelCapabilities;
  getApiKey(): Promise<{ key: string | undefined; source: 'secrets' | 'config' | 'env' | 'none' }>;
  storeApiKey(apiKey: string): Promise<void>;
  clearApiKey(): Promise<void>;
  validateApiKey(
    keyToTest?: string,
    requestTimeoutMs?: number
  ): Promise<{ valid: boolean; error?: string }>;
  ensureInitialized(): Promise<boolean>;
  generateWithRetry(
    prompt: string,
    customModelOrOpts?: string | ExtensionGenerateOptions,
    maxRetriesArg?: number,
    onRetryNoticeArg?: (msg: string) => void
  ): Promise<string>;
}

export interface ExtensionGeminiClientModule {
  cleanApiKey(rawKey: string): string;
  GeminiService: {
    getInstance(context: CliExtensionContext): ExtensionGeminiService;
    openAiStudioForFreeKey(): Promise<void>;
  };
}

export interface ExtensionSkillManager {
  getAvailableSkills(): ExtensionBaseSkill[];
  getSkillsByCategory(): Map<string, ExtensionBaseSkill[]>;
  analyzeWithSkill(
    skillName: string,
    code: string,
    fileName: string,
    onNotice?: (msg: string) => void
  ): Promise<ExtensionSkillResult>;
  analyzeUnified(
    code: string,
    fileName: string,
    onNotice?: (msg: string) => void
  ): Promise<ExtensionSkillAnalysisResult>;
  analyzeWithAllSkills(
    code: string,
    fileName: string,
    selectedSkills?: string[],
    onProgress?: (skillName: string, index: number, total: number) => void
  ): Promise<ExtensionSkillAnalysisResult>;
  analyzeByCategory(
    category: string,
    code: string,
    fileName: string
  ): Promise<ExtensionSkillAnalysisResult>;
  getCategories(): string[];
  updateApiKey(apiKey: string): void;
  updateModel(model: string): void;
  setGeminiService(service: ExtensionGeminiService): void;
}

export interface ExtensionSkillsModule {
  SkillManager: new (
    apiKey: string,
    model?: string,
    geminiService?: ExtensionGeminiService
  ) => ExtensionSkillManager;
}

export interface LoadedExtensionAiModules {
  readonly extensionAiDir: string;
  readonly models: ExtensionModelsModule;
  readonly geminiClient: ExtensionGeminiClientModule;
  readonly skills: ExtensionSkillsModule;
}

let cachedModules: LoadedExtensionAiModules | null = null;

/**
 * Resolve the prebuilt `dist/extension-ai` directory from either `src/ai` (dev/tests)
 * or `dist/ai` (compiled CLI & npm tarball).
 */
export function resolveExtensionAiDir(): string {
  const candidates = [
    path.resolve(__dirname, '..', 'extension-ai'),
    path.resolve(__dirname, '..', '..', 'dist', 'extension-ai'),
    path.resolve(__dirname, 'extension-ai'),
  ];

  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, 'models.js')) &&
      fs.existsSync(path.join(candidate, 'gemini-client.js')) &&
      fs.existsSync(path.join(candidate, 'skills', 'index.js'))
    ) {
      return candidate;
    }
  }

  throw new Error(
    `Compiled extension AI modules not found (checked ${candidates.join(', ')}). Run "npm run build" in @anti-slop/npm-package.`
  );
}

/**
 * Load the compiled extension AI modules (models, GeminiService, SkillManager, 7 skills)
 * without requiring VS Code or vscode-extension source at runtime.
 */
export function loadExtensionAiModules(): LoadedExtensionAiModules {
  if (cachedModules) {
    return cachedModules;
  }

  const extensionAiDir = resolveExtensionAiDir();
  const cjsRequire = createRequire(path.join(extensionAiDir, 'models.js'));

  const models = cjsRequire(path.join(extensionAiDir, 'models.js')) as ExtensionModelsModule;
  const geminiClient = cjsRequire(
    path.join(extensionAiDir, 'gemini-client.js')
  ) as ExtensionGeminiClientModule;
  const skills = cjsRequire(
    path.join(extensionAiDir, 'skills', 'index.js')
  ) as ExtensionSkillsModule;

  cachedModules = {
    extensionAiDir,
    models,
    geminiClient,
    skills,
  };
  return cachedModules;
}
