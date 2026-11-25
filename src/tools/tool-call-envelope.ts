const MAX_TOOL_CALL_ID_CHARACTERS = 256;
const MAX_TOOL_ARGUMENTS_JSON_CHARACTERS = 32 * 1_024;

export class ToolCallValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolCallValidationError";
  }
}

export interface ModelToolCallSource {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

/** Parses the common bounded envelope before tool-specific schema validation. */
export function parseToolCallArguments(input: ModelToolCallSource): unknown {
  try {
    if (
      input.callId.trim().length === 0 ||
      input.callId.length > MAX_TOOL_CALL_ID_CHARACTERS ||
      input.argumentsJson.length > MAX_TOOL_ARGUMENTS_JSON_CHARACTERS
    ) {
      throw new ToolCallValidationError("Tool call envelope is invalid.");
    }
    return JSON.parse(input.argumentsJson) as unknown;
  } catch (error) {
    if (error instanceof ToolCallValidationError) throw error;
    throw new ToolCallValidationError("Tool call envelope is invalid.");
  }
}
