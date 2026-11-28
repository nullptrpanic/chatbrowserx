import { register } from '../registry';
import { GEMINI_DEFAULT_MODEL, GEMINI_DEFAULT_REASONING_EFFORT } from './gemini-constants';
import { GeminiProvider } from './provider';

register({
  id: 'gemini',
  name: 'Gemini',
  supportsSandboxSync: false,
  credentialKind: 'api_key',
  credentialKey: 'geminiApiKey',
  defaults: {
    model: GEMINI_DEFAULT_MODEL,
    reasoningEffort: GEMINI_DEFAULT_REASONING_EFFORT,
    authPath: '',
  },
  create: (host) =>
    new GeminiProvider({
      getApiKey: () => host.credentials.getProviderToken('geminiApiKey'),
    }),
});
