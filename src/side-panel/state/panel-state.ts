import { IMAGE_POLICY } from '../../attachments/attachment-policy';
import {
  requestHeadersStateSchema,
  requestHeadersSummarySchema,
  type RequestHeadersState,
} from '../../headers/header-types';
import { z } from 'zod';
import type {
  PanelEditableSettings,
  PanelSettingsSnapshot,
  PanelSnapshot,
  PanelTask,
} from '../../shared/protocol/panel-types';

const taskStatusSchema = z.enum([
  'queued',
  'planning',
  'waiting_for_auth',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);
const idSchema = z.string().min(1).max(256);
const timestampSchema = z.number().finite().nonnegative();
const conversationSchema = z
  .object({
    id: idSchema,
    title: z.string().max(500),
    tabId: z.number().int().nonnegative().nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    taskStatus: taskStatusSchema.nullable(),
  })
  .strict();
const messageSourcePageSchema = z
  .object({
    title: z.string().min(1).max(500),
    url: z.string().url().max(4_096),
    favIconUrl: z.string().max(8_192).nullable(),
  })
  .strict();
const providerDescriptorSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
    supportsSandboxSync: z.boolean().default(true),
    credentialKind: z.enum(['access_token', 'api_key']).default('access_token'),
    modelInputKind: z.enum(['select', 'endpoint']).default('select'),
    defaults: z
      .object({
        model: z.string(),
        reasoningEffort: z.string(),
        authPath: z.string(),
      })
      .strict(),
  })
  .strict();
export const credentialSyncStatusSchema = z.enum(['idle', 'synced', 'failed']);
const baseSettingsShape = {
  model: z.string().max(256),
  reasoningEffort: z.string().max(64),
  providerId: z.string().max(128).default(''),
  providers: z.array(providerDescriptorSchema).default([]),
  credentialSource: z.enum(['manual', 'sandbox']).default('manual'),
  credentialSyncStatus: credentialSyncStatusSchema.optional(),
  authPath: z.string().max(4096).default(''),
  systemPrompt: z.string().max(20_000),
  language: z.enum(['system', 'zh-CN', 'en', 'ja']),
  sandboxServer: z.string().max(2_048).default(''),
};
const settingsSchema = z
  .object({
    ...baseSettingsShape,
    hasAccessToken: z.boolean(),
    hasSandboxToken: z.boolean().default(false),
  })
  .strict();
const editableSettingsSchema = z
  .object({
    ...baseSettingsShape,
    models: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            hidden: z.boolean().optional(),
            defaultReasoningEffort: z.string(),
            reasoningEfforts: z.array(z.string()),
            contextWindow: z.number().positive(),
          })
          .strict(),
      )
      .max(512)
      .default([]),
    modelDiscoveryFailed: z.boolean().default(false),
    hasAccessToken: z.boolean().optional(),
    accessToken: z.string().max(20_000),
    sandboxToken: z.string().max(20_000).default(''),
  })
  .strict();
const toolResultSchema = z
  .object({
    callId: idSchema,
    toolName: z.string().min(1).max(128),
    argumentsJson: z.string().max(20_000),
    output: z.string().max(100_000),
    attachmentIds: z.array(idSchema).max(IMAGE_POLICY.maxCount),
    detailIndex: z.number().int().positive(),
  })
  .strict();
const taskSupplementSchema = z
  .object({
    id: idSchema,
    runId: idSchema.optional(),
    text: z.string().max(20_000),
    attachmentIds: z.array(idSchema).max(IMAGE_POLICY.maxCount),
    createdAt: timestampSchema,
    applicationState: z.enum(['applied', 'pending', 'forwarded']),
    detailIndex: z.number().int().positive(),
  })
  .strict();
const supplementQuoteSchema = taskSupplementSchema.pick({
  id: true,
  text: true,
  attachmentIds: true,
});
const panelTaskErrorSchema = z
  .object({
    code: z.string().max(128),
    retryable: z.boolean(),
    userMessage: z.string().max(2_000),
  })
  .strict()
  .nullable();
const panelTaskSchema = z
  .object({
    reasoningSummary: z.string().max(20_000).default(''),
    liveSupplements: z.array(supplementQuoteSchema).max(100).optional(),
    contextCompaction: z.enum(['started', 'completed', 'failed']).optional(),
    id: idSchema,
    latestRunId: idSchema.nullable(),
    runs: z
      .array(
        z
          .object({
            id: idSchema,
            attempt: z.number().int().positive(),
            answerId: z.string().min(1).optional(),
            status: taskStatusSchema,
            startedAt: timestampSchema,
            endedAt: timestampSchema.nullable(),
            lastError: panelTaskErrorSchema,
          })
          .strict(),
      )
      .max(500),
    detailLevel: z.enum(['summary', 'full']),
    status: taskStatusSchema,
    goal: z.string().max(20_000),
    tabId: z.number().int().nonnegative().nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    sequence: z.number().int().nonnegative(),
    detailItemCount: z.number().int().nonnegative(),
    contextCleared: z.boolean(),
    lastError: panelTaskErrorSchema,
    events: z
      .array(
        z
          .object({
            sequence: z.number().int().positive(),
            type: z.string().max(128),
            reason: z.string().max(500),
            at: timestampSchema,
            supplementIds: z.array(idSchema).max(100).optional(),
            callId: idSchema.optional(),
            commentary: z
              .object({
                text: z.string().max(20_000),
                callId: idSchema.optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(200),
    toolResults: z.array(toolResultSchema).max(100),
    supplements: z.array(taskSupplementSchema).max(100).default([]),
  })
  .strict();

export const panelSnapshotSchema: z.ZodType<PanelSnapshot> = z
  .object({
    stateVersion: z.number().int().nonnegative(),
    generatedAt: timestampSchema,
    tab: z
      .object({
        id: z.number().int().nonnegative(),
        title: z.string().max(500),
        url: z.string().max(4_096),
        origin: z.string().max(4_096),
        supported: z.boolean(),
        hasPermission: z.boolean(),
      })
      .strict(),
    conversation: conversationSchema.nullable(),
    conversations: z.array(conversationSchema),
    messages: z
      .array(
        z
          .object({
            id: idSchema,
            taskId: idSchema,
            runId: idSchema.optional(),
            role: z.enum(['user', 'assistant', 'system']),
            status: z.enum(['complete', 'streaming', 'interrupted', 'error']),
            phase: z.literal('final_answer').optional(),
            text: z.string().max(1_000_000),
            attachmentIds: z.array(idSchema).max(64),
            sourcePage: messageSourcePageSchema.optional(),
            replySegment: z
              .object({
                id: idSchema,
                supplements: z.array(supplementQuoteSchema).max(100),
              })
              .strict()
              .optional(),
            replyTo: z
              .object({
                messageId: idSchema,
                taskId: idSchema,
                role: z.enum(['user', 'assistant']).optional(),
                excerpt: z.string().max(1_000),
                attachmentCount: z.number().int().nonnegative().max(64),
                createdAt: timestampSchema,
              })
              .strict()
              .optional(),
            createdAt: timestampSchema,
            updatedAt: timestampSchema,
          })
          .strict(),
      )
      .max(500),
    tasks: z.array(panelTaskSchema).max(500),
    task: panelTaskSchema.nullable(),
    settings: settingsSchema,
    headers: requestHeadersSummarySchema.optional(),
  })
  .strict();

/** Parses one untrusted runtime payload into the exact sanitized panel snapshot contract. */
export function parsePanelSnapshot(value: unknown): PanelSnapshot {
  const parsed = panelSnapshotSchema.safeParse(value);
  if (!parsed.success) throw new Error('Panel snapshot is invalid.');
  return parsed.data;
}

/** Parses the task-only result payload returned for one explicit detail expansion. */
export function parsePanelTaskDetails(value: unknown): PanelTask {
  const parsed = panelTaskSchema.safeParse(value);
  if (!parsed.success || parsed.data.detailLevel !== 'full') {
    throw new Error('Panel task details are invalid.');
  }
  return parsed.data;
}

/** Parses the sanitized response returned immediately after a trusted settings save. */
export function parsePanelSettings(value: unknown): PanelSettingsSnapshot {
  const parsed = settingsSchema.safeParse(value);
  if (!parsed.success) throw new Error('Panel settings are invalid.');
  return parsed.data;
}

/** Parses the credential-bearing response requested only by the trusted settings screen. */
export function parsePanelEditableSettings(value: unknown): PanelEditableSettings {
  const parsed = editableSettingsSchema.safeParse(value);
  if (!parsed.success) throw new Error('Editable panel settings are invalid.');
  return parsed.data;
}

/** Parses the request-header profiles state returned by the trusted headers screen. */
export function parseRequestHeadersState(value: unknown): RequestHeadersState {
  const parsed = requestHeadersStateSchema.safeParse(value);
  if (!parsed.success) throw new Error('Request headers state is invalid.');
  return parsed.data;
}
