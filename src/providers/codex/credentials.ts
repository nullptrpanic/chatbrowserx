import type { SettingsStore } from "../../persistence/settings-store";
import type { SandboxClient } from "../../sandbox/sandbox-client";
import type { CredentialSyncStatus, ProviderCredentialSync } from "../provider";
import { providerErrorFromCode } from "../provider-error";
import { extractAccessTokenClaims } from "./access-token";

const TOKEN_CACHE_MS = 5 * 60_000;
const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 30_000;

interface CachedSandboxToken {
  readonly value: string;
  readonly syncedAt: number;
  readonly expiresAtMs: number | null;
}

interface SandboxCredential {
  readonly path: string;
  readonly configuration: object | null;
  status: CredentialSyncStatus;
  token?: CachedSandboxToken;
  pending?: Promise<string>;
}

function isTokenUsable(token: CachedSandboxToken, now: number): boolean {
  if (now - token.syncedAt >= TOKEN_CACHE_MS) return false;
  if (
    token.expiresAtMs !== null &&
    now >= token.expiresAtMs - TOKEN_EXPIRY_SAFETY_MARGIN_MS
  ) {
    return false;
  }
  return true;
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(providerErrorFromCode("ABORTED"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(providerErrorFromCode("ABORTED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Host-owned authentication. Tokens never pass through model tools or conversation persistence. */
export class CodexCredentials {
  private credential: SandboxCredential | null = null;

  readonly credentialSync: ProviderCredentialSync = {
    getStatus: async () => (await this.currentCredential())?.status ?? "idle",
    refresh: async () => {
      const credential = await this.currentCredential();
      if (!credential) return "idle";
      return this.refresh(credential).then(
        () => "synced",
        () => "failed",
      );
    },
  };

  constructor(
    private readonly manual: { getAccessToken(): Promise<string | undefined> },
    private readonly settings: Pick<SettingsStore, "get">,
    private readonly sandbox: Pick<
      SandboxClient,
      "configurationKey" | "readCredential"
    >,
  ) {}

  invalidate(staleToken?: string): void {
    if (!this.credential?.token) return;
    if (
      staleToken === undefined ||
      this.credential.token.value === staleToken
    ) {
      delete this.credential.token;
    }
  }

  async getAccessToken(signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) throw providerErrorFromCode("ABORTED");
    const credential = await awaitWithSignal(this.currentCredential(), signal);
    if (!credential)
      return awaitWithSignal(this.manual.getAccessToken(), signal);
    const token = credential.token;
    if (token && isTokenUsable(token, Date.now())) return token.value;
    return awaitWithSignal(this.refresh(credential), signal);
  }

  private async currentCredential(): Promise<SandboxCredential | null> {
    const settings = await this.settings.get();
    if (settings.credentialSource !== "sandbox") {
      this.credential = null;
      return null;
    }
    const path = settings.authPath || "~/.codex/auth.json";
    const configuration = await this.sandbox.configurationKey();
    if (
      this.credential?.path !== path ||
      this.credential.configuration !== configuration
    ) {
      this.credential = {
        path,
        configuration,
        status: configuration ? "idle" : "failed",
      };
    }
    return this.credential;
  }

  private async refresh(credential: SandboxCredential): Promise<string> {
    if (credential.pending) return credential.pending;
    if (!credential.configuration)
      throw providerErrorFromCode("AUTH", { credentialSource: "sandbox" });
    credential.pending = this.sandbox
      .readCredential(
        credential.path,
        ["tokens", "access_token"],
        AbortSignal.timeout(10_000),
      )
      .then(async (token) => {
        if (
          (await this.sandbox.configurationKey()) !== credential.configuration
        )
          throw providerErrorFromCode("AUTH");
        const claims = extractAccessTokenClaims(token);
        credential.token = {
          value: token,
          syncedAt: Date.now(),
          expiresAtMs: claims.expiresAtMs,
        };
        credential.status = "synced";
        return token;
      })
      .catch(() => {
        delete credential.token;
        credential.status = "failed";
        throw providerErrorFromCode("AUTH", { credentialSource: "sandbox" });
      })
      .finally(() => {
        delete credential.pending;
      });
    return credential.pending;
  }
}
