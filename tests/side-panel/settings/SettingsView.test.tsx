import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  SettingsView,
  type SettingsViewProps,
} from '../../../src/side-panel/settings/SettingsView';
import { DEFAULT_APP_SETTINGS } from '../../../src/persistence/settings-store';
import { createTranslator } from '../../../src/shared/i18n/i18n';
import type { SavePanelSettingsInput } from '../../../src/tasks/panel-service';

const settings = {
  ...DEFAULT_APP_SETTINGS,
  model: 'configured-model',
  reasoningEffort: 'medium',
  authPath: '/fixture/auth.json',
  hasAccessToken: true,
};
const loaded = {
  ...settings,
  accessToken: 'manual-secret',
  models: [
    {
      id: 'discovered-model',
      name: 'Discovered model',
      contextWindow: 100000,
      defaultReasoningEffort: 'deep',
      reasoningEfforts: ['fast', 'deep'],
    },
  ] as const,
};
const t = createTranslator('en');
const syncToken = async () => 'synced' as const;

describe('backend-driven settings', () => {
  it('does not reset an unsaved model when a snapshot repeats the provider catalog', async () => {
    const user = userEvent.setup();
    const onLoad = async () => loaded;
    const onSave = vi.fn(async () => undefined);
    const { rerender } = render(
      <SettingsView
        settings={{ ...settings, providers: [] }}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    await screen.findByDisplayValue('manual-secret');
    const model = screen.getByRole('textbox', { name: 'Custom model' });
    await user.clear(model);
    await user.type(model, 'unsaved-model');
    rerender(
      <SettingsView
        settings={{ ...settings, providers: [] }}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    expect(model).toHaveValue('unsaved-model');
  });

  it('selects registered provider defaults without carrying the previous provider secret', async () => {
    const user = userEvent.setup();
    const providers = ['first', 'second'].map((id) => ({
      id,
      name: id,
      defaults: {
        model: `${id}-model`,
        reasoningEffort: 'deep',
        authPath: `/${id}/auth`,
      },
    }));
    const onSave = vi.fn<(input: SavePanelSettingsInput) => Promise<void>>(async () => undefined);
    render(
      <SettingsView
        settings={{ ...settings, providerId: 'first', providers }}
        t={t}
        onLoad={async () => ({ ...loaded, providerId: 'first', providers })}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    await screen.findByDisplayValue('manual-secret');
    await user.click(screen.getByRole('combobox', { name: 'Model provider' }));
    await user.click(screen.getByRole('option', { name: 'second' }));
    expect(screen.getByRole('textbox', { name: 'Model' })).toHaveValue('second-model');
    expect(screen.getByLabelText('Reasoning effort')).toHaveValue('deep');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      providerId: 'second',
      model: 'second-model',
      authPath: '/second/auth',
    });
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty('accessToken');
  });

  it.each([{ models: [] }, { models: loaded.models }])(
    'keeps reasoning editable when the configured model is absent from the catalog ($models)',
    async ({ models }) => {
      const user = userEvent.setup();
      const onSave = vi.fn<(input: SavePanelSettingsInput) => Promise<void>>(async () => undefined);
      render(
        <SettingsView
          settings={settings}
          t={t}
          onLoad={async () => ({ ...loaded, models })}
          onSave={onSave}
          onSyncToken={syncToken}
        />,
      );
      await screen.findByDisplayValue('manual-secret');
      const effort = screen.getByRole('textbox', { name: 'Reasoning effort' });
      await user.clear(effort);
      await user.type(effort, 'high');
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() =>
        expect(onSave).toHaveBeenCalledWith(
          expect.objectContaining({
            model: settings.model,
            reasoningEffort: 'high',
          }),
        ),
      );
    },
  );

  it('uses discovered model defaults and supported efforts while preserving an unlisted configured model', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn<(input: SavePanelSettingsInput) => Promise<void>>(async () => undefined);
    const onLoad = async () => ({
      ...loaded,
      models: [...loaded.models, ...loaded.models],
    });
    render(
      <SettingsView
        settings={settings}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    const model = await screen.findByRole('combobox', { name: 'Model' });
    await user.click(model);
    expect(screen.getAllByRole('option', { name: 'discovered-model' })).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'Custom model' })).toHaveValue(settings.model);
    await user.click(screen.getByRole('option', { name: 'discovered-model' }));
    const effort = screen.getByRole('combobox', { name: 'Reasoning effort' });
    expect(effort).toHaveAttribute('data-value', 'deep');
    await user.click(effort);
    expect(screen.queryByRole('option', { name: 'ultra' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'discovered-model',
          reasoningEffort: 'deep',
        }),
      ),
    );
  });

  it('keeps hidden models out of suggestions and uses metadata for an explicit selection', async () => {
    const user = userEvent.setup();
    const hidden = {
      ...loaded.models[0],
      id: 'hidden-model',
      hidden: true,
    };
    render(
      <SettingsView
        settings={settings}
        t={t}
        onLoad={async () => ({ ...loaded, models: [...loaded.models, hidden] })}
        onSave={async () => undefined}
        onSyncToken={syncToken}
      />,
    );
    await screen.findByDisplayValue('manual-secret');
    await user.click(screen.getByRole('combobox', { name: 'Model' }));
    expect(screen.queryByRole('option', { name: hidden.id })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    const model = screen.getByRole('textbox', { name: 'Custom model' });
    await user.clear(model);
    await user.type(model, hidden.id);
    expect(screen.getByRole('combobox', { name: 'Reasoning effort' })).toHaveAttribute(
      'data-value',
      'deep',
    );
  });

  it('saves the Sandbox source and custom path without submitting the manual token', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn<(input: SavePanelSettingsInput) => Promise<void>>(async () => undefined);
    render(
      <SettingsView
        settings={settings}
        t={t}
        onLoad={async () => loaded}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    await screen.findByDisplayValue('manual-secret');
    await user.click(screen.getByRole('radio', { name: 'Sync from Sandbox' }));
    const path = screen.getByLabelText('Sandbox authentication file');
    expect(path).toHaveValue('/fixture/auth.json');
    await user.clear(path);
    await user.type(path, '/private/auth custom.json');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      credentialSource: 'sandbox',
      authPath: '/private/auth custom.json',
    });
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty('accessToken');
  });

  it('defers automatic sync until use and supports manual sync and retry without saving', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => undefined);
    const onSyncToken = vi
      .fn<SettingsViewProps['onSyncToken']>(syncToken)
      .mockResolvedValueOnce('failed');
    render(
      <SettingsView
        settings={settings}
        t={t}
        onLoad={async () => loaded}
        onSave={onSave}
        onSyncToken={onSyncToken}
      />,
    );
    await screen.findByDisplayValue('manual-secret');
    await user.click(screen.getByRole('radio', { name: 'Sync from Sandbox' }));
    expect(onSyncToken).not.toHaveBeenCalled();
    expect(screen.queryByText(/Token sync failed/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sync Token' }));
    expect(await screen.findByText(/Token sync failed/)).toBeVisible();
    expect(onSyncToken).toHaveBeenCalledWith({
      authPath: '/fixture/auth.json',
    });
    const path = screen.getByLabelText('Sandbox authentication file');
    await user.clear(path);
    await user.type(path, '/new/auth.json');
    await user.click(screen.getByRole('button', { name: 'Sync Token' }));
    expect(await screen.findByText('Token synced')).toBeVisible();
    expect(onSyncToken).toHaveBeenLastCalledWith({
      authPath: '/new/auth.json',
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows a newer request-time failure after a successful manual sync of saved settings', async () => {
    const user = userEvent.setup();
    const onLoad = async () => loaded;
    const saved = {
      ...settings,
      credentialSource: 'sandbox' as const,
      credentialSyncStatus: 'synced' as const,
    };
    const props = {
      t,
      onLoad,
      onSave: async () => undefined,
      onSyncToken: syncToken,
    };
    const { rerender } = render(<SettingsView {...props} settings={saved} />);
    await user.click(screen.getByRole('button', { name: 'Sync Token' }));
    expect(await screen.findByText('Token synced')).toBeVisible();
    rerender(<SettingsView {...props} settings={{ ...saved, credentialSyncStatus: 'failed' }} />);
    expect(screen.getByText(/Token sync failed/)).toBeVisible();
  });

  it('does not overwrite a user-typed secret when initial onLoad resolves late', async () => {
    const user = userEvent.setup();
    let resolveLoad!: (value: typeof loaded) => void;
    const onLoad = vi.fn(
      () =>
        new Promise<typeof loaded>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    render(
      <SettingsView
        settings={settings}
        t={t}
        onLoad={onLoad}
        onSave={async () => undefined}
        onSyncToken={syncToken}
      />,
    );
    const tokenInput = screen.getByLabelText(/Access Token/);
    await user.type(tokenInput, 'typed-before-load');
    resolveLoad(loaded);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Model' })).toBeVisible());
    expect(tokenInput).toHaveValue('typed-before-load');
  });

  it('reports settings saved even when the post-save model reload fails', async () => {
    const user = userEvent.setup();
    const onLoad = vi
      .fn<SettingsViewProps['onLoad']>()
      .mockResolvedValueOnce(loaded)
      .mockRejectedValueOnce(new Error('catalog unavailable'));
    const onSave = vi.fn(async () => undefined);
    render(
      <SettingsView
        settings={settings}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    await screen.findByDisplayValue('manual-secret');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    expect(await screen.findByText('Settings saved')).toBeVisible();
    expect(screen.getByText(/Model discovery failed/)).toBeVisible();
    expect(screen.queryByText(/Could not save settings/)).not.toBeInTheDocument();
  });

  it('validates fields on the inactive tab and switches to it instead of submitting invalid data', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => undefined);
    render(
      <SettingsView
        settings={{ ...settings, model: '' }}
        t={t}
        onLoad={async () => ({ ...loaded, models: [] })}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    await screen.findByDisplayValue('manual-secret');
    await user.click(screen.getByRole('tab', { name: 'Sandbox' }));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/Could not save settings/)).toBeVisible();
  });

  it('hides Sandbox sync controls and shows API Key for manual-only providers', async () => {
    const user = userEvent.setup();
    const providers = [
      {
        id: 'codex',
        name: 'Codex',
        supportsSandboxSync: true,
        credentialKind: 'access_token' as const,
        defaults: {
          model: 'codex-default',
          reasoningEffort: 'medium',
          authPath: '~/.codex/auth.json',
        },
      },
      {
        id: 'gemini',
        name: 'Gemini',
        supportsSandboxSync: false,
        credentialKind: 'api_key' as const,
        defaults: {
          model: 'gemini-3.5-flash',
          reasoningEffort: 'medium',
          authPath: '',
        },
      },
    ];
    const onLoad = vi.fn(async (targetProviderId?: string) =>
      targetProviderId === 'gemini'
        ? {
            ...loaded,
            providerId: 'gemini',
            providers,
            credentialSource: 'manual' as const,
            authPath: '',
            hasAccessToken: false,
            accessToken: '',
            models: [],
            modelDiscoveryFailed: true,
          }
        : {
            ...loaded,
            providerId: 'codex',
            providers,
            credentialSource: 'sandbox' as const,
            hasAccessToken: true,
          },
    );
    const onSave = vi.fn<(input: SavePanelSettingsInput) => Promise<void>>(async () => undefined);

    render(
      <SettingsView
        settings={{
          ...settings,
          providerId: 'codex',
          credentialSource: 'sandbox',
          providers,
        }}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );

    expect(screen.getByRole('radio', { name: 'Sync from Sandbox' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Sync Token' })).toBeVisible();

    await user.click(screen.getByRole('combobox', { name: 'Model provider' }));
    await user.click(screen.getByRole('option', { name: 'Gemini' }));

    expect(screen.queryByRole('radio', { name: 'Sync from Sandbox' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync Token' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Sandbox authentication file')).not.toBeInTheDocument();
    const apiKeyInput = screen.getByLabelText(/API Key/);
    expect(apiKeyInput).toHaveValue('');
    expect(screen.getByText(/automatic import is not supported/i)).toBeVisible();
    await waitFor(() => expect(onLoad).toHaveBeenCalledWith('gemini'));
    expect(screen.queryByText(/Model discovery failed/)).not.toBeInTheDocument();

    await user.type(apiKeyInput, 'test-gemini-api-key');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      providerId: 'gemini',
      model: 'gemini-3.5-flash',
      credentialSource: 'manual',
      authPath: '',
      accessToken: 'test-gemini-api-key',
    });
  });

  it('clears and reloads credentials when another window switches provider, and never submits unedited secrets', async () => {
    const user = userEvent.setup();
    const providers = [
      {
        id: 'codex',
        name: 'Codex',
        supportsSandboxSync: true,
        credentialKind: 'access_token' as const,
        defaults: {
          model: 'codex-default',
          reasoningEffort: 'medium',
          authPath: '~/.codex/auth.json',
        },
      },
      {
        id: 'gemini',
        name: 'Gemini',
        supportsSandboxSync: false,
        credentialKind: 'api_key' as const,
        defaults: {
          model: 'gemini-3.5-flash',
          reasoningEffort: 'medium',
          authPath: '',
        },
      },
    ];
    const onLoad = vi.fn(async (targetProviderId?: string) =>
      targetProviderId === 'gemini'
        ? {
            ...loaded,
            providerId: 'gemini',
            providers,
            model: 'gemini-3.5-flash',
            credentialSource: 'manual' as const,
            authPath: '',
            hasAccessToken: false,
            accessToken: '',
            models: [],
          }
        : {
            ...loaded,
            providerId: 'codex',
            providers,
            model: 'codex-default',
            credentialSource: 'manual' as const,
            hasAccessToken: true,
            accessToken: 'codex-secret-token',
          },
    );
    const onSave = vi.fn<(input: SavePanelSettingsInput) => Promise<void>>(async () => undefined);

    const { rerender } = render(
      <SettingsView
        settings={{
          ...settings,
          providerId: 'codex',
          model: 'codex-default',
          providers,
        }}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );

    await screen.findByDisplayValue('codex-secret-token');

    // Window B switches active provider to Gemini and triggers a snapshot refresh in Window A.
    rerender(
      <SettingsView
        settings={{
          ...settings,
          providerId: 'gemini',
          model: 'gemini-3.5-flash',
          hasAccessToken: false,
          providers,
        }}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );

    await waitFor(() => expect(onLoad).toHaveBeenCalledWith('gemini'));
    expect(screen.getByLabelText(/API Key/)).toHaveValue('');

    // User in Window A changes only the language and clicks Save — must NOT send codex-secret-token!
    await user.click(screen.getByRole('combobox', { name: 'Language' }));
    await user.click(screen.getByRole('option', { name: '日本語' }));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      providerId: 'gemini',
      language: 'ja',
    });
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty('accessToken');
  });

  it('renders plain-text Endpoint and masked API Key inputs for endpoint-mode providers without a Base URL input', async () => {
    const user = userEvent.setup();
    const providers = [
      {
        id: 'codex',
        name: 'Codex',
        supportsSandboxSync: true,
        credentialKind: 'access_token' as const,
        modelInputKind: 'select' as const,
        defaults: {
          model: 'codex-default',
          reasoningEffort: 'medium',
          authPath: '~/.codex/auth.json',
        },
      },
      {
        id: 'ark',
        name: 'Volcengine Ark',
        supportsSandboxSync: false,
        credentialKind: 'api_key' as const,
        modelInputKind: 'endpoint' as const,
        defaults: {
          model: '',
          reasoningEffort: 'medium',
          authPath: '',
        },
      },
    ];
    let savedArkKey = '';
    const onLoad = vi.fn(async (targetProviderId?: string) =>
      targetProviderId === 'ark'
        ? {
            ...loaded,
            providerId: 'ark',
            providers,
            model: savedArkKey ? 'ep-20260512195705-abcde' : '',
            credentialSource: 'manual' as const,
            authPath: '',
            hasAccessToken: savedArkKey.length > 0,
            accessToken: savedArkKey,
            models: [
              {
                id: 'doubao-seed-2-0-pro-260215',
                name: 'Doubao Seed 2.0 Pro',
                defaultReasoningEffort: 'medium',
                reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
                contextWindow: 256_000,
              },
              {
                id: 'glm-5-4-261123',
                name: 'GLM 5.4',
                defaultReasoningEffort: 'max',
                reasoningEfforts: ['low', 'high', 'max'],
                contextWindow: 256_000,
              },
            ],
          }
        : { ...loaded, providers },
    );
    const onSave = vi.fn<(input: SavePanelSettingsInput) => Promise<void>>(async (input) => {
      if (input.accessToken) savedArkKey = input.accessToken;
    });

    const { rerender } = render(
      <SettingsView
        settings={{ ...settings, providerId: 'codex', providers }}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );

    await user.click(screen.getByRole('combobox', { name: 'Model provider' }));
    await user.click(screen.getByRole('option', { name: 'Volcengine Ark' }));
    await waitFor(() => expect(onLoad).toHaveBeenCalledWith('ark'));

    const apiKeyInput = screen.getByLabelText(/API Key/) as HTMLInputElement;
    expect(apiKeyInput.type).toBe('password');

    const endpointInput = screen.getByLabelText(/Endpoint \/ Model ID/) as HTMLInputElement;
    expect(endpointInput.type).toBe('text');
    expect(endpointInput).toHaveValue('');
    expect(endpointInput.getAttribute('list')).toBe('provider-model-suggestions');
    expect(screen.queryByLabelText(/Base URL/i)).not.toBeInTheDocument();
    const effortSelect = screen.getByRole('combobox', { name: 'Reasoning effort' });
    expect(effortSelect).toBeInTheDocument();
    await user.click(effortSelect);
    expect(screen.getByRole('option', { name: 'max' })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: 'max' }));

    await user.type(apiKeyInput, 'ark-test-api-key');
    await user.type(endpointInput, 'ep-20260512195705-abcde');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    // Simulate the live snapshot broadcast updating settings.providerId to the newly saved provider.
    rerender(
      <SettingsView
        settings={{
          ...settings,
          providerId: 'ark',
          model: 'ep-20260512195705-abcde',
          reasoningEffort: 'max',
          hasAccessToken: true,
          providers,
        }}
        t={t}
        onLoad={onLoad}
        onSave={onSave}
        onSyncToken={syncToken}
      />,
    );
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      providerId: 'ark',
      model: 'ep-20260512195705-abcde',
      reasoningEffort: 'max',
      credentialSource: 'manual',
      authPath: '',
      accessToken: 'ark-test-api-key',
    });
    // API key stays masked in the password input instead of being cleared to empty.
    expect(apiKeyInput.type).toBe('password');
    expect(apiKeyInput).toHaveValue('ark-test-api-key');
  });
});
