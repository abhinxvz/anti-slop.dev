import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Entry as KeyringEntry } from '@napi-rs/keyring';
import { loadExtensionAiModules } from '../ai/extension-loader';

const KEYRING_SERVICE = 'AntiSlop CLI';
const KEYRING_ACCOUNT = 'Gemini API key';

export interface GeminiCredentialBackend {
  get(): Promise<string | undefined>;
  set(value: string): Promise<void>;
  delete(): Promise<void>;
}

export interface GeminiCredential {
  readonly key?: string;
  readonly source: 'environment' | 'keyring' | 'none';
}

let testBackend: GeminiCredentialBackend | undefined;

function cleanApiKey(rawKey: string): string {
  return loadExtensionAiModules().geminiClient.cleanApiKey(rawKey);
}

function createKeyringEntry(): KeyringEntry {
  const { Entry } = require('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
  const configuredHome = process.env.ANTISLOP_HOME?.trim();
  const account = configuredHome
    ? `${KEYRING_ACCOUNT} (${createHash('sha256')
        .update(path.resolve(configuredHome))
        .digest('hex')
        .slice(0, 16)})`
    : KEYRING_ACCOUNT;
  if (process.platform === 'linux') {
    return new Entry(KEYRING_SERVICE, account, {
      linux: { store: 'secret-service' },
    });
  }
  return new Entry(KEYRING_SERVICE, account);
}

function keyringBackend(): GeminiCredentialBackend {
  return {
    async get() {
      return createKeyringEntry().getPassword() ?? undefined;
    },
    async set(value) {
      createKeyringEntry().setPassword(value);
    },
    async delete() {
      createKeyringEntry().deletePassword();
    },
  };
}

function backend(): GeminiCredentialBackend {
  return testBackend ?? keyringBackend();
}

function storageError(error: unknown, secret?: string): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const withoutSecret = secret ? detail.split(secret).join('[REDACTED]') : detail;
  const safeDetail = withoutSecret.replace(
    /(?:AIza|GEMINI_API_KEY=)[A-Za-z0-9_\-]{8,}/g,
    '[REDACTED]'
  );
  const linuxHelp =
    process.platform === 'linux'
      ? ' Linux requires an available Secret Service provider such as GNOME Keyring or KWallet.'
      : '';
  return new Error(
    `Secure Gemini credential storage is unavailable.${linuxHelp} No plaintext-file fallback was used. ${safeDetail}`
  );
}

export async function getStoredGeminiApiKey(): Promise<string | undefined> {
  try {
    const stored = await backend().get();
    return stored ? cleanApiKey(stored) : undefined;
  } catch (error) {
    throw storageError(error);
  }
}

export async function getConfiguredGeminiCredential(): Promise<GeminiCredential> {
  const envKey = [process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY].find(
    (candidate) => candidate?.trim()
  );
  if (envKey) {
    return { key: cleanApiKey(envKey), source: 'environment' };
  }

  const key = await getStoredGeminiApiKey();
  return key ? { key, source: 'keyring' } : { source: 'none' };
}

export async function storeGeminiApiKey(rawKey: string): Promise<void> {
  const key = cleanApiKey(rawKey);
  if (!key) {
    throw new Error('Gemini API key cannot be empty.');
  }
  try {
    await backend().set(key);
  } catch (error) {
    throw storageError(error, key);
  }
}

export async function removeStoredGeminiApiKey(): Promise<void> {
  try {
    await backend().delete();
  } catch (error) {
    throw storageError(error);
  }
}

export function setGeminiCredentialBackendForTests(backendOverride: GeminiCredentialBackend | undefined): void {
  testBackend = backendOverride;
}
