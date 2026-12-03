import type { ReasoningEffort } from '../../shared/reasoning-effort';
import type { ModelStreamEvent } from '../../providers/model-events';

export type ModelMessageContent =
  | { readonly type: 'input_text'; readonly text: string }
  | { readonly type: 'output_text'; readonly text: string }
  | {
      readonly type: 'input_image';
      readonly imageUrl: string;
      readonly detail: 'auto' | 'low' | 'high' | 'original';
    };

export interface ModelMessageItem {
  readonly type: 'message';
  readonly role: 'user' | 'assistant';
  readonly content: readonly ModelMessageContent[];
}

export interface ModelRequest {
  readonly providerId?: string | undefined;
  readonly model: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly systemPrompt: string;
  readonly input: readonly ModelMessageItem[];
}

export interface ModelProviderPort {
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
}
