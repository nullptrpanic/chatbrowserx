import type { CredentialStore } from '../persistence/credential-store';
import type { AppSettings, SettingsStore } from '../persistence/settings-store';
import type { SandboxClient } from '../sandbox/sandbox-client';
import type { CredentialSyncSelection, CredentialSyncStatus, Provider } from './provider';

export type ProviderCredentialKind = 'access_token' | 'api_key';
export type ProviderModelInputKind = 'select' | 'endpoint';

export interface ProviderDescriptor {
  readonly id: string;
  readonly name: string;
  readonly supportsSandboxSync?: boolean;
  readonly credentialKind?: ProviderCredentialKind;
  readonly modelInputKind?: ProviderModelInputKind | undefined;
  readonly defaults: {
    readonly model: string;
    readonly reasoningEffort: string;
    readonly authPath: string;
  };
}

export interface ProviderHost {
  readonly settings: Pick<SettingsStore, 'get'>;
  readonly credentials: Pick<CredentialStore, 'getProviderToken' | 'setProviderToken'>;
  readonly sandbox: Pick<SandboxClient, 'configurationKey' | 'readCredential'>;
}

export interface ProviderRegistration extends ProviderDescriptor {
  readonly default?: boolean;
  /** Opaque storage name owned by this provider; it need not match a model or vendor name. */
  readonly credentialKey: string;
  readonly create: (host: ProviderHost) => Provider;
}

const registrations = new Map<string, ProviderRegistration>();

export function register(definition: ProviderRegistration): void {
  if (registrations.has(definition.id)) throw new Error('Duplicate provider registration.');
  registrations.set(definition.id, definition);
}

export function registeredProviders(): readonly ProviderRegistration[] {
  return [...registrations.values()];
}

export interface ProviderConfiguration {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly credentialSource: 'manual' | 'sandbox';
  readonly credentialSyncStatus?: CredentialSyncStatus | undefined;
  readonly authPath: string;
  readonly hasAccessToken: boolean;
  readonly providers: readonly ProviderDescriptor[];
}

interface ProviderInstance {
  readonly id: string;
  readonly identity: string;
  readonly provider: Provider;
  readonly liveSettings: { current: AppSettings };
}

/** Resolves registered implementations and configuration without inspecting their wire protocol. */
export class ProviderRegistry {
  private readonly instances = new Map<string, ProviderInstance>();
  private preview: ProviderInstance | undefined;
  private readonly defaultProvider: ProviderRegistration;

  constructor(
    private readonly definitions: readonly ProviderRegistration[],
    private readonly host: ProviderHost,
  ) {
    const defaults = definitions.filter((definition) => definition.default);
    const [defaultProvider] = defaults;
    if (defaults.length !== 1 || !defaultProvider)
      throw new Error('Exactly one default provider must be registered.');
    if (new Set(definitions.map((definition) => definition.id)).size !== definitions.length)
      throw new Error('Duplicate provider registration.');
    this.defaultProvider = defaultProvider;
  }

  async resolve(providerId?: string) {
    const saved = await this.host.settings.get();
    if (!providerId) return this.resolveSettings(saved);
    const target = this.definition(providerId);
    const savedMatches = saved.providerId
      ? saved.providerId === target.id
      : target.id === this.defaultProvider.id;
    if (savedMatches) return this.resolveSettings(saved);
    const cached = this.instances.get(target.id);
    if (cached) {
      return {
        provider: cached.provider,
        providerId: target.id,
        settings: cached.liveSettings.current,
      };
    }
    return this.resolveSettings(
      {
        ...saved,
        providerId: target.id,
        model: target.defaults.model,
        reasoningEffort: target.defaults.reasoningEffort,
        credentialSource: 'manual',
        authPath: this.supportsSandboxSync(target) ? target.defaults.authPath : '',
      },
      true,
    );
  }

  async resolvedSettings(): Promise<AppSettings> {
    const saved = await this.host.settings.get();
    const definition = this.definition(saved.providerId);
    const sandboxAllowed = this.supportsSandboxSync(definition);
    return {
      ...saved,
      providerId: definition.id,
      model: saved.model || definition.defaults.model,
      reasoningEffort: saved.reasoningEffort || definition.defaults.reasoningEffort,
      credentialSource: sandboxAllowed ? (saved.credentialSource ?? 'manual') : 'manual',
      authPath: sandboxAllowed ? saved.authPath || definition.defaults.authPath : '',
    };
  }

  /** Refreshes saved Sandbox credentials, or tests settings before they are saved. */
  async syncToken(selection?: CredentialSyncSelection): Promise<CredentialSyncStatus> {
    const settings = await this.host.settings.get();
    const selected = selection
      ? {
          ...settings,
          providerId: selection.providerId ?? settings.providerId ?? '',
          credentialSource: 'sandbox' as const,
          authPath: selection.authPath,
        }
      : settings;
    const definition = this.definition(selected.providerId || undefined);
    if (!this.supportsSandboxSync(definition) || selected.credentialSource !== 'sandbox')
      return 'idle';
    const { provider } = this.resolveSettings(selected, selection !== undefined);
    return (await provider.credentialSync?.refresh()) ?? 'failed';
  }

  private resolveSettings(
    settings: AppSettings,
    preview = false,
  ): {
    provider: Provider;
    settings: AppSettings;
    providerId: string;
  } {
    const definition = this.definition(settings.providerId);
    const sandboxAllowed = this.supportsSandboxSync(definition);
    const credentialSource = sandboxAllowed ? (settings.credentialSource ?? 'manual') : 'manual';
    const resolved: AppSettings = {
      ...settings,
      providerId: definition.id,
      model: settings.model || definition.defaults.model,
      reasoningEffort: settings.reasoningEffort || definition.defaults.reasoningEffort,
      credentialSource,
      authPath: sandboxAllowed ? settings.authPath || definition.defaults.authPath : '',
    };
    const identity = JSON.stringify([
      resolved.credentialSource,
      resolved.authPath,
      resolved.sandboxServer ?? '',
    ]);
    let cached = this.instances.get(definition.id);
    if (cached?.identity === identity) {
      cached.liveSettings.current = resolved;
    } else {
      const draft =
        this.preview?.id === definition.id && this.preview.identity === identity
          ? this.preview
          : undefined;
      if (draft) {
        draft.liveSettings.current = resolved;
        cached = draft;
      } else {
        const liveSettings = { current: resolved };
        cached = {
          id: definition.id,
          identity,
          liveSettings,
          provider: definition.create({
            ...this.host,
            settings: { get: async () => liveSettings.current },
          }),
        };
      }
      if (preview) this.preview = cached;
      else {
        this.instances.set(definition.id, cached);
        if (draft) this.preview = undefined;
      }
    }
    return {
      provider: cached.provider,
      providerId: definition.id,
      settings: resolved,
    };
  }

  private async resolveForProvider(providerId?: string) {
    const saved = await this.host.settings.get();
    if (!providerId) return this.resolveSettings(saved);
    const target = this.definition(providerId);
    const savedMatches = saved.providerId
      ? saved.providerId === target.id
      : target.id === this.defaultProvider.id;
    if (savedMatches) return this.resolveSettings(saved);
    return this.resolveSettings(
      {
        ...saved,
        providerId: target.id,
        model: target.defaults.model,
        reasoningEffort: target.defaults.reasoningEffort,
        credentialSource: 'manual',
        authPath: this.supportsSandboxSync(target) ? target.defaults.authPath : '',
      },
      true,
    );
  }

  async configuration(providerId?: string): Promise<ProviderConfiguration> {
    const {
      provider,
      settings,
      providerId: resolvedId,
    } = await this.resolveForProvider(providerId);
    const definition = this.definition(resolvedId);
    return {
      providerId: resolvedId,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
      credentialSource: settings.credentialSource ?? 'manual',
      ...(settings.credentialSource === 'sandbox'
        ? {
            credentialSyncStatus: (await provider.credentialSync?.getStatus()) ?? 'failed',
          }
        : {}),
      authPath: settings.authPath ?? '',
      hasAccessToken:
        (await this.host.credentials
          .getProviderToken(definition.credentialKey)
          .catch(() => undefined)) !== undefined,
      providers: this.definitions.map((candidate) => ({
        id: candidate.id,
        name: candidate.name,
        supportsSandboxSync: this.supportsSandboxSync(candidate),
        credentialKind: this.credentialKind(candidate),
        modelInputKind: this.modelInputKind(candidate),
        defaults: candidate.defaults,
      })),
    };
  }

  async readToken(providerId?: string): Promise<string | undefined> {
    const targetId = providerId || (await this.host.settings.get()).providerId;
    const definition = this.definition(targetId);
    return this.host.credentials.getProviderToken(definition.credentialKey);
  }

  async saveToken(value: string, providerId?: string): Promise<void> {
    const targetId = providerId || (await this.host.settings.get()).providerId;
    const definition = this.definition(targetId);
    await this.host.credentials.setProviderToken(definition.credentialKey, value);
  }

  async listModels(signal: AbortSignal, providerId?: string) {
    return (await this.resolveForProvider(providerId)).provider.listModels(signal);
  }

  private supportsSandboxSync(definition: ProviderRegistration): boolean {
    return definition.supportsSandboxSync ?? true;
  }

  private credentialKind(definition: ProviderRegistration): ProviderCredentialKind {
    return definition.credentialKind ?? 'access_token';
  }

  private modelInputKind(definition: ProviderRegistration): ProviderModelInputKind {
    return definition.modelInputKind ?? 'select';
  }

  private definition(id?: string): ProviderRegistration {
    const definition = id
      ? this.definitions.find((candidate) => candidate.id === id)
      : this.defaultProvider;
    if (!definition) throw new Error('The configured provider is unavailable.');
    return definition;
  }
}
