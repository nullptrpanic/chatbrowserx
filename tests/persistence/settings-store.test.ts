import { describe, expect, it } from 'vitest';
import { ChromeSettingsStore, DEFAULT_APP_SETTINGS } from '../../src/persistence/settings-store';
import { MemoryStorageArea } from './test-helpers';

describe('ChromeSettingsStore', () => {
  it.each(['max', 'ultra'] as const)(
    'persists and reloads Codex effort %s',
    async (reasoningEffort) => {
      const storage = new MemoryStorageArea();
      await new ChromeSettingsStore(storage).save({
        ...DEFAULT_APP_SETTINGS,
        reasoningEffort,
      });

      await expect(new ChromeSettingsStore(storage).get()).resolves.toEqual({
        ...DEFAULT_APP_SETTINGS,
        reasoningEffort,
      });
    },
  );

  it('fills optional defaults when reading partial stored settings', async () => {
    const storage = new MemoryStorageArea();
    storage.values['settings.app'] = {
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'system',
    };

    await expect(new ChromeSettingsStore(storage).get()).resolves.toMatchObject({
      sandboxServer: '',
      credentialSource: 'manual',
    });
  });

  it('strips retired keys when reading stored settings from an earlier extension build', async () => {
    const storage = new MemoryStorageArea();
    storage.values['settings.app'] = {
      providerId: 'codex',
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      historyMessageLimit: 50,
      sandboxServer: 'http://127.0.0.1:8787',
      credentialSource: 'sandbox',
      authPath: '~/.codex/auth.json',
    };

    const settings = await new ChromeSettingsStore(storage).get();

    expect(settings).toEqual({
      providerId: 'codex',
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: 'http://127.0.0.1:8787',
      credentialSource: 'sandbox',
      authPath: '~/.codex/auth.json',
    });
    expect('historyMessageLimit' in settings).toBe(false);
  });

  it('returns exact defaults and saves normalized valid settings', async () => {
    const storage = new MemoryStorageArea();
    const store = new ChromeSettingsStore(storage);

    await expect(store.get()).resolves.toEqual(DEFAULT_APP_SETTINGS);
    await store.save({
      model: '  gpt-5.6-terra  ',
      reasoningEffort: 'high',
      systemPrompt: 'Keep browser actions concise.',
      language: 'zh-CN',
      sandboxServer: ' https://sandbox.test/base/ ',
    });

    await expect(store.get()).resolves.toEqual({
      model: 'gpt-5.6-terra',
      reasoningEffort: 'high',
      systemPrompt: 'Keep browser actions concise.',
      language: 'zh-CN',
      sandboxServer: 'https://sandbox.test/base',
      credentialSource: 'manual',
      providerId: '',
      authPath: '',
    });
  });

  it.each([
    ['http://localhost:8787/', 'http://localhost:8787'],
    ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
    ['http://[::1]:8787/root/', 'http://[::1]:8787/root'],
    ['https://sandbox.example.com/root/', 'https://sandbox.example.com/root'],
  ])('accepts and normalizes sandbox server %s', async (sandboxServer, expected) => {
    const store = new ChromeSettingsStore(new MemoryStorageArea());

    await store.save({ ...DEFAULT_APP_SETTINGS, sandboxServer });

    await expect(store.get()).resolves.toMatchObject({
      sandboxServer: expected,
    });
  });

  it.each([
    'http://sandbox.example.com',
    'https://user:password@sandbox.example.com',
    'https://sandbox.example.com/path?query=1',
    'https://sandbox.example.com/path#fragment',
    'ftp://sandbox.example.com',
  ])('rejects unsafe sandbox server %s', async (sandboxServer) => {
    const store = new ChromeSettingsStore(new MemoryStorageArea());

    await expect(store.save({ ...DEFAULT_APP_SETTINGS, sandboxServer })).rejects.toThrow(
      /invalid app settings/i,
    );
  });

  it('rejects invalid settings and resets without deleting credentials', async () => {
    const storage = new MemoryStorageArea();
    storage.values['credentials.accessToken'] = 'keep-me';
    const store = new ChromeSettingsStore(storage);

    await expect(
      store.save({ ...DEFAULT_APP_SETTINGS, reasoningEffort: 'x'.repeat(65) }),
    ).rejects.toThrow(/invalid app settings/i);
    await store.reset();

    expect(storage.values['credentials.accessToken']).toBe('keep-me');
    await expect(store.get()).resolves.toEqual(DEFAULT_APP_SETTINGS);
  });
});
