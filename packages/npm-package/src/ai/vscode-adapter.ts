export interface CliVscodeRuntimeConfig {
  model?: string;
  geminiApiKey?: string;
  logger?: (message: string) => void;
  openExternalHandler?: (url: string) => Promise<boolean> | boolean;
}

interface CliVscodeRuntimeState {
  secrets: Map<string, string>;
  config: Map<string, unknown>;
  globalState: Map<string, unknown>;
  logger?: (message: string) => void;
  openExternalHandler?: (url: string) => Promise<boolean> | boolean;
}

const RUNTIME_SYMBOL = Symbol.for('antislop.cli.vscodeAdapterState');

function getRuntimeState(): CliVscodeRuntimeState {
  const g = globalThis as Record<symbol, CliVscodeRuntimeState | undefined>;
  if (!g[RUNTIME_SYMBOL]) {
    g[RUNTIME_SYMBOL] = {
      secrets: new Map<string, string>(),
      config: new Map<string, unknown>(),
      globalState: new Map<string, unknown>(),
    };
  }
  return g[RUNTIME_SYMBOL]!;
}

/**
 * Configure the shared CLI-side VS Code adapter state before invoking compiled
 * extension AI modules (shared across both Vitest `src/` and `dist/` CJS).
 */
export function configureCliVscodeRuntime(options: CliVscodeRuntimeConfig): void {
  const state = getRuntimeState();
  state.secrets.clear();
  state.config.clear();

  if (options.model !== undefined) {
    state.config.set('model', options.model);
  }
  if (options.geminiApiKey !== undefined && options.geminiApiKey.trim().length > 0) {
    state.secrets.set('antiSlop.geminiApiKey', options.geminiApiKey.trim());
    state.config.set('geminiApiKey', options.geminiApiKey.trim());
  }
  state.logger = options.logger;
  state.openExternalHandler = options.openExternalHandler;
}

/**
 * Reset CLI-side VS Code adapter state (primarily for isolated unit tests).
 */
export function resetCliVscodeRuntime(): void {
  const state = getRuntimeState();
  state.secrets.clear();
  state.config.clear();
  state.globalState.clear();
  state.logger = undefined;
  state.openExternalHandler = undefined;
}

export const ConfigurationTarget = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
} as const;

export const Uri = {
  parse(value: string) {
    return {
      scheme: value.split(':')[0] || 'https',
      fsPath: value,
      toString: () => value,
    };
  },
  file(value: string) {
    return {
      scheme: 'file',
      fsPath: value,
      toString: () => value,
    };
  },
};

export const workspace = {
  getConfiguration(_section?: string) {
    const state = getRuntimeState();
    return {
      get<T>(key: string, defaultValue?: T): T | undefined {
        if (state.config.has(key)) {
          return state.config.get(key) as T;
        }
        return defaultValue;
      },
      async update(key: string, value: unknown): Promise<void> {
        if (value === undefined || value === '') {
          state.config.delete(key);
        } else {
          state.config.set(key, value);
        }
      },
    };
  },
};

export const window = {
  createOutputChannel(channelName: string) {
    return {
      name: channelName,
      append(value: string): void {
        const logFn = getRuntimeState().logger;
        if (logFn && value.trim()) {
          logFn(value.trimEnd());
        }
      },
      appendLine(value: string): void {
        const logFn = getRuntimeState().logger;
        if (logFn) {
          logFn(value);
        }
      },
      clear(): void {},
      show(): void {},
      hide(): void {},
      dispose(): void {},
    };
  },
};

export const env = {
  async openExternal(target: { toString(): string }): Promise<boolean> {
    const handler = getRuntimeState().openExternalHandler;
    if (handler) {
      return Boolean(await handler(target.toString()));
    }
    return false;
  },
};

export interface CliExtensionContext {
  readonly subscriptions: Array<{ dispose(): void }>;
  readonly secrets: {
    get(key: string): Promise<string | undefined>;
    store(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  readonly globalState: {
    get<T>(key: string, defaultValue?: T): T | undefined;
    update(key: string, value: unknown): Promise<void>;
  };
}

/**
 * Create a lightweight CLI ExtensionContext compatible with GeminiService.getInstance(context).
 */
export function createCliExtensionContext(): CliExtensionContext {
  return {
    subscriptions: [],
    secrets: {
      async get(key: string): Promise<string | undefined> {
        return getRuntimeState().secrets.get(key);
      },
      async store(key: string, value: string): Promise<void> {
        getRuntimeState().secrets.set(key, value);
      },
      async delete(key: string): Promise<void> {
        getRuntimeState().secrets.delete(key);
      },
    },
    globalState: {
      get<T>(key: string, defaultValue?: T): T | undefined {
        const state = getRuntimeState().globalState;
        return state.has(key) ? (state.get(key) as T) : defaultValue;
      },
      async update(key: string, value: unknown): Promise<void> {
        getRuntimeState().globalState.set(key, value);
      },
    },
  };
}
