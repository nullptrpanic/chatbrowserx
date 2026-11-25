import { register } from "../registry";
import { CodexProvider } from "./provider";
import { CodexCredentials } from "./credentials";
import { CODEX_MODEL } from "./codex-constants";

register({
  id: "codex",
  name: "Codex",
  default: true,
  credentialKey: "codexAccessToken",
  defaults: {
    model: CODEX_MODEL,
    reasoningEffort: "medium",
    authPath: "~/.codex/auth.json",
  },
  create: (host) =>
    new CodexProvider(
      new CodexCredentials(
        {
          getAccessToken: () =>
            host.credentials.getProviderToken("codexAccessToken"),
        },
        host.settings,
        host.sandbox,
      ),
    ),
});
