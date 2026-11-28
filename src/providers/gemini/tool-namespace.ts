import type { SerializedHandoff, SerializedTool } from '@openai/agents-core';

export interface GeminiToolIdentity {
  readonly name: string;
  readonly namespace?: string | undefined;
}

const VALID_GEMINI_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

function identityKey(name: string, namespace?: string): string {
  return namespace ? `${namespace}\0${name}` : name;
}

function sanitizeWireName(raw: string): string {
  let sanitized = raw.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (!/^[A-Za-z_]/.test(sanitized)) sanitized = `_${sanitized}`;
  return sanitized.slice(0, 64);
}

/** Maps Agent tool identities (`namespace` + `name`) reversibly to Gemini function names. */
export class GeminiToolCodec {
  private readonly keyToWire = new Map<string, string>();
  private readonly wireToIdentity = new Map<string, GeminiToolIdentity>();
  private readonly qualifiedToWire = new Map<string, string>();
  private readonly plainNameToWire = new Map<string, string>();

  constructor(tools: readonly SerializedTool[] = [], handoffs: readonly SerializedHandoff[] = []) {
    for (const tool of tools) {
      if (tool.type !== 'function') continue;
      this.register(tool.name, tool.namespace);
    }
    for (const handoff of handoffs) {
      this.register(handoff.toolName, undefined);
    }
  }

  private register(name: string, namespace?: string): string {
    const key = identityKey(name, namespace);
    const existing = this.keyToWire.get(key);
    if (existing !== undefined) return existing;

    const qualified = namespace ? `${namespace}.${name}` : name;
    const base = VALID_GEMINI_TOOL_NAME.test(qualified) ? qualified : sanitizeWireName(qualified);
    let wireName = base;
    let suffix = 2;
    while (this.wireToIdentity.has(wireName)) {
      const tag = `_${suffix++}`;
      wireName = `${base.slice(0, 64 - tag.length)}${tag}`;
    }

    const identity: GeminiToolIdentity = namespace ? { name, namespace } : { name };
    this.keyToWire.set(key, wireName);
    this.wireToIdentity.set(wireName, identity);
    this.qualifiedToWire.set(qualified, wireName);
    if (!namespace && !this.plainNameToWire.has(name)) {
      this.plainNameToWire.set(name, wireName);
    }
    return wireName;
  }

  encode(name: string, namespace?: string): string {
    const existing = this.keyToWire.get(identityKey(name, namespace));
    if (existing !== undefined) return existing;
    const qualified = namespace ? `${namespace}.${name}` : name;
    return VALID_GEMINI_TOOL_NAME.test(qualified) ? qualified : sanitizeWireName(qualified);
  }

  decode(wireName: string): GeminiToolIdentity {
    const exact = this.wireToIdentity.get(wireName);
    if (exact !== undefined) return exact;
    const dot = wireName.indexOf('.');
    if (dot > 0 && dot < wireName.length - 1) {
      return {
        namespace: wireName.slice(0, dot),
        name: wireName.slice(dot + 1),
      };
    }
    return { name: wireName };
  }

  resolveToolChoiceName(choice: string): string | undefined {
    if (this.wireToIdentity.has(choice)) return choice;
    const byQualified = this.qualifiedToWire.get(choice);
    if (byQualified !== undefined) return byQualified;
    return this.plainNameToWire.get(choice);
  }
}
