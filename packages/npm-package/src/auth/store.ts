import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StoredAuthSession } from '@anti-slop/shared';

export function getAuthDirPath(): string {
  const fileOverride = process.env.ANTISLOP_AUTH_FILE?.trim();
  if (fileOverride) {
    return path.dirname(path.resolve(fileOverride));
  }
  const homeOverride = process.env.ANTISLOP_HOME?.trim();
  if (homeOverride) {
    return path.resolve(homeOverride);
  }
  return path.join(os.homedir(), '.antislop');
}

export function getAuthFilePath(): string {
  const fileOverride = process.env.ANTISLOP_AUTH_FILE?.trim();
  if (fileOverride) {
    return path.resolve(fileOverride);
  }
  return path.join(getAuthDirPath(), 'auth.json');
}

export function loadStoredAuthSession(): StoredAuthSession | null {
  try {
    const filePath = getAuthFilePath();
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredAuthSession>;
    if (!parsed || typeof parsed !== 'object' || !parsed.dashboardUrl || !parsed.supabaseUrl) {
      return null;
    }
    return parsed as StoredAuthSession;
  } catch {
    return null;
  }
}

export function saveStoredAuthSession(session: StoredAuthSession): void {
  const dir = getAuthDirPath();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = getAuthFilePath();
  fs.writeFileSync(filePath, JSON.stringify(session, null, 2), {
    encoding: 'utf-8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod failures on unsupported filesystems
  }
}

export function clearStoredAuthSession(): void {
  try {
    const filePath = getAuthFilePath();
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors
  }
}
