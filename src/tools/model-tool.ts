export interface ModelToolDefinition {
  readonly type: 'function';
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly strict: true;
}

export type ModelToolChoice = 'auto' | { readonly type: 'function'; readonly name: string };

export type JsonSchemaProperty = Readonly<Record<string, unknown>>;

export function strictObjectSchema(properties: Readonly<Record<string, JsonSchemaProperty>>) {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  } as const;
}

export { qualifiedToolName, toolNameParts } from '../shared/tool-name';

/** Creates the strict flat object contract required by model-facing tools. */
export function strictFunctionTool(
  name: string,
  description: string,
  properties: Readonly<Record<string, JsonSchemaProperty>>,
): ModelToolDefinition {
  return {
    type: 'function',
    name,
    description,
    parameters: strictObjectSchema(properties),
    strict: true,
  };
}
