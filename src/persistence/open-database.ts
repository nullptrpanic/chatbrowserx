import { openDB, type IDBPDatabase } from "idb";
import {
  DATABASE_VERSION,
  DEFAULT_DATABASE_NAME,
  STORE_NAMES,
  type ChatBrowserDatabase,
} from "./database-schema";

export interface OpenDatabaseOptions {
  readonly onTerminated?: () => void;
}

/** Installs the clean v7 schema, replacing any obsolete pre-v7 stores without legacy migrations. */
function installCurrentSchema(
  database: IDBPDatabase<ChatBrowserDatabase>,
): void {
  for (const storeName of Array.from(database.objectStoreNames)) {
    database.deleteObjectStore(storeName);
  }

  const conversations = database.createObjectStore(STORE_NAMES.conversations, {
    keyPath: "id",
  });
  conversations.createIndex("by-tab-updated-at", ["tabId", "updatedAt"]);

  const messages = database.createObjectStore(STORE_NAMES.messages, {
    keyPath: "id",
  });
  messages.createIndex("by-conversation-created-at", [
    "conversationId",
    "createdAt",
  ]);
  messages.createIndex("by-task", "taskId");

  const tasks = database.createObjectStore(STORE_NAMES.tasks, {
    keyPath: "id",
  });
  tasks.createIndex("by-status", "status");
  tasks.createIndex("by-updated-at", "updatedAt");
  tasks.createIndex("by-conversation", "conversationId");
  tasks.createIndex("by-conversation-ordinal", ["conversationId", "ordinal"], {
    unique: true,
  });

  const taskRuns = database.createObjectStore(STORE_NAMES.taskRuns, {
    keyPath: "id",
  });
  taskRuns.createIndex("by-task-attempt", ["taskId", "attempt"], {
    unique: true,
  });
  taskRuns.createIndex("by-status", "status");

  const taskEvents = database.createObjectStore(STORE_NAMES.taskEvents, {
    keyPath: "id",
  });
  taskEvents.createIndex("by-task-sequence", ["taskId", "sequence"], {
    unique: true,
  });
  taskEvents.createIndex(
    "by-task-type-sequence",
    ["taskId", "type", "sequence"],
    {
      unique: true,
    },
  );

  const toolResults = database.createObjectStore(STORE_NAMES.toolResults, {
    keyPath: ["taskId", "callId"],
  });
  toolResults.createIndex("by-task", "taskId");
  toolResults.createIndex("by-run", "runId");

  const checkpoints = database.createObjectStore(STORE_NAMES.checkpoints, {
    keyPath: "id",
  });
  checkpoints.createIndex("by-task", "taskId");
  checkpoints.createIndex("by-run", "runId", { unique: true });

  const attachments = database.createObjectStore(STORE_NAMES.attachments, {
    keyPath: "id",
  });
  attachments.createIndex("by-created-at", "createdAt");

  database.createObjectStore(STORE_NAMES.attachmentBlobs);

  const attachmentReferences = database.createObjectStore(
    STORE_NAMES.attachmentReferences,
    {
      keyPath: ["attachmentId", "referenceId"],
    },
  );
  attachmentReferences.createIndex("by-attachment", "attachmentId");
  attachmentReferences.createIndex("by-reference", "referenceId");

  database.createObjectStore(STORE_NAMES.agentSessions, {
    keyPath: "conversationId",
  });
}

/**
 * Opens the explicitly versioned IndexedDB database used for durable extension records.
 */
export async function openChatBrowserDatabase(
  name = DEFAULT_DATABASE_NAME,
  options: OpenDatabaseOptions = {},
): Promise<IDBPDatabase<ChatBrowserDatabase>> {
  return openDB<ChatBrowserDatabase>(name, DATABASE_VERSION, {
    upgrade(database, oldVersion) {
      if (oldVersion < DATABASE_VERSION) {
        installCurrentSchema(database);
      }
    },
    blocking(_currentVersion, _blockedVersion, event) {
      // Yield immediately when another extension context initiates a schema upgrade.
      const target = event.target as IDBDatabase | null;
      target?.close();
      options.onTerminated?.();
    },
    terminated() {
      options.onTerminated?.();
    },
  });
}
