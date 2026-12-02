import { normalizeSandboxServerUrl } from './settings-store';
import { ChromeLocalStorageArea, type TrustedStorageAreaPort } from './storage-area';

export interface CredentialStore {
  initialize(): Promise<void>;
  getProviderToken(key: string): Promise<string | undefined>;
  setProviderToken(key: string, value: string): Promise<void>;
  getSandboxToken(expectedServer?: string): Promise<string | undefined>;
  setSandboxToken(value: string, server?: string): Promise<void>;
  clearSandboxToken(): Promise<void>;
}

const SANDBOX_TOKEN_KEY = 'credentials.sandboxToken';

interface BoundSandboxTokenRecord {
  readonly server: string;
  readonly token: string;
}

function isBoundSandboxTokenRecord(value: unknown): value is BoundSandboxTokenRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.server === 'string' &&
    record.server.length > 0 &&
    typeof record.token === 'string' &&
    record.token.trim().length > 0
  );
}

export class ChromeCredentialStore implements CredentialStore {
  readonly #storage: TrustedStorageAreaPort;

  /**
   * Creates a credential store backed by an injected or real trusted Chrome storage boundary.
   */
  constructor(storage: TrustedStorageAreaPort = new ChromeLocalStorageArea()) {
    this.#storage = storage;
  }

  /**
   * Restricts the entire local storage area to trusted extension contexts before credential use.
   */
  async initialize(): Promise<void> {
    await this.#storage.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }

  /**
   * Reads a provider-owned credential only for trusted extension services.
   */
  async getProviderToken(key: string): Promise<string | undefined> {
    return this.#readCredential(`credentials.${key}`, 'Provider Access Token');
  }

  /**
   * Saves a provider-owned credential and redacts lower-level storage failures.
   */
  async setProviderToken(key: string, value: string): Promise<void> {
    await this.#writeCredential(`credentials.${key}`, value, 'Provider Access Token');
  }

  /** Reads the Sandbox Token only when it matches the expected Sandbox server binding. */
  async getSandboxToken(expectedServer?: string): Promise<string | undefined> {
    try {
      const value = (await this.#storage.get(SANDBOX_TOKEN_KEY))[SANDBOX_TOKEN_KEY];
      if (value === undefined) return undefined;
      if (typeof value === 'string') {
        if (value.trim().length === 0) throw new Error('Invalid stored value.');
        return value;
      }
      if (isBoundSandboxTokenRecord(value)) {
        if (expectedServer !== undefined) {
          let normalizedExpected: string;
          try {
            normalizedExpected = normalizeSandboxServerUrl(expectedServer);
          } catch {
            return undefined;
          }
          if (!normalizedExpected || value.server !== normalizedExpected) {
            return undefined;
          }
        }
        return value.token;
      }
      throw new Error('Invalid stored value.');
    } catch {
      throw new Error('Unable to read Sandbox Token.');
    }
  }

  /** Saves a nonblank Sandbox Token, optionally bound to a normalized Sandbox server URL. */
  async setSandboxToken(value: string, server?: string): Promise<void> {
    const normalized = value.trim();
    if (normalized.length === 0) {
      throw new Error('Sandbox Token must not be blank.');
    }
    const normalizedServer = server === undefined ? undefined : normalizeSandboxServerUrl(server);
    const storedValue: string | BoundSandboxTokenRecord =
      normalizedServer && normalizedServer.length > 0
        ? { server: normalizedServer, token: normalized }
        : normalized;
    try {
      await this.#storage.set({ [SANDBOX_TOKEN_KEY]: storedValue });
    } catch {
      throw new Error('Unable to store Sandbox Token.');
    }
  }

  /** Unbinds and deletes the stored Sandbox Token. */
  async clearSandboxToken(): Promise<void> {
    try {
      if (this.#storage.remove) {
        await this.#storage.remove(SANDBOX_TOKEN_KEY);
      } else {
        await this.#storage.set({ [SANDBOX_TOKEN_KEY]: undefined });
      }
    } catch {
      throw new Error('Unable to clear Sandbox Token.');
    }
  }

  /**
   * Reads and validates one credential without returning non-string storage values.
   */
  async #readCredential(key: string, label: string): Promise<string | undefined> {
    try {
      const value = (await this.#storage.get(key))[key];
      if (value === undefined) {
        return undefined;
      }
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error('Invalid stored value.');
      }
      return value;
    } catch {
      throw new Error(`Unable to read ${label}.`);
    }
  }

  /**
   * Writes one trimmed credential while replacing unsafe storage errors with a stable message.
   */
  async #writeCredential(key: string, value: string, label: string): Promise<void> {
    const normalized = value.trim();
    if (normalized.length === 0) {
      throw new Error(`${label} must not be blank.`);
    }

    try {
      await this.#storage.set({ [key]: normalized });
    } catch {
      throw new Error(`Unable to store ${label}.`);
    }
  }
}
