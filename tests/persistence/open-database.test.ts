// @vitest-environment node
import "fake-indexeddb/auto";
import { openDB } from "idb";
import { describe, expect, it, vi } from "vitest";
import {
  DATABASE_VERSION,
  STORE_NAMES,
} from "../../src/persistence/database-schema";
import { openChatBrowserDatabase } from "../../src/persistence/open-database";
import { createTestDatabaseName } from "./test-helpers";

describe("openChatBrowserDatabase", () => {
  it("installs the clean v7 schema with separated attachment metadata and blob stores", async () => {
    const name = createTestDatabaseName("fresh-v7-schema");
    const database = await openChatBrowserDatabase(name);

    expect(database.version).toBe(DATABASE_VERSION);
    expect(Array.from(database.objectStoreNames, String).sort()).toEqual(
      Object.values(STORE_NAMES).sort(),
    );
    expect(
      Array.from(database.transaction("task-events").store.indexNames, String),
    ).toContain("by-task-type-sequence");
    expect(
      Array.from(database.transaction("attachments").store.indexNames, String),
    ).toContain("by-created-at");
    database.close();
  });

  it("replaces obsolete pre-v7 stores cleanly without preserving legacy layouts", async () => {
    const name = createTestDatabaseName("reset-pre-v7-schema");
    const legacy = await openDB(name, DATABASE_VERSION - 1, {
      upgrade(database) {
        const tasks = database.createObjectStore("tasks", { keyPath: "id" });
        tasks.add({ id: "legacy-task", status: "completed" });
        database.createObjectStore("legacy-obsolete-store");
      },
    });
    legacy.close();

    const database = await openChatBrowserDatabase(name);

    expect(database.version).toBe(DATABASE_VERSION);
    expect(Array.from(database.objectStoreNames, String)).not.toContain(
      "legacy-obsolete-store",
    );
    expect(Array.from(database.objectStoreNames, String)).toContain(
      "attachment-blobs",
    );
    expect(await database.count("tasks")).toBe(0);
    database.close();
  });

  it("closes an open connection immediately when a newer version upgrade requests versionchange", async () => {
    const name = createTestDatabaseName("blocking-auto-close");
    const onTerminated = vi.fn();
    const first = await openChatBrowserDatabase(name, { onTerminated });

    const upgraded = await openDB(name, DATABASE_VERSION + 1, {
      upgrade() {
        // Trigger versionchange on the first connection so blocking() closes it without deadlock.
      },
    });
    expect(upgraded.version).toBe(DATABASE_VERSION + 1);
    expect(onTerminated).toHaveBeenCalledTimes(1);
    upgraded.close();
    first.close();
  });
});
