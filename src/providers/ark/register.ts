import { register } from '../registry';
import { ARK_DEFAULT_REASONING_EFFORT } from './ark-constants';
import { ArkProvider } from './provider';

register({
  id: 'ark',
  name: 'Volcengine Ark',
  supportsSandboxSync: false,
  credentialKind: 'api_key',
  modelInputKind: 'endpoint',
  credentialKey: 'arkApiKey',
  defaults: {
    model: '',
    reasoningEffort: ARK_DEFAULT_REASONING_EFFORT,
    authPath: '',
  },
  create: (host) =>
    new ArkProvider({
      getApiKey: () => host.credentials.getProviderToken('arkApiKey'),
    }),
});
