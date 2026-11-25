import type {
  LiveAcceptanceCheck,
  LiveAcceptanceResult,
  LiveRunInput,
  LiveScenario,
} from "./live-types";
import { readTraversalSegments } from "./live-scroll-metrics";
import {
  BROWSER_PUBLIC_TOOLS,
  browserHistoryCall,
} from "../../src/tools/browser/public-contract";

const browserPublicNames = new Map<string, string>(
  BROWSER_PUBLIC_TOOLS.flatMap(({ definition, internalNames }) =>
    [...internalNames].map((name) => [name, definition.name] as const),
  ),
);

function toolEvidenceNames(name: string, argumentsJson: string) {
  const browser = browserHistoryCall({ name, argumentsJson });
  const grouped = browserPublicNames.get(browser.name);
  const names = new Set([name, browser.name]);
  if (grouped) names.add(grouped);
  if (/^(history|sandbox|task|attachment)[._]/u.test(name)) {
    names.add(name.replace(".", "_"));
    names.add(name.replace("_", "."));
  }
  return { browser, names };
}

const SECRET_KEY =
  /authorization|cookie|password|secret|access[\s_-]?token|api[\s_-]?key/i;
const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const TRUNCATION_KEY = "__truncated__";

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        SECRET_KEY.test(key) ? "[REDACTED]" : redactValue(child),
      ]),
    );
  }
  return typeof value === "string"
    ? value.replace(BEARER_TOKEN, "Bearer [REDACTED]")
    : value;
}

function readArguments(
  value: string,
): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : null;
  } catch {
    return null;
  }
}

function readOutput(value: string): Readonly<Record<string, unknown>> | null {
  return readArguments(value);
}

function structuralElements(
  value: Readonly<Record<string, unknown>> | null,
): readonly Readonly<Record<string, unknown>>[] {
  const data = value?.data;
  if (typeof data !== "object" || data === null || Array.isArray(data))
    return [];
  const elements = (data as Readonly<Record<string, unknown>>).elements;
  if (!Array.isArray(elements)) return [];
  return elements.flatMap((candidate) =>
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate)
      ? [candidate as Readonly<Record<string, unknown>>]
      : [],
  );
}

function postActionVerificationElements(
  value: Readonly<Record<string, unknown>> | null,
): readonly Readonly<Record<string, unknown>>[] {
  const data = value?.data;
  if (typeof data !== "object" || data === null || Array.isArray(data))
    return [];
  const dataRecord = data as Readonly<Record<string, unknown>>;
  const verification = dataRecord.pageVerification ?? dataRecord.verification;
  if (
    typeof verification !== "object" ||
    verification === null ||
    Array.isArray(verification)
  ) {
    return [];
  }
  const record = verification as Readonly<Record<string, unknown>>;
  if (Array.isArray(record.elements)) {
    return record.elements.flatMap((candidate) =>
      typeof candidate === "object" &&
      candidate !== null &&
      !Array.isArray(candidate)
        ? [candidate as Readonly<Record<string, unknown>>]
        : [],
    );
  }
  if (!Array.isArray(record.upsert)) return [];
  return record.upsert.flatMap((candidate) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    )
      return [];
    const element = (candidate as Readonly<Record<string, unknown>>).e;
    return typeof element === "object" &&
      element !== null &&
      !Array.isArray(element)
      ? [element as Readonly<Record<string, unknown>>]
      : [];
  });
}

function observedElements(
  value: Readonly<Record<string, unknown>> | null,
): readonly Readonly<Record<string, unknown>>[] {
  return [
    ...structuralElements(value),
    ...postActionVerificationElements(value),
  ];
}

function isSubmitLikeElement(
  element: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (
    element === undefined ||
    element.r !== "button" ||
    typeof element.n !== "string"
  ) {
    return false;
  }
  return /(?:^|\s)(?:send|submit|save|create|publish|post|confirm)(?:\s|$)|发送|提交|保存|创建|发布|确认/iu.test(
    element.n,
  );
}

function hasAccessibleName(
  element: Readonly<Record<string, unknown>> | undefined,
  expected: string,
): boolean {
  return (
    element?.r === "button" &&
    typeof element.n === "string" &&
    element.n.trim().toLocaleLowerCase() === expected.trim().toLocaleLowerCase()
  );
}

function containsStructuralReadback(
  elements: readonly Readonly<Record<string, unknown>>[],
  value: string,
): boolean {
  return elements.some(
    (element) =>
      element.r !== "textbox" &&
      element.r !== "searchbox" &&
      typeof element.n === "string" &&
      element.n.includes(value),
  );
}

function check(
  name: string,
  passed: boolean,
  detail: string,
): LiveAcceptanceCheck {
  return { name, passed, detail };
}

function exactFinalInventory(
  text: string,
  requirement: LiveScenario["finalJsonItems"],
): boolean {
  if (requirement === undefined) return true;
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)];
  if (blocks.length > 1) return false;
  const result = readOutput(blocks[0]?.[1] ?? text.trim());
  const items = result?.[requirement.key];
  return (
    Array.isArray(items) &&
    items.length === requirement.equals.length &&
    new Set(items).size === items.length &&
    items.every(
      (item) => typeof item === "string" && requirement.equals.includes(item),
    )
  );
}

function normalizeQuote(text: string): string {
  return text
    .replace(/^(?:[ \t]*>[ \t]*)+/gmu, "")
    .replace(/\*\*/gu, "")
    .replace(/\s+/gu, "");
}

function markdownCells(line: string): readonly string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const withoutEdges = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = withoutEdges.split("|").map((cell) => cell.trim());
  return cells.length >= 2 && cells.every((cell) => cell.length > 0)
    ? cells
    : null;
}

function markdownTableMetrics(text: string): {
  readonly rowCount: number;
  readonly distinctLabels: number;
} {
  const lines = text.split(/\r?\n/);
  let best = { rowCount: 0, distinctLabels: 0 };
  for (
    let separatorIndex = 1;
    separatorIndex < lines.length;
    separatorIndex += 1
  ) {
    const header = markdownCells(lines[separatorIndex - 1] ?? "");
    const separator = markdownCells(lines[separatorIndex] ?? "");
    if (
      header === null ||
      separator === null ||
      header.length !== separator.length ||
      !separator.every((cell) => /^:?-{3,}:?$/.test(cell))
    ) {
      continue;
    }
    const labels = new Set<string>();
    let rowCount = 0;
    for (
      let rowIndex = separatorIndex + 1;
      rowIndex < lines.length;
      rowIndex += 1
    ) {
      const row = markdownCells(lines[rowIndex] ?? "");
      if (row === null || row.length !== header.length) break;
      rowCount += 1;
      labels.add(row[0] ?? "");
    }
    if (
      Math.min(rowCount, labels.size) >
        Math.min(best.rowCount, best.distinctLabels) ||
      (labels.size === best.distinctLabels && rowCount > best.rowCount)
    ) {
      best = { rowCount, distinctLabels: labels.size };
    }
  }
  return best;
}

function boundedString(
  value: string,
  maxCharacters: number,
): string | undefined {
  if (maxCharacters < 2) return undefined;
  if (JSON.stringify(value).length <= maxCharacters) return value;
  const suffix = "…";
  if (JSON.stringify(suffix).length > maxCharacters) return "";
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      JSON.stringify(`${value.slice(0, middle)}${suffix}`).length <=
      maxCharacters
    )
      low = middle;
    else high = middle - 1;
  }
  return `${value.slice(0, low)}${suffix}`;
}

function boundedJsonValue(
  value: unknown,
  maxCharacters: number,
): unknown | undefined {
  const serialized = JSON.stringify(value);
  if (serialized !== undefined && serialized.length <= maxCharacters)
    return value;
  if (typeof value === "string") return boundedString(value, maxCharacters);
  if (value === null || typeof value !== "object")
    return maxCharacters >= 1 ? 0 : undefined;

  const marker = { [TRUNCATION_KEY]: true };
  if (Array.isArray(value)) {
    if (JSON.stringify([marker]).length > maxCharacters) return undefined;
    let compact: unknown[] = [marker];
    for (const child of value) {
      const available = Math.max(
        0,
        maxCharacters - JSON.stringify(compact).length - 1,
      );
      const bounded = boundedJsonValue(child, available);
      if (bounded === undefined) break;
      const candidate = [...compact.slice(0, -1), bounded, marker];
      if (JSON.stringify(candidate).length > maxCharacters) break;
      compact = candidate;
    }
    return compact;
  }

  if (JSON.stringify(marker).length > maxCharacters) return undefined;
  let compact: Record<string, unknown> = { ...marker };
  for (const [key, child] of Object.entries(value)) {
    if (key === TRUNCATION_KEY) continue;
    const keyCost = JSON.stringify(key).length + 2;
    const available = Math.max(
      0,
      maxCharacters - JSON.stringify(compact).length - keyCost,
    );
    const bounded = boundedJsonValue(child, available);
    if (bounded === undefined) continue;
    const candidate = { ...compact, [key]: bounded };
    if (JSON.stringify(candidate).length > maxCharacters) continue;
    compact = candidate;
  }
  return compact;
}

function boundedJson(value: unknown, maxCharacters: number): string {
  const serialized = JSON.stringify(value);
  if (serialized.length <= maxCharacters) return serialized;
  const bounded = boundedJsonValue(value, maxCharacters);
  const result = bounded === undefined ? "" : JSON.stringify(bounded);
  if (result.length > 0 && result.length <= maxCharacters) return result;
  if (maxCharacters >= 4) return "null";
  return maxCharacters >= 1 ? "0" : "";
}

function containsExcludedFinalText(
  normalizedText: string,
  exclusion: string,
): boolean {
  const normalizedExclusion = exclusion.toLocaleLowerCase();
  if (!/^[a-z0-9_]+$/i.test(normalizedExclusion)) {
    return normalizedText.includes(normalizedExclusion);
  }
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])${normalizedExclusion}(?![\\p{L}\\p{N}_])`,
    "u",
  );
  return pattern.test(normalizedText);
}

/** Redacts credential-shaped fields and keeps persisted live-run evidence strictly bounded. */
export function sanitizeToolPayload(
  value: string,
  maxCharacters: number,
): string {
  if (!Number.isInteger(maxCharacters) || maxCharacters <= 0) return "";
  try {
    return boundedJson(redactValue(JSON.parse(value)), maxCharacters);
  } catch {
    return value
      .replace(BEARER_TOKEN, "Bearer [REDACTED]")
      .slice(0, maxCharacters);
  }
}

/** Evaluates one live run without consulting mutable page state or provider payloads. */
export function evaluateLiveRun(
  scenario: LiveScenario,
  input: LiveRunInput,
): LiveAcceptanceResult {
  const parsedCalls = input.toolResults.map((result) => {
    const { browser, names } = toolEvidenceNames(
      result.toolName,
      result.argumentsJson,
    );
    return {
      names,
      result: { ...result, toolName: browser.name },
      arguments_: readArguments(browser.argumentsJson),
      output: readOutput(result.output),
    };
  });
  const countTool = (name: string) =>
    parsedCalls.filter(({ names }) => names.has(name)).length;
  const missingTools = scenario.requiredTools.filter(
    (name) => countTool(name) === 0,
  );
  const usedForbiddenTools = scenario.forbiddenTools.filter(
    (name) => countTool(name) > 0,
  );
  const screenshotCalls = parsedCalls.filter(
    ({ result, arguments_ }) =>
      result.toolName === "browser_inspect" &&
      arguments_?.mode === "screenshot",
  );
  const submittedTypes = parsedCalls.filter(
    ({ result, arguments_ }) =>
      result.toolName === "browser_type" && arguments_?.submit === true,
  );
  const typedTexts = parsedCalls.flatMap(({ result, arguments_ }) =>
    result.toolName === "browser_type" && typeof arguments_?.text === "string"
      ? [arguments_.text]
      : [],
  );
  const missingTypedText = (scenario.requiredTypedTextIncludes ?? []).filter(
    (value) => !typedTexts.some((text) => text.includes(value)),
  );
  const allowedKeypresses = new Set(
    (scenario.allowedKeypresses ?? []).map((keys) => keys.trim().toUpperCase()),
  );
  const disallowedKeypresses =
    scenario.allowedKeypresses === undefined
      ? []
      : parsedCalls.filter(
          ({ result, arguments_ }) =>
            result.toolName === "browser_keypress" &&
            (typeof arguments_?.keys !== "string" ||
              !allowedKeypresses.has(arguments_.keys.trim().toUpperCase())),
        );
  const missingToolResultContent = (
    scenario.requiredToolResultIncludes ?? []
  ).filter(
    (value) =>
      !input.toolResults.some((result) => result.output.includes(value)),
  );
  const submittedTypeIndices = parsedCalls.flatMap(
    ({ result, arguments_ }, index) =>
      result.toolName === "browser_type" && arguments_?.submit === true
        ? [index]
        : [],
  );
  const elementsByRef = new Map<string, Readonly<Record<string, unknown>>>();
  const submitClickIndices: number[] = [];
  const clickedElements = new Map<number, Readonly<Record<string, unknown>>>();
  for (const [index, { result, arguments_, output }] of parsedCalls.entries()) {
    if (
      result.toolName === "browser_click" &&
      typeof arguments_?.ref === "string"
    ) {
      const target = elementsByRef.get(arguments_.ref);
      if (target !== undefined) clickedElements.set(index, target);
      if (isSubmitLikeElement(target)) submitClickIndices.push(index);
    }
    for (const element of observedElements(output)) {
      if (typeof element.ref === "string")
        elementsByRef.set(element.ref, element);
    }
  }
  const submissionIndices = [
    ...new Set([...submittedTypeIndices, ...submitClickIndices]),
  ].toSorted((left, right) => left - right);
  const readbackElementsBySubmission = new Map(
    submissionIndices.map((submissionIndex, index) => {
      const nextSubmissionIndex =
        submissionIndices[index + 1] ?? parsedCalls.length;
      return [
        submissionIndex,
        [
          ...postActionVerificationElements(
            parsedCalls[submissionIndex]?.output ?? null,
          ),
          ...parsedCalls
            .slice(submissionIndex + 1, nextSubmissionIndex)
            .flatMap(({ output }) => observedElements(output)),
        ],
      ] as const;
    }),
  );
  const readbackObservedFor = (value: string): boolean => {
    const typedAt = parsedCalls.flatMap(({ result, arguments_ }, index) =>
      result.toolName === "browser_type" &&
      typeof arguments_?.text === "string" &&
      arguments_.text.includes(value)
        ? [index]
        : [],
    );
    const relevantSubmissions =
      typedAt.length === 0
        ? submissionIndices
        : [
            ...new Set(
              typedAt.flatMap((typeIndex) => {
                const submissionIndex = submissionIndices.find(
                  (index) => index >= typeIndex,
                );
                return submissionIndex === undefined ? [] : [submissionIndex];
              }),
            ),
          ];
    return relevantSubmissions.some((submissionIndex) =>
      containsStructuralReadback(
        readbackElementsBySubmission.get(submissionIndex) ?? [],
        value,
      ),
    );
  };
  const lastSubmissionIndex = submissionIndices.at(-1) ?? -1;
  const submittedVerificationElements =
    lastSubmissionIndex < 0
      ? []
      : postActionVerificationElements(
          parsedCalls[lastSubmissionIndex]?.output ?? null,
        );
  const postSubmitElements = [
    ...submittedVerificationElements,
    ...(lastSubmissionIndex < 0
      ? []
      : parsedCalls
          .slice(lastSubmissionIndex + 1)
          .flatMap(({ output }) => observedElements(output))),
  ];
  const requiredReadback = scenario.requiredToolOutputIncludes ?? [];
  const missingToolOutput = requiredReadback.filter(
    (value) => !readbackObservedFor(value),
  );
  const missingMutationReadbacks = (
    scenario.requiredMutationReadbacks ?? []
  ).flatMap((requirement) => {
    const matchingActions = [...clickedElements.entries()].filter(
      ([, element]) => hasAccessibleName(element, requirement.actionName),
    );
    const satisfied = matchingActions.some(([actionIndex]) => {
      const nextSubmissionIndex =
        submitClickIndices.find((index) => index > actionIndex) ??
        parsedCalls.length;
      const elements = [
        ...postActionVerificationElements(
          parsedCalls[actionIndex]?.output ?? null,
        ),
        ...parsedCalls
          .slice(actionIndex + 1, nextSubmissionIndex)
          .flatMap(({ output }) => observedElements(output)),
      ];
      return requirement.includes.every((value) =>
        containsStructuralReadback(elements, value),
      );
    });
    return satisfied ? [] : [requirement.actionName];
  });
  const retainedSubmittedText = requiredReadback.filter((value) =>
    postSubmitElements.some(
      (element) =>
        (element.r === "textbox" || element.r === "searchbox") &&
        typeof element.n === "string" &&
        element.n.includes(value),
    ),
  );
  const submittedStateVerified = submittedTypes.every(({ output }) => {
    const data = output?.data;
    return (
      typeof data === "object" &&
      data !== null &&
      !Array.isArray(data) &&
      (data as Readonly<Record<string, unknown>>).submitted === true &&
      (data as Readonly<Record<string, unknown>>).submissionVerified === true
    );
  });
  const attachmentCount = input.toolResults.reduce(
    (total, result) => total + result.attachmentIds.length,
    0,
  );
  const expectedToolCounts = Object.entries(scenario.expectedToolCounts ?? {});
  const mismatchedToolCounts = expectedToolCounts.filter(
    ([name, expected]) => countTool(name) !== expected,
  );
  const scrollCalls = parsedCalls
    .map((call, index) => ({ ...call, index }))
    .filter(({ result }) => result.toolName === "browser_scroll");
  const maxScrollSegmentsPerCall = scenario.maxScrollSegmentsPerCall;
  const oversizedScrollCalls =
    maxScrollSegmentsPerCall === undefined
      ? []
      : scrollCalls.filter(
          ({ arguments_ }) =>
            typeof arguments_?.maxSegments !== "number" ||
            !Number.isInteger(arguments_.maxSegments) ||
            arguments_.maxSegments < 1 ||
            arguments_.maxSegments > maxScrollSegmentsPerCall,
        );
  const measuredScrollSegments = scrollCalls.map(({ output }) => {
    const data = output?.data;
    return readTraversalSegments(data);
  });
  const traversalSegments = measuredScrollSegments.reduce<number>(
    (total, count) => total + (count ?? 0),
    0,
  );
  const unmeasuredScrollCalls = measuredScrollSegments.filter(
    (count) => count === null,
  ).length;
  const maxTraversalSegments = scenario.maxTraversalSegments;
  const traversalWithinLimit =
    maxTraversalSegments === undefined ||
    (unmeasuredScrollCalls === 0 && traversalSegments <= maxTraversalSegments);
  const activeNamesByScroll = scrollCalls.map(({ index, output }) => ({
    index,
    names: postActionVerificationElements(output).flatMap((element) => {
      const state = element.s;
      return typeof element.n === "string" &&
        Array.isArray(state) &&
        state.some((value) => value === "active")
        ? [element.n]
        : [];
    }),
  }));
  const stopAfterActiveNames =
    scenario.stopScrollingAfterActiveElementNames ?? [];
  const firstActiveBoundary = activeNamesByScroll.find(({ names }) =>
    stopAfterActiveNames.some((name) => names.includes(name)),
  );
  const scrollsAfterActiveBoundary =
    firstActiveBoundary === undefined
      ? []
      : scrollCalls.filter(({ index }) => index > firstActiveBoundary.index);
  const observedStopNames =
    firstActiveBoundary === undefined
      ? []
      : stopAfterActiveNames.filter((name) =>
          firstActiveBoundary.names.includes(name),
        );
  const scrollData = (
    output: Readonly<Record<string, unknown>> | null,
  ): Readonly<Record<string, unknown>> | null => {
    const data = output?.data;
    return typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Readonly<Record<string, unknown>>)
      : null;
  };
  const topBoundaryEvidence = scrollCalls.filter(({ arguments_, output }) => {
    const data = scrollData(output);
    return (
      data?.startedAtTop === true ||
      (typeof arguments_?.deltaY === "number" &&
        arguments_.deltaY < 0 &&
        data?.boundaryVerified === true)
    );
  });
  const bottomBoundaryEvidence = scrollCalls.filter(
    ({ arguments_, output }) => {
      const data = scrollData(output);
      return (
        typeof arguments_?.deltaY === "number" &&
        arguments_.deltaY > 0 &&
        data?.boundaryVerified === true
      );
    },
  );
  const orderedVerticalBoundaryCoverage = topBoundaryEvidence.some((top) =>
    bottomBoundaryEvidence.some((bottom) => top.index <= bottom.index),
  );
  const unverifiedRequiredTools = (scenario.requiredVerifiedTools ?? []).filter(
    (name) => {
      const calls = parsedCalls.filter(({ names }) => names.has(name));
      return (
        calls.length === 0 ||
        calls.some(({ output }) => {
          const data = output?.data;
          return (
            output?.ok !== true ||
            typeof data !== "object" ||
            data === null ||
            Array.isArray(data) ||
            (data as Readonly<Record<string, unknown>>).verified !== true
          );
        })
      );
    },
  );
  const maxAttachmentCount = scenario.maxAttachmentCount ?? 0;
  const expectedQuote =
    scenario.finalQuoteIncludes === undefined
      ? undefined
      : normalizeQuote(scenario.finalQuoteIncludes);
  const normalizeRequiredText = (value: string): string =>
    value.toLocaleLowerCase().replace(/\s+/gu, "");
  const normalizedRequiredFinalText = normalizeRequiredText(input.finalText);
  const missingFinalText = scenario.finalTextIncludes.filter(
    (value) =>
      !normalizedRequiredFinalText.includes(normalizeRequiredText(value)),
  );
  const missingFinalTextAlternatives = (scenario.finalTextIncludesAny ?? [])
    .filter(
      (alternatives) =>
        alternatives.length === 0 ||
        !alternatives.some((value) =>
          normalizedRequiredFinalText.includes(normalizeRequiredText(value)),
        ),
    )
    .map((alternatives) => `[${alternatives.join(" | ")}]`);
  const normalizedFinalText = input.finalText.toLocaleLowerCase();
  const presentExcludedFinalText = (scenario.finalTextExcludes ?? []).filter(
    (value) => containsExcludedFinalText(normalizedFinalText, value),
  );
  const tableMetrics = markdownTableMetrics(input.finalText);
  const minimumTableRows = scenario.minimumMarkdownTableRows;
  const providerTrace = input.providerTrace;
  const providerRequests = providerTrace?.requests ?? [];
  const firstProviderRequest = providerRequests[0];
  const firstProviderInput = firstProviderRequest?.inputItems[0];
  const freshProviderContextPassed =
    scenario.requireFreshProviderContext !== true ||
    (firstProviderRequest !== undefined &&
      firstProviderRequest.activeUserRequestOccurrences === 1 &&
      firstProviderRequest.runtimeSupplementOccurrences === 0 &&
      firstProviderRequest.functionCallCount === 0 &&
      firstProviderRequest.functionOutputCount === 0 &&
      firstProviderRequest.encryptedReasoningInputCount === 0 &&
      firstProviderRequest.inputItems.length === 1 &&
      firstProviderInput?.type === "message" &&
      firstProviderInput.role === "user" &&
      firstProviderInput.matchesActiveUserRequest === true);
  const malformedProviderRequests = providerRequests.filter(
    (request) =>
      !request.bodyValid ||
      !request.extensionOwned ||
      request.store !== false ||
      request.stream !== true ||
      request.parallelToolCalls !== false ||
      !request.includesEncryptedReasoning ||
      (request.activeUserRequestOccurrences !== 1 &&
        !(
          request.activeUserRequestOccurrences === 0 &&
          request.inputItems.some((item) => item.type === "compaction")
        )) ||
      request.orphanFunctionOutputCount !== 0 ||
      request.unpairedFunctionCallCount !== 0 ||
      request.duplicateFunctionCallIds,
  );
  const providerResponseHasCapturedLifecycle = (index: number): boolean => {
    const request = providerRequests[index];
    if (request === undefined) return false;
    return (
      request.response.status === 200 &&
      request.response.completed &&
      !request.response.failed &&
      !request.response.bodyTooLarge &&
      request.response.captureError === null
    );
  };
  const providerResponseHasContinuationProof = (index: number): boolean => {
    const request = providerRequests[index];
    const next = providerRequests[index + 1];
    if (request === undefined || next === undefined) return false;
    const captureWasUnavailable =
      request.response.captureError === "response_body_pending" ||
      request.response.captureError === "response_body_unavailable";
    const completedCallWasReplayed =
      next.functionCallCount > request.functionCallCount &&
      next.functionOutputCount > request.functionOutputCount;
    const reasoningWasReplayed =
      next.encryptedReasoningInputCount > request.encryptedReasoningInputCount;
    return (
      request.response.status === 200 &&
      !request.response.completed &&
      !request.response.failed &&
      !request.response.bodyTooLarge &&
      captureWasUnavailable &&
      next.bodyValid &&
      next.orphanFunctionOutputCount === 0 &&
      next.unpairedFunctionCallCount === 0 &&
      (completedCallWasReplayed || reasoningWasReplayed)
    );
  };
  const sameProviderContinuation = (
    leftIndex: number,
    rightIndex: number,
  ): boolean => {
    const left = providerRequests[leftIndex];
    const right = providerRequests[rightIndex];
    if (left === undefined || right === undefined) return false;
    const continuationState = (
      request: (typeof providerRequests)[number],
    ): unknown => ({
      bodyValid: request.bodyValid,
      extensionOwned: request.extensionOwned,
      model: request.model,
      instructionCharacters: request.instructionCharacters,
      store: request.store,
      stream: request.stream,
      parallelToolCalls: request.parallelToolCalls,
      includesEncryptedReasoning: request.includesEncryptedReasoning,
      toolNames: request.toolNames,
      toolDefinitionCharacters: request.toolDefinitionCharacters,
      toolDefinitionFingerprint: request.toolDefinitionFingerprint,
      skillCatalogDisclosureCount: request.skillCatalogDisclosureCount,
      toolChoice: request.toolChoice,
      inputItems: request.inputItems,
      activeUserRequestOccurrences: request.activeUserRequestOccurrences,
      runtimeSupplementOccurrences: request.runtimeSupplementOccurrences,
      functionCallCount: request.functionCallCount,
      functionOutputCount: request.functionOutputCount,
      orphanFunctionOutputCount: request.orphanFunctionOutputCount,
      unpairedFunctionCallCount: request.unpairedFunctionCallCount,
      duplicateFunctionCallIds: request.duplicateFunctionCallIds,
      encryptedReasoningInputCount: request.encryptedReasoningInputCount,
    });
    return (
      JSON.stringify(continuationState(left)) ===
      JSON.stringify(continuationState(right))
    );
  };
  const providerResponseHasRetryShape = (index: number): boolean => {
    const request = providerRequests[index];
    const next = providerRequests[index + 1];
    if (request === undefined || next === undefined) return false;
    const captureWasUnavailable =
      request.response.captureError === "response_body_pending" ||
      request.response.captureError === "response_body_unavailable";
    const capturedFailure =
      request.response.failed && request.response.captureError === null;
    const capturedHttpFailure =
      request.response.status !== null &&
      (request.response.status < 200 || request.response.status >= 300) &&
      !request.response.completed;
    const capturedTransportFailure =
      request.response.status === null &&
      request.response.bodyBytes === 0 &&
      request.response.eventTypes.length === 0 &&
      !request.response.completed &&
      !request.response.failed &&
      request.response.captureError === null;
    return (
      (request.response.status === 200 ||
        capturedFailure ||
        capturedHttpFailure ||
        capturedTransportFailure) &&
      !request.response.completed &&
      !request.response.bodyTooLarge &&
      (captureWasUnavailable ||
        capturedFailure ||
        capturedHttpFailure ||
        capturedTransportFailure) &&
      next.bodyValid &&
      next.orphanFunctionOutputCount === 0 &&
      next.unpairedFunctionCallCount === 0 &&
      sameProviderContinuation(index, index + 1)
    );
  };
  const durableRetryCount = (input.providerRetryReasons ?? []).filter(
    (reason) =>
      /^(?:transient_model_retry|invalid_model_response_retry):/u.test(reason),
  ).length;
  const retryShapedResponseIndexes = providerRequests.flatMap(
    (_request, index) => (providerResponseHasRetryShape(index) ? [index] : []),
  );
  const inferredFailedRetryIndexes = new Set(
    retryShapedResponseIndexes.slice(0, durableRetryCount),
  );
  const inferredContinuationCount = providerRequests.filter((_request, index) =>
    providerResponseHasContinuationProof(index),
  ).length;
  const incompleteProviderResponses = providerRequests.filter(
    (_request, index) =>
      !providerResponseHasCapturedLifecycle(index) &&
      !providerResponseHasContinuationProof(index) &&
      !inferredFailedRetryIndexes.has(index),
  );
  const compactionRequests = providerTrace?.compactionRequests ?? [];
  const nativeCompactionContinuity = providerRequests.every(
    (request, index) =>
      (!request.inputItems.some((item) => item.type === "compaction") ||
        providerRequests
          .slice(0, index)
          .some(
            (prior) => (prior.response.compactionOutputCount ?? 0) === 1,
          )) &&
      (!request.inputItems.some((item) => item.type === "compaction_trigger") ||
        (request.response.completed &&
          request.response.compactionOutputCount === 1)),
  );
  const nativeCompactionObserved = providerRequests.some(
    (request, index) =>
      request.inputItems.some((item) => item.type === "compaction_trigger") &&
      request.response.completed &&
      request.response.compactionOutputCount === 1 &&
      providerRequests[index + 1]?.inputItems.some(
        (item) => item.type === "compaction",
      ),
  );
  const compactionTraceCountMatches =
    providerTrace === undefined ||
    (providerTrace.compactionRequestCount ?? 0) === compactionRequests.length;
  const missingReasoningContinuations = providerRequests
    .slice(0, -1)
    .filter(
      (request, index) =>
        request.response.encryptedReasoningOutputCount > 0 &&
        !providerRequests[index + 1]?.inputItems.some(
          (item) => item.type === "compaction",
        ) &&
        (providerRequests[index + 1]?.encryptedReasoningInputCount ?? 0) === 0,
    );

  const checks: LiveAcceptanceCheck[] = [
    check(
      "remote-mutation-scope",
      scenario.allowRemoteMutation || submittedTypes.length === 0,
      scenario.allowRemoteMutation
        ? "The scenario explicitly declares its remote mutation."
        : `${String(submittedTypes.length)} submitted type calls in a read-only scenario.`,
    ),
    check(
      "terminal-status",
      input.terminalStatus === "completed",
      `Terminal status: ${input.terminalStatus}.`,
    ),
    check(
      "tool-call-ceiling",
      input.toolResults.length <= scenario.maxToolCalls,
      `${String(input.toolResults.length)} completed calls; ceiling ${String(scenario.maxToolCalls)}.`,
    ),
    check(
      "required-tools",
      missingTools.length === 0,
      missingTools.length === 0
        ? "All required tools were used."
        : `Missing: ${missingTools.join(", ")}.`,
    ),
    check(
      "forbidden-tools",
      usedForbiddenTools.length === 0,
      usedForbiddenTools.length === 0
        ? "No forbidden tools were used."
        : `Used: ${usedForbiddenTools.join(", ")}.`,
    ),
    check(
      "allowed-keypresses",
      disallowedKeypresses.length === 0,
      scenario.allowedKeypresses === undefined
        ? "No keypress allowlist declared."
        : disallowedKeypresses.length === 0
          ? `Every keypress matched the declared allowlist: ${scenario.allowedKeypresses.join(", ")}.`
          : `${String(disallowedKeypresses.length)} keypress call(s) were outside the declared allowlist.`,
    ),
    check(
      "no-screenshot-inspection",
      !scenario.forbidScreenshotInspect || screenshotCalls.length === 0,
      `${String(screenshotCalls.length)} screenshot inspections.`,
    ),
    check(
      "no-image-attachments",
      attachmentCount <= maxAttachmentCount,
      `${String(attachmentCount)} image attachments; maximum ${String(maxAttachmentCount)}.`,
    ),
    check(
      "expected-tool-counts",
      mismatchedToolCounts.length === 0,
      mismatchedToolCounts.length === 0
        ? "Every exact tool-count requirement was met."
        : `Mismatched: ${mismatchedToolCounts
            .map(
              ([name, expected]) =>
                `${name}=${String(countTool(name))} (expected ${String(expected)})`,
            )
            .join(", ")}.`,
    ),
    check(
      "scroll-segment-limit",
      oversizedScrollCalls.length === 0,
      maxScrollSegmentsPerCall === undefined
        ? "No per-call scroll segment limit declared."
        : oversizedScrollCalls.length === 0
          ? `${String(scrollCalls.length)} scroll calls stayed within ${String(maxScrollSegmentsPerCall)} segment(s) per call.`
          : `${String(oversizedScrollCalls.length)} of ${String(scrollCalls.length)} scroll calls exceeded ${String(maxScrollSegmentsPerCall)} segment(s) before model reassessment.`,
    ),
    check(
      "scroll-traversal-limit",
      traversalWithinLimit,
      maxTraversalSegments === undefined
        ? "No total traversal segment limit declared."
        : unmeasuredScrollCalls > 0
          ? `${String(unmeasuredScrollCalls)} of ${String(scrollCalls.length)} scroll calls lacked measurable traversal observations.`
          : `${String(traversalSegments)} total traversal segments; maximum ${String(maxTraversalSegments)}.`,
    ),
    check(
      "scroll-active-boundary",
      scrollsAfterActiveBoundary.length === 0,
      stopAfterActiveNames.length === 0
        ? "No active section stop markers declared."
        : firstActiveBoundary === undefined
          ? `No later-section stop marker became active across ${String(scrollCalls.length)} scroll calls.`
          : scrollsAfterActiveBoundary.length === 0
            ? `Boundary overlap observed (${observedStopNames.join(", ")}); no later scroll was issued.`
            : `${String(scrollsAfterActiveBoundary.length)} scroll call(s) occurred after boundary marker(s) became active: ${observedStopNames.join(", ")}.`,
    ),
    check(
      "vertical-scroll-boundaries",
      scenario.requireVerticalBoundaryCoverage !== true ||
        orderedVerticalBoundaryCoverage,
      scenario.requireVerticalBoundaryCoverage !== true
        ? "Ordered vertical boundary coverage not required."
        : orderedVerticalBoundaryCoverage
          ? "Observed top-boundary evidence before bottom-boundary evidence."
          : `Missing ordered vertical boundary evidence: top=${String(topBoundaryEvidence.length)}, bottom=${String(bottomBoundaryEvidence.length)}.`,
    ),
    check(
      "required-tool-verification",
      unverifiedRequiredTools.length === 0,
      unverifiedRequiredTools.length === 0
        ? "Every required tool result was independently verified."
        : `Unverified: ${unverifiedRequiredTools.join(", ")}.`,
    ),
    check(
      "no-submitted-typing",
      !scenario.forbidSubmittedType || submittedTypes.length === 0,
      `${String(submittedTypes.length)} submitted type calls.`,
    ),
    check(
      "submitted-type-count",
      scenario.expectedSubmittedTypeCount === undefined ||
        submittedTypes.length === scenario.expectedSubmittedTypeCount,
      `${String(submittedTypes.length)} submitted type calls; expected ${scenario.expectedSubmittedTypeCount === undefined ? "any allowed count" : String(scenario.expectedSubmittedTypeCount)}.`,
    ),
    check(
      "required-typed-text",
      missingTypedText.length === 0,
      missingTypedText.length === 0
        ? "Every required text fragment was typed."
        : `Missing required typed text: ${missingTypedText.join(", ")}.`,
    ),
    check(
      "required-tool-result-content",
      missingToolResultContent.length === 0,
      missingToolResultContent.length === 0
        ? "Every required literal was retained in a durable tool result."
        : `${String(missingToolResultContent.length)} required literals were absent from durable tool results.`,
    ),
    check(
      "required-tool-readback",
      missingToolOutput.length === 0,
      missingToolOutput.length === 0
        ? "Every required value was observed as post-submit static text."
        : `${String(missingToolOutput.length)} required values were not observed as post-submit static text.`,
    ),
    check(
      "required-mutation-readback",
      missingMutationReadbacks.length === 0,
      missingMutationReadbacks.length === 0
        ? "Every named mutation was independently read back after its action."
        : `Missing verified readback after: ${missingMutationReadbacks.join(", ")}.`,
    ),
    check(
      "submitted-state-readback",
      submittedTypes.length === 0 ||
        (submittedStateVerified && retainedSubmittedText.length === 0),
      submittedTypes.length === 0
        ? "No submitted typing required state verification."
        : submittedStateVerified && retainedSubmittedText.length === 0
          ? "Every submitted type was verified and no submitted value remained in an editor."
          : `${String(retainedSubmittedText.length)} submitted values remained in an editor; verified=${String(submittedStateVerified)}.`,
    ),
    check(
      "final-text-content",
      missingFinalText.length === 0 &&
        missingFinalTextAlternatives.length === 0,
      missingFinalText.length === 0 && missingFinalTextAlternatives.length === 0
        ? "Final text includes every required phrase."
        : `Missing: ${[...missingFinalText, ...missingFinalTextAlternatives].join(", ")}.`,
    ),
    ...(expectedQuote === undefined
      ? []
      : [
          check(
            "final-full-quote",
            expectedQuote.length > 0 &&
              normalizeQuote(input.finalText).includes(expectedQuote),
            "Final text must contain the complete expected passage, with only presentation markup or whitespace differences.",
          ),
        ]),
    check(
      "final-text-exclusions",
      presentExcludedFinalText.length === 0,
      presentExcludedFinalText.length === 0
        ? "Final text does not declare an unresolved scenario blocker."
        : `Excluded blocker text present: ${presentExcludedFinalText.join(", ")}.`,
    ),
    ...(scenario.finalJsonItems === undefined
      ? []
      : [
          check(
            "final-inventory-set",
            exactFinalInventory(input.finalText, scenario.finalJsonItems),
            "Final inventory must contain exactly the independently established items, without omissions, extras or duplicates.",
          ),
        ]),
    ...(scenario.finalPageStates ?? []).map((requirement, index) => {
      const actual = input.finalPageReadbacks?.[index];
      return check(
        `final-page-state-${String(index + 1)}`,
        actual?.count === 1 &&
          Object.entries(requirement.attributes).every(
            ([name, expected]) => actual.attributes[name] === expected,
          ),
        JSON.stringify({
          url: requirement.url,
          selector: requirement.selector,
          expected: requirement.attributes,
          actual: actual ?? null,
        }),
      );
    }),
    check(
      "final-text-length",
      scenario.minFinalTextLength === undefined ||
        input.finalText.trim().length >= scenario.minFinalTextLength,
      scenario.minFinalTextLength === undefined
        ? "No minimum final-text length declared."
        : `${String(input.finalText.trim().length)} characters; minimum ${String(scenario.minFinalTextLength)}.`,
    ),
    check(
      "markdown-table-rows",
      minimumTableRows === undefined ||
        (tableMetrics.rowCount >= minimumTableRows &&
          tableMetrics.distinctLabels >= minimumTableRows),
      minimumTableRows === undefined
        ? "No Markdown table row minimum declared."
        : `${String(tableMetrics.rowCount)} rows with ${String(tableMetrics.distinctLabels)} distinct first-column labels; minimum ${String(minimumTableRows)}.`,
    ),
    check(
      "provider-request-chain",
      providerTrace === undefined ||
        (providerTrace.requestCount === providerRequests.length &&
          providerTrace.requestCount >=
            input.toolResults.filter((result) => !result.providerHosted)
              .length +
              1),
      providerTrace === undefined
        ? "No Provider trace supplied."
        : `${String(providerTrace.requestCount)} Provider requests for ${String(input.toolResults.length)} completed tools.`,
    ),
    check(
      "fresh-provider-context",
      freshProviderContextPassed,
      scenario.requireFreshProviderContext !== true
        ? "Fresh provider context not required."
        : freshProviderContextPassed
          ? "First provider request contains only the active user message."
          : "First provider request contains prior or unexpected context.",
    ),
    ...(scenario.initialHistory?.summary !== undefined
      ? [
          check(
            "initial-history-window",
            firstProviderRequest !== undefined &&
              firstProviderRequest.inputItems.length === 2 &&
              firstProviderInput?.type === "message" &&
              firstProviderInput.role === "assistant" &&
              firstProviderInput.textCharacters ===
                scenario.initialHistory.summary.length &&
              firstProviderRequest.inputItems[1]?.matchesActiveUserRequest ===
                true,
            "The initial request must contain only the declared summary and active question, not archived answers.",
          ),
        ]
      : []),
    check(
      "provider-request-contract",
      providerTrace === undefined || malformedProviderRequests.length === 0,
      providerTrace === undefined
        ? "No Provider trace supplied."
        : `${String(malformedProviderRequests.length)} malformed Provider request contracts.`,
    ),
    check(
      "provider-response-evidence",
      providerTrace === undefined || incompleteProviderResponses.length === 0,
      providerTrace === undefined
        ? "No Provider trace supplied."
        : `${String(incompleteProviderResponses.length)} Provider responses lacked terminal evidence; ${String(inferredContinuationCount)} inferred completed continuations and ${String(inferredFailedRetryIndexes.size)} inferred failed ${inferredFailedRetryIndexes.size === 1 ? "retry" : "retries"} from durable task boundaries.`,
    ),
    check(
      "provider-no-native-compaction",
      providerTrace === undefined ||
        (compactionTraceCountMatches && compactionRequests.length === 0),
      providerTrace === undefined
        ? "No Provider trace supplied."
        : `${String(compactionRequests.length)} unsupported native compaction requests; countMatch=${String(compactionTraceCountMatches)}.`,
    ),
    check(
      "native-compaction-continuity",
      nativeCompactionContinuity,
      "Native compaction must return one verified opaque window before it is replayed.",
    ),
    ...(scenario.requireNativeCompaction
      ? [
          check(
            "required-native-compaction",
            nativeCompactionObserved,
            "A Provider-produced compaction window must be replayed in the next request.",
          ),
        ]
      : []),
    check(
      "encrypted-reasoning-continuation",
      providerTrace === undefined || missingReasoningContinuations.length === 0,
      providerTrace === undefined
        ? "No Provider trace supplied."
        : `${String(missingReasoningContinuations.length)} model turns dropped encrypted reasoning before the next request.`,
    ),
  ];

  return { passed: checks.every(({ passed }) => passed), checks };
}
