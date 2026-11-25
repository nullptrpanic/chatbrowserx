// @vitest-environment node

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { openChatBrowserDatabase } from '../../src/persistence/open-database';
import { IndexedDbTaskRepository } from '../../src/persistence/task-repository';
import { TaskLeaseManager } from '../../src/tasks/task-lease';
import { createTaskRecords } from '../../src/tasks/task-factory';
import { createTestDatabaseName } from '../persistence/test-helpers';

async function seedLeaseTask(
  database: Awaited<ReturnType<typeof openChatBrowserDatabase>>,
  suffix: string,
) {
  let id = 0;
  const records = createTaskRecords(
    { conversationId: 'conv_1', tabId: 7, goal: 'Complete the page' },
    {
      clock: { now: () => 1_000 },
      ids: { create: (prefix) => `${prefix}_${suffix}_${String(++id)}` },
    },
  );
  await database.add('tasks', records.task);
  await database.add('task-runs', records.run);
  return records;
}

describe('TaskLeaseManager', () => {
  it('allows takeover only after a 30-second lease expires', async () => {
    const database = await openChatBrowserDatabase(createTestDatabaseName('lease-manager'));
    const repository = new IndexedDbTaskRepository(database);
    const manager = new TaskLeaseManager(repository);
    const { task, run } = await seedLeaseTask(database, 'takeover');

    await expect(manager.acquire(task.id, 'runner_a', 1_000)).resolves.toBe(true);
    await expect(manager.acquire(task.id, 'runner_b', 1_001)).resolves.toBe(false);
    await expect(manager.acquire(task.id, 'runner_b', 31_000)).resolves.toBe(true);

    await manager.release(task.id, 'runner_a');
    await expect(repository.getRun(run.id)).resolves.toMatchObject({
      lease: { ownerId: 'runner_b', generation: 2 },
    });
    await manager.release(task.id, 'runner_b');
    await expect(repository.getRun(run.id)).resolves.toMatchObject({ lease: null });
    database.close();
  });

  it('renews an owned lease without changing its generation', async () => {
    const database = await openChatBrowserDatabase(createTestDatabaseName('lease-renewal'));
    const repository = new IndexedDbTaskRepository(database);
    const manager = new TaskLeaseManager(repository);
    const { task, run } = await seedLeaseTask(database, 'renew');

    await manager.acquire(task.id, 'runner_a', 1_000);
    await expect(manager.renew(task.id, 'runner_a', 10_000)).resolves.toBe(true);
    await expect(repository.getRun(run.id)).resolves.toMatchObject({
      lease: { ownerId: 'runner_a', generation: 1, acquiredAt: 1_000, expiresAt: 40_000 },
    });
    database.close();
  });

  it('refuses to renew an expired lease and increments generation monotonically after release', async () => {
    const database = await openChatBrowserDatabase(createTestDatabaseName('lease-monotonic'));
    const repository = new IndexedDbTaskRepository(database);
    const manager = new TaskLeaseManager(repository);
    const { task, run } = await seedLeaseTask(database, 'monotonic');

    await expect(manager.acquire(task.id, 'runner_a', 1_000)).resolves.toBe(true);
    expect(manager.getGeneration(task.id, 'runner_a')).toBe(1);
    // Past expiry (31_000): renew must fail rather than silently re-acquiring.
    await expect(manager.renew(task.id, 'runner_a', 32_000)).resolves.toBe(false);

    await expect(manager.acquire(task.id, 'runner_b', 32_000)).resolves.toBe(true);
    expect(manager.getGeneration(task.id, 'runner_b')).toBe(2);
    await manager.release(task.id, 'runner_b');

    // After release (lease === null), next acquisition must advance generation to 3, not reset to 1.
    await expect(manager.acquire(task.id, 'runner_c', 33_000)).resolves.toBe(true);
    expect(manager.getGeneration(task.id, 'runner_c')).toBe(3);
    await expect(repository.getRun(run.id)).resolves.toMatchObject({
      lease: { ownerId: 'runner_c', generation: 3 },
      leaseGeneration: 3,
    });
    database.close();
  });
});
