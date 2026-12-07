import {
  configureCliVscodeRuntime,
  createCliExtensionContext,
  loadExtensionAiModules,
  resetCliVscodeRuntime,
} from '../ai';
import {
  getConfiguredGeminiCredential,
  removeStoredGeminiApiKey,
  storeGeminiApiKey,
} from './gemini-credentials';

export const GEMINI_API_KEY_URL = 'https://aistudio.google.com/app/apikey';

export interface GeminiConfigStatus {
  readonly configured: boolean;
  readonly source: 'environment' | 'keyring' | 'none';
  readonly model: string;
}

export interface GeminiApiKeyValidationResult {
  readonly valid: boolean;
  readonly error?: string;
}

export async function configureGeminiApiKey(
  rawKey: string
): Promise<GeminiApiKeyValidationResult> {
  const validation = await validateGeminiApiKeyCandidate(rawKey);
  if (!validation.valid) {
    throw new Error(validation.error ?? 'Gemini API key validation failed; the saved key was not changed.');
  }
  await storeGeminiApiKey(rawKey);
  return validation;
}

export async function getGeminiConfigStatus(): Promise<GeminiConfigStatus> {
  const credential = await getConfiguredGeminiCredential();
  const { geminiClient } = loadExtensionAiModules();
  const service = geminiClient.GeminiService.getInstance(createCliExtensionContext());
  service.refreshModelConfig();
  return {
    configured: Boolean(credential.key),
    source: credential.source,
    model: service.getActiveModelName(),
  };
}

export async function validateConfiguredGeminiApiKey(): Promise<{
  readonly valid: boolean;
  readonly error?: string;
}> {
  const credential = await getConfiguredGeminiCredential();
  if (!credential.key) {
    throw new Error(
      `No Gemini API key is configured. Create one at ${GEMINI_API_KEY_URL}, then run "antislop config set-key" or set GEMINI_API_KEY for CI.`
    );
  }

  return validateGeminiApiKeyCandidate(credential.key);
}

export async function validateGeminiApiKeyCandidate(
  rawKey: string,
  requestTimeoutMs = 60_000
): Promise<GeminiApiKeyValidationResult> {
  const credential = rawKey.trim();
  if (!credential) {
    throw new Error('Gemini API key cannot be empty.');
  }
  try {
    configureCliVscodeRuntime({ geminiApiKey: credential });
    const { geminiClient } = loadExtensionAiModules();
    const service = geminiClient.GeminiService.getInstance(createCliExtensionContext());
    service.refreshModelConfig();
    const result = await service.validateApiKey(credential, requestTimeoutMs);
    if (!result.error) {
      return result;
    }
    return {
      ...result,
      error: redactCredential(result.error, credential),
    };
  } catch {
    return {
      valid: false,
      error: 'Gemini API key validation failed unexpectedly; details withheld to protect credentials.',
    };
  } finally {
    resetCliVscodeRuntime();
  }
}

function redactCredential(message: string, key: string): string {
  return message
    .split(key)
    .join('[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED_KEY]');
}

export async function removeGeminiApiKey(): Promise<void> {
  await removeStoredGeminiApiKey();
}
