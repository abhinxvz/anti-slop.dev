import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PersistentAiConsentRecord {
  readonly consented: boolean;
  readonly updatedAt?: string;
}

/**
 * Resolve the persistent CLI AI consent file path.
 * Supports `ANTISLOP_AI_CONSENT_FILE` or `ANTISLOP_HOME` env overrides for isolated tests.
 */
export function resolveCliConsentFilePath(): string {
  const explicitFile = process.env.ANTISLOP_AI_CONSENT_FILE?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }
  const homeBase = process.env.ANTISLOP_HOME?.trim() || path.join(os.homedir(), '.antislop');
  return path.join(homeBase, 'consent.json');
}

export function readPersistentAiConsent(
  filePath: string = resolveCliConsentFilePath()
): PersistentAiConsentRecord {
  try {
    if (!fs.existsSync(filePath)) {
      return { consented: false };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
      aiConsent?: unknown;
      updatedAt?: unknown;
    };
    return {
      consented: parsed?.aiConsent === true,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch {
    return { consented: false };
  }
}

export function writePersistentAiConsent(
  consented: boolean,
  filePath: string = resolveCliConsentFilePath()
): string {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload = {
    aiConsent: consented,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), {
    encoding: 'utf-8',
    mode: 0o600,
  });
  return filePath;
}

export interface ProjectCommandAuthorizationRecord {
  readonly authorized: boolean;
  readonly updatedAt?: string;
}

interface CommandAuthorizationStore {
  projects?: Record<string, { authorized?: unknown; updatedAt?: unknown }>;
}

/**
 * Resolve the persistent CLI command-authorization file path (strictly separate from AI consent).
 * Supports `ANTISLOP_COMMAND_AUTH_FILE` or `ANTISLOP_HOME` overrides for isolated tests.
 */
export function resolveCommandAuthFilePath(): string {
  const explicitFile = process.env.ANTISLOP_COMMAND_AUTH_FILE?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }
  const homeBase = process.env.ANTISLOP_HOME?.trim() || path.join(os.homedir(), '.antislop');
  return path.join(homeBase, 'command-auth.json');
}

function normalizeProjectKey(projectPath: string): string {
  const resolved = path.resolve(projectPath || '.');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function readProjectCommandAuthorization(
  projectPath: string,
  filePath: string = resolveCommandAuthFilePath()
): ProjectCommandAuthorizationRecord {
  try {
    if (!fs.existsSync(filePath)) {
      return { authorized: false };
    }
    const store = JSON.parse(
      fs.readFileSync(filePath, 'utf-8')
    ) as CommandAuthorizationStore;
    const key = normalizeProjectKey(projectPath);
    const entry = store?.projects?.[key];
    return {
      authorized: entry?.authorized === true,
      updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : undefined,
    };
  } catch {
    return { authorized: false };
  }
}

export function writeProjectCommandAuthorization(
  projectPath: string,
  authorized: boolean,
  filePath: string = resolveCommandAuthFilePath()
): string {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let existing: CommandAuthorizationStore = { projects: {} };
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as CommandAuthorizationStore;
      if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
        existing = parsed;
      }
    }
  } catch {
    existing = { projects: {} };
  }

  const key = normalizeProjectKey(projectPath);
  const nextProjects = { ...(existing.projects ?? {}) };
  if (authorized) {
    nextProjects[key] = {
      authorized: true,
      updatedAt: new Date().toISOString(),
    };
  } else {
    delete nextProjects[key];
  }

  fs.writeFileSync(
    filePath,
    JSON.stringify({ projects: nextProjects }, null, 2),
    {
      encoding: 'utf-8',
      mode: 0o600,
    }
  );
  return filePath;
}
