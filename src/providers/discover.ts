import {
  ProviderRegistry,
  registeredProviders,
  type ProviderHost,
} from "./registry";

// Conventional entrypoints register themselves; the Agent never imports a concrete model.
import.meta.glob("./*/register.ts", { eager: true });

export function createProviders(host: ProviderHost): ProviderRegistry {
  return new ProviderRegistry(registeredProviders(), host);
}
