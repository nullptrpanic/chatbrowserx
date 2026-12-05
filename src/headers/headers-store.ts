import { ChromeLocalStorageArea, type StorageAreaPort } from '../persistence/storage-area';
import {
  DEFAULT_REQUEST_HEADERS_STATE,
  RequestHeadersError,
  requestHeadersStateSchema,
  type RequestHeadersState,
} from './header-types';

const REQUEST_HEADERS_STORAGE_KEY = 'headers.profiles.v1';

export interface RequestHeadersStore {
  get(): Promise<RequestHeadersState>;
  save(state: RequestHeadersState): Promise<void>;
}

function cloneDefaultState(): RequestHeadersState {
  return {
    paused: DEFAULT_REQUEST_HEADERS_STATE.paused,
    profiles: DEFAULT_REQUEST_HEADERS_STATE.profiles.map((profile) => ({
      ...profile,
      headers: [...profile.headers],
      filters: [...profile.filters],
    })),
  };
}

export class ChromeRequestHeadersStore implements RequestHeadersStore {
  readonly #storage: StorageAreaPort;

  constructor(storage: StorageAreaPort = new ChromeLocalStorageArea()) {
    this.#storage = storage;
  }

  async get(): Promise<RequestHeadersState> {
    const stored = (await this.#storage.get(REQUEST_HEADERS_STORAGE_KEY))[
      REQUEST_HEADERS_STORAGE_KEY
    ];
    if (stored === undefined) {
      return cloneDefaultState();
    }
    const parsed = requestHeadersStateSchema.safeParse(stored);
    if (!parsed.success) {
      throw new RequestHeadersError('HEADERS_INVALID', 'Stored request header rules are invalid.');
    }
    return parsed.data;
  }

  async save(state: RequestHeadersState): Promise<void> {
    const parsed = requestHeadersStateSchema.safeParse(state);
    if (!parsed.success) {
      throw new RequestHeadersError('HEADERS_INVALID', 'Request header rules are invalid.');
    }
    await this.#storage.set({ [REQUEST_HEADERS_STORAGE_KEY]: parsed.data });
  }
}
