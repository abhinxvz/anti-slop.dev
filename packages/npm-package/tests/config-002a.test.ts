import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getConfiguredGeminiCredential,
  setGeminiCredentialBackendForTests,
  storeGeminiApiKey,
} from '../src/config/gemini-credentials';
import {
  configureGeminiApiKey,
  GEMINI_API_KEY_URL,
  getGeminiConfigStatus,
  removeGeminiApiKey,
  validateGeminiApiKeyCandidate,
  validateConfiguredGeminiApiKey,
} from '../src/config/gemini-config';
import { promptHiddenApiKey, type HiddenPromptInput } from '../src/config/hidden-prompt';
import { resetCliVscodeRuntime } from '../src/ai';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_GEMINI_KEY = process.env.GEMINI_API_KEY;
const ORIGINAL_GOOGLE_KEY = process.env.GOOGLE_API_KEY;
const CLI_PATH = path.resolve(__dirname, '../dist/cli.js');
const GEMINI_CLIENT_PATH = path.resolve(__dirname, '../dist/extension-ai/gemini-client.js');
const mockGeminiKey = (suffix: string): string => `AIza${suffix}`;

function geminiErrorResponse(status: number, statusText: string, message: string): Response {
  return new Response(
    JSON.stringify({ error: { code: status, status: statusText, message } }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

let isolatedKey: string | undefined;

beforeEach(() => {
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  isolatedKey = undefined;
  setGeminiCredentialBackendForTests({
    async get() {
      return isolatedKey;
    },
    async set(value) {
      isolatedKey = value;
    },
    async delete() {
      isolatedKey = undefined;
    },
  });
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  setGeminiCredentialBackendForTests(undefined);
  resetCliVscodeRuntime();
  if (ORIGINAL_GEMINI_KEY === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = ORIGINAL_GEMINI_KEY;
  if (ORIGINAL_GOOGLE_KEY === undefined) delete process.env.GOOGLE_API_KEY;
  else process.env.GOOGLE_API_KEY = ORIGINAL_GOOGLE_KEY;
});

describe('RELEASE-002A Gemini credentials', () => {
  it('stores cleaned keys in the injected secure-store boundary and gives environment keys precedence', async () => {
    await storeGeminiApiKey('Bearer AIzaStoredCredential123');
    expect(await getConfiguredGeminiCredential()).toEqual({
      key: 'AIzaStoredCredential123',
      source: 'keyring',
    });

    process.env.GOOGLE_API_KEY = 'AIzaCiCredential456';
    expect(await getConfiguredGeminiCredential()).toEqual({
      key: 'AIzaCiCredential456',
      source: 'environment',
    });

    delete process.env.GOOGLE_API_KEY;
    await removeGeminiApiKey();
    expect(await getConfiguredGeminiCredential()).toEqual({ source: 'none' });
  });

  it('shows the default model and gives a setup link when no key is configured', async () => {
    const status = await getGeminiConfigStatus();
    expect(status.configured).toBe(false);
    expect(status.model).toBe('gemini-3.8-flash');
    await expect(validateConfiguredGeminiApiKey()).rejects.toThrow(GEMINI_API_KEY_URL);
  });

  it('fails explicitly when secure credential storage is unavailable', async () => {
    setGeminiCredentialBackendForTests({
      async get() {
        throw new Error('test backend unavailable');
      },
      async set() {
        throw new Error('test backend unavailable');
      },
      async delete() {
        throw new Error('test backend unavailable');
      },
    });

    await expect(getConfiguredGeminiCredential()).rejects.toThrow(
      /No plaintext-file fallback was used/
    );
    await expect(storeGeminiApiKey('AIzaNeverSaved123')).rejects.toThrow(
      /Secure Gemini credential storage is unavailable/
    );
  });

  it('validates replacement keys before saving and preserves the current key on rejection', async () => {
    await storeGeminiApiKey(mockGeminiKey('ExistingWorkingKey123'));
    const candidate = mockGeminiKey('RejectedReplacement456');
    globalThis.fetch = (async () =>
      geminiErrorResponse(400, 'INVALID_ARGUMENT', `API_KEY_INVALID ${candidate}`)) as typeof fetch;

    await expect(configureGeminiApiKey(candidate)).rejects.toThrow(/invalid, revoked, or unauthorized/i);
    expect(await getConfiguredGeminiCredential()).toEqual({
      key: mockGeminiKey('ExistingWorkingKey123'),
      source: 'keyring',
    });
  });

  it('distinguishes quota exhaustion and saves a key accepted by the API despite exhausted quota', async () => {
    const candidate = mockGeminiKey('QuotaLimitedKey123');
    globalThis.fetch = (async () =>
      geminiErrorResponse(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded')) as typeof fetch;

    const result = await configureGeminiApiKey(candidate);
    expect(result.valid).toBe(true);
    expect(result.error).toMatch(/quota is exhausted/i);
    expect(await getConfiguredGeminiCredential()).toEqual({
      key: candidate,
      source: 'keyring',
    });
  });

  it('classifies revoked keys, missing models, service outages, network failures, and timeouts', async () => {
    globalThis.fetch = (async () =>
      geminiErrorResponse(401, 'UNAUTHENTICATED', 'Credential revoked')) as typeof fetch;
    await expect(validateGeminiApiKeyCandidate(mockGeminiKey('RevokedCredential123'))).resolves.toMatchObject({
      valid: false,
      error: expect.stringMatching(/invalid, revoked, or unauthorized/i),
    });

    globalThis.fetch = (async () =>
      geminiErrorResponse(404, 'NOT_FOUND', 'Model not found')) as typeof fetch;
    await expect(validateGeminiApiKeyCandidate(mockGeminiKey('UnavailableModels123'))).resolves.toMatchObject({
      valid: false,
      error: expect.stringMatching(/all configured gemini models are unavailable/i),
    });

    globalThis.fetch = (async () =>
      geminiErrorResponse(503, 'UNAVAILABLE', 'Service unavailable')) as typeof fetch;
    await storeGeminiApiKey(mockGeminiKey('StillWorkingCredential123'));
    await expect(configureGeminiApiKey(mockGeminiKey('TemporaryOutage123'))).rejects.toThrow(
      /temporarily unavailable/i
    );
    expect(await getConfiguredGeminiCredential()).toEqual({
      key: mockGeminiKey('StillWorkingCredential123'),
      source: 'keyring',
    });

    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(validateGeminiApiKeyCandidate(mockGeminiKey('NetworkFailure123'))).resolves.toMatchObject({
      valid: false,
      error: expect.stringMatching(/network request could not complete/i),
    });

    globalThis.fetch = (async () => {
      throw new DOMException('Request timed out', 'TimeoutError');
    }) as typeof fetch;
    await expect(
      validateGeminiApiKeyCandidate(mockGeminiKey('TimedOutValidation123'), 25)
    ).resolves.toMatchObject({
      valid: false,
      error: expect.stringMatching(/validation timed out/i),
    });
  });

  it('redacts candidate credentials from validation errors and removes VS Code-only guidance', async () => {
    const candidate = mockGeminiKey('CredentialMustBeRedacted123');
    globalThis.fetch = (async () =>
      geminiErrorResponse(400, 'INVALID_ARGUMENT', `API_KEY_INVALID ${candidate}`)) as typeof fetch;

    const result = await validateGeminiApiKeyCandidate(candidate);
    expect(result.error).not.toContain(candidate);
    const generatedClient = fs.readFileSync(GEMINI_CLIENT_PATH, 'utf-8');
    expect(generatedClient).toContain('antislop config set-key');
    expect(generatedClient).not.toContain('Anti-Slop: Configure Gemini API Key');
  });

  it('validates a saved key through the existing Gemini SDK without exposing it', async () => {
    await storeGeminiApiKey(mockGeminiKey('MockedCredential789'));
    let requestUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestUrl = String(input);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const result = await validateConfiguredGeminiApiKey();
    expect(result.valid).toBe(true);
    expect(requestUrl).toContain(
      'generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'
    );
    expect(requestUrl).not.toContain(mockGeminiKey('MockedCredential789'));
  });

  it('reads terminal input in raw mode without echoing the API key', async () => {
    class TestInput extends PassThrough {
      isTTY = true;
      isRaw = false;
      setRawMode(mode: boolean): this {
        this.isRaw = mode;
        return this;
      }
    }

    const input = new TestInput();
    const output: string[] = [];
    const pending = promptHiddenApiKey(
      input as unknown as HiddenPromptInput,
      { write: (value: string) => output.push(value) }
    );
    input.write('AIzaHiddenPromptKey123\n');

    await expect(pending).resolves.toBe('AIzaHiddenPromptKey123');
    expect(output.join('')).not.toContain(mockGeminiKey('HiddenPromptKey123'));
    expect(input.isRaw).toBe(false);
    expect(input.isPaused()).toBe(true);
    expect(input.listenerCount('keypress')).toBe(0);
  });

  it('restores terminal input and releases listeners after cancellation', async () => {
    class TestInput extends PassThrough {
      isTTY = true;
      isRaw = false;
      setRawMode(mode: boolean): this {
        this.isRaw = mode;
        return this;
      }
    }

    const input = new TestInput();
    const pending = promptHiddenApiKey(input as unknown as HiddenPromptInput);
    const rejected = expect(pending).rejects.toThrow(/cancelled/i);
    input.emit('keypress', undefined, { name: 'c', ctrl: true });

    await rejected;
    expect(input.isRaw).toBe(false);
    expect(input.isPaused()).toBe(true);
    expect(input.listenerCount('keypress')).toBe(0);
    expect(input.listenerCount('error')).toBe(0);
    expect(input.listenerCount('close')).toBe(0);
  });

  it('rejects non-interactive input instead of waiting for CI input', async () => {
    const input = new EventEmitter() as HiddenPromptInput;
    Object.assign(input, { isTTY: false });
    await expect(promptHiddenApiKey(input)).rejects.toThrow(/interactive terminal/i);
  });

  it('registers all config commands and never prints environment credentials in status', () => {
    const help = execFileSync(process.execPath, [CLI_PATH, 'config', '--help'], {
      encoding: 'utf-8',
      env: { ...process.env, GEMINI_API_KEY: '', GOOGLE_API_KEY: '' },
    });
    expect(help).toContain('set-key');
    expect(help).toContain('status');
    expect(help).toContain('test-key');
    expect(help).toContain('remove-key');

    const secret = mockGeminiKey('MustRemainHidden012345');
    const status = execFileSync(process.execPath, [CLI_PATH, 'config', 'status'], {
      encoding: 'utf-8',
      env: { ...process.env, GEMINI_API_KEY: secret },
    });
    expect(status).toContain('configured (environment)');
    expect(status).not.toContain(secret);
  });

  it('does not wait for interactive key input in CI', () => {
    const result = spawnSync(
      process.execPath,
      [CLI_PATH, 'config', 'set-key'],
      {
        encoding: 'utf-8',
        timeout: 3000,
        env: { ...process.env, CI: 'true' },
      }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/disabled in CI/i);
  });
});
