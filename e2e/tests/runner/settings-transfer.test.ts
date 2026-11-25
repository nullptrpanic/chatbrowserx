import { describe, expect, it } from "vitest";
import { settingsTransferPayload } from "../../runner/settings-transfer";

describe("live settings transfer", () => {
  it.each(["max", "ultra", "provider-specific"])(
    "preserves provider effort %s for isolated builds",
    (reasoningEffort) => {
      expect(
        settingsTransferPayload({
          reasoningEffort,
          systemPrompt: "",
          language: "en",
          accessToken: "codex-test-token",
        }),
      ).toMatchObject({ reasoningEffort });
    },
  );

  it("copies the execution settings and credentials needed by an isolated baseline build", () => {
    expect(
      settingsTransferPayload({
        model: "gpt-5.6-terra",
        reasoningEffort: "high",
        systemPrompt: "Keep browser actions bounded.",
        language: "zh-CN",
        sandboxServer: "https://sandbox.example.test",
        accessToken: "codex-test-token",
        sandboxToken: "sandbox-test-token",
        ignored: "not copied",
      }),
    ).toEqual({
      model: "gpt-5.6-terra",
      reasoningEffort: "high",
      systemPrompt: "Keep browser actions bounded.",
      language: "zh-CN",
      sandboxServer: "https://sandbox.example.test",
      accessToken: "codex-test-token",
      sandboxToken: "sandbox-test-token",
    });
  });

  it("rejects a source extension without a model credential", () => {
    expect(() =>
      settingsTransferPayload({
        reasoningEffort: "medium",
        systemPrompt: "",
        language: "system",
        accessToken: "",
      }),
    ).toThrow("model access token");
  });

  it("preserves Sandbox authentication without requiring a manual model token", () => {
    expect(
      settingsTransferPayload({
        providerId: "fixture",
        model: "fixture-model",
        reasoningEffort: "deep",
        systemPrompt: "",
        language: "en",
        credentialSource: "sandbox",
        authPath: "/private/fixture.json",
        sandboxServer: "https://sandbox.example.test",
        sandboxToken: "fixture-sandbox-token",
        accessToken: "",
      }),
    ).toEqual({
      providerId: "fixture",
      model: "fixture-model",
      reasoningEffort: "deep",
      systemPrompt: "",
      language: "en",
      credentialSource: "sandbox",
      authPath: "/private/fixture.json",
      sandboxServer: "https://sandbox.example.test",
      sandboxToken: "fixture-sandbox-token",
    });
  });

  it("omits empty optional credentials rejected by the settings protocol", () => {
    expect(
      settingsTransferPayload({
        reasoningEffort: "medium",
        systemPrompt: "",
        language: "system",
        sandboxServer: "",
        accessToken: "codex-test-token",
        sandboxToken: "",
      }),
    ).toEqual({
      reasoningEffort: "medium",
      systemPrompt: "",
      language: "system",
      sandboxServer: "",
      accessToken: "codex-test-token",
    });
  });
});
