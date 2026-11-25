import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamPersistenceBuffer } from "../../src/agent/stream-persistence-buffer";
import type { ConversationRepository } from "../../src/persistence/conversation-repository";
import type { MessageRecord } from "../../src/tasks/message-types";

const MESSAGE: MessageRecord = {
  id: "message_1",
  kind: "conversation",
  conversationId: "conversation_1",
  taskId: "task_1",
  role: "assistant",
  status: "streaming",
  text: "",
  attachmentIds: [],
  createdAt: 1_000,
  updatedAt: 1_000,
};

/** Creates a repository spy that records durable message snapshots. */
function repository(): Pick<ConversationRepository, "updateMessage"> {
  return {
    updateMessage: vi.fn(async () => undefined),
  };
}

describe("StreamPersistenceBuffer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("batches many small deltas into one write at one second", async () => {
    const messages = repository();
    const buffer = new StreamPersistenceBuffer(messages, MESSAGE, {
      now: () => Date.now(),
    });

    for (let index = 0; index < 100; index += 1) {
      await buffer.append("x");
    }
    expect(messages.updateMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(messages.updateMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(messages.updateMessage).toHaveBeenCalledTimes(1);
    expect(messages.updateMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "streaming", text: "x".repeat(100) }),
    );
  });

  it("flushes immediately at eight KiB and forces the terminal write", async () => {
    const messages = repository();
    const buffer = new StreamPersistenceBuffer(messages, MESSAGE, {
      now: () => 2_000,
    });

    await buffer.append("x".repeat(8 * 1024));
    expect(messages.updateMessage).toHaveBeenCalledTimes(1);
    await buffer.append("done");
    await buffer.complete();

    expect(messages.updateMessage).toHaveBeenCalledTimes(2);
    expect(messages.updateMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "complete",
        text: `${"x".repeat(8 * 1024)}done`,
      }),
    );
  });

  it("marks interrupted output without discarding accumulated text", async () => {
    const messages = repository();
    const buffer = new StreamPersistenceBuffer(messages, MESSAGE, {
      now: () => 3_000,
    });

    await buffer.append("partial answer");
    await buffer.interrupt();
    await vi.runAllTimersAsync();

    expect(messages.updateMessage).toHaveBeenCalledTimes(1);
    expect(messages.updateMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "interrupted",
        text: "partial answer",
      }),
    );
  });

  it("cancels any pending flush timer when finalizing after an earlier write failure", async () => {
    const updateMessage = vi
      .fn<Pick<ConversationRepository, "updateMessage">["updateMessage"]>()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(undefined);
    const buffer = new StreamPersistenceBuffer({ updateMessage }, MESSAGE, {
      now: () => 4_000,
    });

    await buffer.append("first");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateMessage).toHaveBeenCalledTimes(1);

    // Manually trigger a second scheduled timer scenario by creating a fresh buffer whose
    // first background write fails while a timer is still armed on finalize.
    let rejectFirst!: (error: Error) => void;
    const secondUpdate = vi
      .fn<Pick<ConversationRepository, "updateMessage">["updateMessage"]>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const secondBuffer = new StreamPersistenceBuffer(
      { updateMessage: secondUpdate },
      MESSAGE,
      { now: () => 5_000 },
    );
    const bigWrite = secondBuffer.append("a".repeat(8 * 1024));
    await secondBuffer.append("b"); // arms the 1s flush timer while first write is in flight
    rejectFirst(new Error("transient write error"));
    await expect(bigWrite).rejects.toThrow("transient write error");
    await expect(secondBuffer.interrupt()).rejects.toThrow(
      "transient write error",
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(secondUpdate).toHaveBeenCalledTimes(1);
  });
});
