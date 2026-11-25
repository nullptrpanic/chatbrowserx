import type { IDBPDatabase } from "idb";
import type {
  AttachmentMetadata,
  AttachmentRecord,
  AttachmentReference,
  NewAttachment,
} from "../attachments/attachment-types";
import type { AttachmentId, ConversationId } from "../shared/ids";
import type { ChatBrowserDatabase } from "./database-schema";

export interface AttachmentRepository {
  put(input: NewAttachment): Promise<AttachmentRecord>;
  get(
    id: AttachmentId,
    conversationId?: ConversationId,
  ): Promise<AttachmentRecord | undefined>;
  addReference(
    id: AttachmentId,
    referenceId: AttachmentReference["referenceId"],
  ): Promise<void>;
  removeReference(
    id: AttachmentId,
    referenceId: AttachmentReference["referenceId"],
  ): Promise<void>;
  deleteUnreferenced(before: number): Promise<number>;
  deleteIfUnreferenced?(ids: readonly AttachmentId[]): Promise<number>;
}

export class IndexedDbAttachmentRepository implements AttachmentRepository {
  readonly #database: IDBPDatabase<ChatBrowserDatabase>;

  /**
   * Creates an attachment repository over an already opened application database.
   */
  constructor(database: IDBPDatabase<ChatBrowserDatabase>) {
    this.#database = database;
  }

  /**
   * Stores attachment metadata and binary Blob bytes separately in one atomic transaction.
   */
  async put(input: NewAttachment): Promise<AttachmentRecord> {
    if (input.id.trim().length === 0) {
      throw new Error("Attachment ID is required.");
    }
    if (input.byteSize !== input.blob.size || input.byteSize <= 0) {
      throw new Error("Attachment byte size does not match its Blob.");
    }
    if (
      input.mimeType.trim().length === 0 ||
      !Number.isFinite(input.createdAt)
    ) {
      throw new Error("Attachment metadata is invalid.");
    }

    const { blob, ...metadata }: AttachmentRecord = { ...input };
    const transaction = this.#database.transaction(
      ["attachments", "attachment-blobs"],
      "readwrite",
    );
    await Promise.all([
      transaction
        .objectStore("attachments")
        .add(metadata satisfies AttachmentMetadata),
      transaction.objectStore("attachment-blobs").add(blob, metadata.id),
    ]);
    await transaction.done;
    return { ...metadata, blob };
  }

  /**
   * Retrieves metadata and Blob bytes; an optional conversation scope verifies ownership before reading Blob bytes.
   */
  async get(
    id: AttachmentId,
    conversationId?: ConversationId,
  ): Promise<AttachmentRecord | undefined> {
    if (conversationId !== undefined) {
      const transaction = this.#database.transaction(
        [
          "attachments",
          "attachment-blobs",
          "attachment-references",
          "messages",
          "tool-results",
          "tasks",
        ],
        "readonly",
      );
      const references = await transaction
        .objectStore("attachment-references")
        .index("by-attachment")
        .getAll(id);
      let owned = false;
      for (const { referenceId } of references) {
        if (
          typeof referenceId === "string" &&
          referenceId.startsWith("message:")
        ) {
          const message = await transaction
            .objectStore("messages")
            .get(referenceId.slice("message:".length));
          if (
            message?.conversationId === conversationId &&
            message.attachmentIds.includes(id)
          ) {
            owned = true;
            break;
          }
        } else if (Array.isArray(referenceId)) {
          const result = await transaction
            .objectStore("tool-results")
            .get(referenceId);
          if (result?.attachmentIds.includes(id)) {
            const task = await transaction
              .objectStore("tasks")
              .get(result.taskId);
            if (task?.conversationId === conversationId) {
              owned = true;
              break;
            }
          }
        }
      }
      if (!owned) return undefined;
      const [metadata, blob] = await Promise.all([
        transaction.objectStore("attachments").get(id),
        transaction.objectStore("attachment-blobs").get(id),
      ]);
      return metadata !== undefined && blob !== undefined
        ? { ...metadata, blob }
        : undefined;
    }

    const transaction = this.#database.transaction(
      ["attachments", "attachment-blobs"],
      "readonly",
    );
    const [metadata, blob] = await Promise.all([
      transaction.objectStore("attachments").get(id),
      transaction.objectStore("attachment-blobs").get(id),
    ]);
    return metadata !== undefined && blob !== undefined
      ? { ...metadata, blob }
      : undefined;
  }

  /**
   * Adds one idempotent owner reference after verifying that the attachment exists without reading its Blob.
   */
  async addReference(
    id: AttachmentId,
    referenceId: AttachmentReference["referenceId"],
  ): Promise<void> {
    const parts = typeof referenceId === "string" ? [referenceId] : referenceId;
    if (parts.some((part) => part.trim().length === 0)) {
      throw new Error("Attachment reference ID is required.");
    }

    const transaction = this.#database.transaction(
      ["attachments", "attachment-references"],
      "readwrite",
    );
    const key = await transaction.objectStore("attachments").getKey(id);
    if (key === undefined) {
      throw new Error("Attachment does not exist.");
    }

    await transaction.objectStore("attachment-references").put({
      attachmentId: id,
      referenceId,
    });
    await transaction.done;
  }

  /**
   * Removes one owner reference and treats an already absent reference as a successful no-op.
   */
  async removeReference(
    id: AttachmentId,
    referenceId: AttachmentReference["referenceId"],
  ): Promise<void> {
    await this.#database.delete("attachment-references", [id, referenceId]);
  }

  /**
   * Deletes attachments older than the cutoff only when no durable owner reference remains, without reading Blob bytes.
   */
  async deleteUnreferenced(before: number): Promise<number> {
    const transaction = this.#database.transaction(
      ["attachments", "attachment-blobs", "attachment-references"],
      "readwrite",
    );
    const attachmentIds = await transaction
      .objectStore("attachments")
      .index("by-created-at")
      .getAllKeys(IDBKeyRange.upperBound(before, true));
    let deleted = 0;

    for (const attachmentId of attachmentIds) {
      const referenceCount = await transaction
        .objectStore("attachment-references")
        .index("by-attachment")
        .count(attachmentId);
      if (referenceCount === 0) {
        await Promise.all([
          transaction.objectStore("attachments").delete(attachmentId),
          transaction.objectStore("attachment-blobs").delete(attachmentId),
        ]);
        deleted += 1;
      }
    }

    await transaction.done;
    return deleted;
  }

  /**
   * Immediately deletes the supplied attachments only if they exist and have zero durable owner references.
   */
  async deleteIfUnreferenced(ids: readonly AttachmentId[]): Promise<number> {
    const uniqueIds = [...new Set(ids)].filter((id) => id.trim().length > 0);
    if (uniqueIds.length === 0) return 0;

    const transaction = this.#database.transaction(
      ["attachments", "attachment-blobs", "attachment-references"],
      "readwrite",
    );
    let deleted = 0;
    for (const attachmentId of uniqueIds) {
      const [key, referenceCount] = await Promise.all([
        transaction.objectStore("attachments").getKey(attachmentId),
        transaction
          .objectStore("attachment-references")
          .index("by-attachment")
          .count(attachmentId),
      ]);
      if (key !== undefined && referenceCount === 0) {
        await Promise.all([
          transaction.objectStore("attachments").delete(attachmentId),
          transaction.objectStore("attachment-blobs").delete(attachmentId),
        ]);
        deleted += 1;
      }
    }
    await transaction.done;
    return deleted;
  }
}
