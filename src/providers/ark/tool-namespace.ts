import type {
  ResponseCreateParamsStreaming,
  ResponseOutputItem,
  Tool,
} from 'openai/resources/responses/responses';
import { qualifiedToolName, toolNameParts } from '../../shared/tool-name';

export interface ArkToolIdentity {
  readonly name: string;
  readonly namespace?: string | undefined;
}

const VALID_ARK_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

function identityKey(name: string, namespace?: string): string {
  return namespace ? `${namespace}\0${name}` : name;
}

function sanitizeWireName(raw: string): string {
  let sanitized = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  if (!/^[A-Za-z_]/.test(sanitized)) sanitized = `_${sanitized}`;
  return sanitized.slice(0, 64);
}

/**
 * Reversibly maps namespaced Agent tool identities onto flat Ark function tool names
 * (`^[A-Za-z_][A-Za-z0-9_-]{0,63}$`), avoiding OpenAI-specific `type: "namespace"` blocks.
 */
export class ArkToolCodec {
  private readonly keyToWire = new Map<string, string>();
  private readonly wireToIdentity = new Map<string, ArkToolIdentity>();
  private readonly qualifiedToWire = new Map<string, string>();
  private readonly plainNameToWire = new Map<string, string>();

  register(name: string, namespace?: string): string {
    const key = identityKey(name, namespace);
    const existing = this.keyToWire.get(key);
    if (existing !== undefined) return existing;

    const raw = namespace ? `${namespace}__${name}` : name;
    const base = VALID_ARK_TOOL_NAME.test(raw) ? raw : sanitizeWireName(raw);
    let wireName = base;
    let suffix = 2;
    while (this.wireToIdentity.has(wireName)) {
      const tag = `_${suffix++}`;
      wireName = `${base.slice(0, 64 - tag.length)}${tag}`;
    }

    const identity: ArkToolIdentity = namespace ? { name, namespace } : { name };
    this.keyToWire.set(key, wireName);
    this.wireToIdentity.set(wireName, identity);
    this.qualifiedToWire.set(qualifiedToolName(name, namespace), wireName);
    if (!namespace && !this.plainNameToWire.has(name)) {
      this.plainNameToWire.set(name, wireName);
    }
    return wireName;
  }

  encode(name: string, namespace?: string): string {
    const existing = this.keyToWire.get(identityKey(name, namespace));
    if (existing !== undefined) return existing;
    const raw = namespace ? `${namespace}__${name}` : name;
    return VALID_ARK_TOOL_NAME.test(raw) ? raw : sanitizeWireName(raw);
  }

  decode(wireName: string): ArkToolIdentity {
    return this.wireToIdentity.get(wireName) ?? toolNameParts(wireName);
  }

  resolveToolChoiceName(choice: string): string {
    if (this.wireToIdentity.has(choice)) return choice;
    const byQualified = this.qualifiedToWire.get(choice);
    if (byQualified !== undefined) return byQualified;
    const byPlain = this.plainNameToWire.get(choice);
    if (byPlain !== undefined) return byPlain;
    const parts = toolNameParts(choice);
    return this.encode(parts.name, parts.namespace);
  }
}

function sanitizeFunctionTool(
  tool: Record<string, unknown>,
  wireName: string,
  namespaceDescription?: string,
): Tool {
  const rest: Record<string, unknown> = { ...tool };
  delete rest.defer_loading;
  delete rest.allowed_callers;
  delete rest.output_schema;
  const memberDescription = typeof rest.description === 'string' ? rest.description.trim() : '';
  const prefix = namespaceDescription?.trim();
  const description =
    prefix && memberDescription
      ? `${prefix}: ${memberDescription}`
      : memberDescription || prefix || undefined;
  return {
    ...rest,
    type: 'function',
    name: wireName,
    ...(description !== undefined ? { description } : {}),
  } as Tool;
}

/**
 * Rewrites a Responses API payload for Ark:
 * - Flattens OpenAI `type: "namespace"` tool groups into standard `type: "function"` tools.
 * - Rewrites historical `function_call` names and normalizes empty arguments to `"{}"`.
 * - Drops empty stateless `reasoning` shells that lack encrypted content or summary text.
 * - Resolves forced `tool_choice` function names onto the flattened wire names.
 */
export function encodeArkRequest(body: ResponseCreateParamsStreaming): ArkToolCodec {
  const codec = new ArkToolCodec();

  if (Array.isArray(body.tools)) {
    const flattened: Tool[] = [];
    for (const tool of body.tools) {
      if (tool.type === 'namespace') {
        for (const member of tool.tools) {
          if (member.type !== 'function') continue;
          const wireName = codec.register(member.name, tool.name);
          flattened.push(
            sanitizeFunctionTool(
              member as unknown as Record<string, unknown>,
              wireName,
              tool.description,
            ),
          );
        }
        continue;
      }
      if (tool.type === 'function') {
        const wireName = codec.register(tool.name);
        flattened.push(sanitizeFunctionTool(tool as unknown as Record<string, unknown>, wireName));
        continue;
      }
      flattened.push(tool);
    }
    body.tools = flattened;
  }

  if (Array.isArray(body.input)) {
    const normalizedInput = [];
    for (const item of body.input) {
      if (item.type === 'function_call') {
        const record = item as unknown as Record<string, unknown>;
        const namespace = typeof record.namespace === 'string' ? record.namespace : undefined;
        const wireName = codec.encode(item.name, namespace);
        const rawArguments = typeof item.arguments === 'string' ? item.arguments.trim() : '';
        const rest: Record<string, unknown> = { ...record };
        delete rest.namespace;
        normalizedInput.push({
          ...rest,
          name: wireName,
          arguments: rawArguments.length > 0 ? item.arguments : '{}',
        });
        continue;
      }
      if (item.type === 'reasoning') {
        const record = item as unknown as Record<string, unknown>;
        const hasEncrypted =
          typeof record.encrypted_content === 'string' && record.encrypted_content.length > 0;
        const hasSummary = Array.isArray(record.summary) && record.summary.length > 0;
        const hasContent = Array.isArray(record.content) && record.content.length > 0;
        if (!hasEncrypted && !hasSummary && !hasContent) continue;
      }
      normalizedInput.push(item);
    }
    body.input = normalizedInput as NonNullable<ResponseCreateParamsStreaming['input']>;
  }

  if (
    typeof body.tool_choice === 'object' &&
    body.tool_choice !== null &&
    body.tool_choice.type === 'function'
  ) {
    body.tool_choice = {
      ...body.tool_choice,
      name: codec.resolveToolChoiceName(body.tool_choice.name),
    };
  }

  return codec;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strips bulky Ark-specific `url_citation` payload fields (such as scraped multi-KB `summary`
 * excerpts and empty `logo_url` strings) while preserving citation metadata (`title`, `url`,
 * `site_name`, `publish_time`, indices).
 */
export function sanitizeArkAnnotation<T>(annotation: T): T {
  if (!isPlainRecord(annotation) || annotation.type !== 'url_citation') return annotation;
  const hasSummary = 'summary' in annotation;
  const hasEmptyLogo =
    typeof annotation.logo_url === 'string' && annotation.logo_url.trim().length === 0;
  if (!hasSummary && !hasEmptyLogo) return annotation;
  const cleaned: Record<string, unknown> = { ...annotation };
  delete cleaned.summary;
  if (hasEmptyLogo) delete cleaned.logo_url;
  return cleaned as T;
}

/**
 * Decodes Ark wire output items back to canonical Agents SDK structures:
 * - Restores `function_call` `{ name, namespace }`.
 * - Ensures `reasoning` items always carry a `summary` array so `@openai/agents-openai`
 *   never throws if Ark returns reasoning text only in `content` or omits `summary`.
 * - Trims bulky `url_citation.summary` blobs on `message` outputs so session storage and
 *   multi-turn replays stay compact.
 * - Normalizes `web_search_call.action` so `@openai/agents-openai` replay conversion never rejects
 *   malformed or null actions.
 */
export function decodeArkOutputItem(
  item: ResponseOutputItem,
  codec: ArkToolCodec,
): ResponseOutputItem {
  if (item.type === 'function_call') {
    const decoded = codec.decode(item.name);
    const rest: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
    delete rest.namespace;
    return {
      ...rest,
      name: decoded.name,
      ...(decoded.namespace ? { namespace: decoded.namespace } : {}),
    } as ResponseOutputItem;
  }

  if (item.type === 'reasoning') {
    const record = item as unknown as Record<string, unknown>;
    if (!Array.isArray(record.summary)) {
      const content = Array.isArray(record.content) ? record.content : [];
      const fallbackSummary = content.flatMap((part) => {
        if (
          typeof part === 'object' &&
          part !== null &&
          'text' in part &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return [{ type: 'summary_text' as const, text: (part as { text: string }).text }];
        }
        return [];
      });
      return {
        ...item,
        summary: fallbackSummary,
      } as ResponseOutputItem;
    }
  }

  if (item.type === 'message' && Array.isArray(item.content)) {
    let changed = false;
    const sanitizedContent = item.content.map((part) => {
      if (part.type !== 'output_text' || !Array.isArray(part.annotations)) return part;
      let partChanged = false;
      const sanitizedAnnotations = part.annotations.map((annotation) => {
        const cleaned = sanitizeArkAnnotation(annotation);
        if (cleaned !== annotation) partChanged = true;
        return cleaned;
      });
      if (!partChanged) return part;
      changed = true;
      return {
        ...part,
        annotations: sanitizedAnnotations,
      };
    });
    if (changed) {
      return {
        ...item,
        content: sanitizedContent,
      } as ResponseOutputItem;
    }
  }

  if (item.type === 'web_search_call') {
    const record = item as unknown as Record<string, unknown>;
    if (record.action !== undefined) {
      if (isPlainRecord(record.action)) {
        if (typeof record.action.type !== 'string') {
          const rest: Record<string, unknown> = { ...record };
          if (Object.keys(record.action).length > 0) {
            rest.action = { ...record.action, type: 'search' };
          } else {
            delete rest.action;
          }
          return rest as unknown as ResponseOutputItem;
        }
      } else {
        const rest: Record<string, unknown> = { ...record };
        delete rest.action;
        return rest as unknown as ResponseOutputItem;
      }
    }
  }

  return item;
}
