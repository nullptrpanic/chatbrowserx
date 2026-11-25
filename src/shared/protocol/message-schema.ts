import { IMAGE_POLICY } from "../../attachments/attachment-policy";
import { z } from "zod";
import {
  PROTOCOL_VERSION,
  type ExtensionMessage,
  type PageCommand,
} from "./message-types";
import {
  translationTextsSchema,
  translationLensOptionsSchema,
} from "../../translation/region-translation";
import { selectionTranslationPageOptionsSchema } from "../../translation/selection-translation";

const requestIdSchema = z.string().trim().min(1).max(128);
const identifierSchema = z.string().trim().min(1).max(256);
const tabIdSchema = z.number().int().nonnegative();
const emptyPayloadSchema = z.object({}).strict();
const taskIdPayloadSchema = z.object({ taskId: identifierSchema }).strict();
const tabIdPayloadSchema = z.object({ tabId: tabIdSchema }).strict();

function messageEnvelope<TType extends string, TPayload extends z.ZodType>(
  type: TType,
  payload: TPayload,
) {
  return z
    .object({
      version: z.literal(PROTOCOL_VERSION),
      requestId: requestIdSchema,
      type: z.literal(type),
      payload,
    })
    .strict();
}

export const extensionMessageSchema: z.ZodType<ExtensionMessage> =
  z.discriminatedUnion("type", [
    messageEnvelope("system.ping", emptyPayloadSchema),
    messageEnvelope("panel.getStateVersion", emptyPayloadSchema),
    messageEnvelope(
      "panel.getSnapshot",
      z
        .object({
          tabId: tabIdSchema,
          conversationId: identifierSchema.optional(),
        })
        .strict(),
    ),
    messageEnvelope("panel.getTaskDetails", taskIdPayloadSchema),
    messageEnvelope(
      "chat.submit",
      z
        .object({
          tabId: tabIdSchema,
          conversationId: identifierSchema.optional(),
          text: z.string().max(20_000),
          attachmentIds: z.array(identifierSchema).max(IMAGE_POLICY.maxCount),
          replyTo: z
            .object({ messageId: identifierSchema, taskId: identifierSchema })
            .strict()
            .optional(),
        })
        .strict()
        .refine(
          (value) =>
            value.text.trim().length > 0 || value.attachmentIds.length > 0,
        ),
    ),
    messageEnvelope(
      "chat.supplement",
      z
        .object({
          taskId: identifierSchema,
          text: z.string().max(20_000),
          attachmentIds: z.array(identifierSchema).max(IMAGE_POLICY.maxCount),
        })
        .strict()
        .refine(
          (value) =>
            value.text.trim().length > 0 || value.attachmentIds.length > 0,
        ),
    ),
    messageEnvelope(
      "conversation.clear",
      z.object({ conversationId: identifierSchema }).strict(),
    ),
    messageEnvelope("sandbox.getConsole", emptyPayloadSchema),
    messageEnvelope("settings.get", emptyPayloadSchema),
    messageEnvelope(
      "settings.syncProviderToken",
      z
        .object({
          providerId: z.string().min(1).max(128).optional(),
          authPath: z.string().trim().max(4096),
        })
        .strict(),
    ),
    messageEnvelope(
      "settings.save",
      z
        .object({
          providerId: z.string().min(1).max(128).optional(),
          model: z.string().trim().max(256).optional(),
          reasoningEffort: z.string().trim().max(64),
          credentialSource: z.enum(["manual", "sandbox"]).optional(),
          authPath: z.string().trim().max(4096).optional(),
          systemPrompt: z.string().max(20_000),
          language: z.enum(["system", "zh-CN", "en", "ja"]),
          accessToken: z.string().trim().min(1).max(20_000).optional(),
          sandboxServer: z.string().trim().max(2_048).optional(),
          sandboxToken: z.string().trim().min(1).max(20_000).optional(),
        })
        .strict(),
    ),
    messageEnvelope("task.getSnapshot", taskIdPayloadSchema),
    messageEnvelope("task.pause", taskIdPayloadSchema),
    messageEnvelope("task.resume", taskIdPayloadSchema),
    messageEnvelope("task.retry", taskIdPayloadSchema),
    messageEnvelope("task.cancel", taskIdPayloadSchema),
    messageEnvelope("task.clearContext", taskIdPayloadSchema),
    messageEnvelope(
      "screenshot.capture",
      z
        .object({ tabId: tabIdSchema, mode: z.enum(["viewport", "region"]) })
        .strict(),
    ),
    messageEnvelope(
      "image.preview.open",
      z.object({ tabId: tabIdSchema, attachmentId: identifierSchema }).strict(),
    ),
    messageEnvelope("page.features.ensure", tabIdPayloadSchema),
    messageEnvelope("translation.toggle", tabIdPayloadSchema),
    messageEnvelope(
      "translation.getState",
      z.union([
        tabIdPayloadSchema,
        z.object({ sessionId: requestIdSchema }).strict(),
      ]),
    ),
    messageEnvelope("translation.read", translationTextsSchema),
    messageEnvelope(
      "translation.cancel",
      z.object({ sessionId: requestIdSchema }).strict(),
    ),
  ]);

const pointerCoordinateSchema = z.number().finite().min(0).max(1_000_000);

export const pageCommandSchema: z.ZodType<PageCommand> = z.discriminatedUnion(
  "type",
  [
    messageEnvelope("page.ping", emptyPayloadSchema),
    messageEnvelope("page.content.read", emptyPayloadSchema),
    messageEnvelope(
      "page.action.perform",
      z
        .object({
          action: z.literal("scroll"),
          target: z.literal("viewport"),
          deltaX: z.number().int().min(-10_000).max(10_000),
          deltaY: z.number().int().min(-10_000).max(10_000),
        })
        .strict()
        .refine(({ deltaX, deltaY }) => deltaX !== 0 || deltaY !== 0),
    ),
    messageEnvelope(
      "page.pointer.show",
      z
        .object({
          x: pointerCoordinateSchema,
          y: pointerCoordinateSchema,
          fromX: pointerCoordinateSchema,
          fromY: pointerCoordinateSchema,
          effect: z.enum(["move", "click", "double_click", "drag"]),
        })
        .strict(),
    ),
    messageEnvelope("page.screenshot.select", emptyPayloadSchema),
    messageEnvelope(
      "page.overlays.setHidden",
      z.object({ hidden: z.boolean() }).strict(),
    ),
    messageEnvelope(
      "page.imagePreview.open",
      z
        .object({
          src: z
            .string()
            .min(1)
            .max(14_000_000)
            .refine((value) =>
              [
                "data:image/png;base64,",
                "data:image/jpeg;base64,",
                "data:image/webp;base64,",
                "data:image/gif;base64,",
              ].some((prefix) => value.startsWith(prefix)),
            ),
          alt: z.string().max(500),
        })
        .strict(),
    ),
    messageEnvelope("page.translation.toggle", translationLensOptionsSchema),
    messageEnvelope(
      "page.translation.selection.open",
      selectionTranslationPageOptionsSchema,
    ),
    messageEnvelope("page.translation.getState", emptyPayloadSchema),
    messageEnvelope("page.translation.close", emptyPayloadSchema),
  ],
);
