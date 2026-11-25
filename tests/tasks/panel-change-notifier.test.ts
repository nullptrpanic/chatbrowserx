import { describe, expect, it, vi } from "vitest";
import { PanelChangeNotifier } from "../../src/tasks/panel-change-notifier";

describe("PanelChangeNotifier", () => {
  it("advances monotonically from wall-clock initialization and coalesces synchronous publications", async () => {
    const publish = vi.fn(async () => undefined);
    const notifier = new PanelChangeNotifier({
      clock: { now: () => 1_000 },
      publish,
    });

    expect(notifier.getVersion()).toBe(1_000);
    notifier.changed();
    notifier.changed();
    await Promise.resolve();

    expect(notifier.getVersion()).toBe(1_002);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith({
      version: 1,
      type: "panel.stateChanged",
      stateVersion: 1_002,
    });
  });

  it("starts at a strictly newer version after a service worker restart at a later timestamp", () => {
    const first = new PanelChangeNotifier({
      clock: { now: () => 1_000 },
      publish: async () => undefined,
    });
    const restarted = new PanelChangeNotifier({
      clock: { now: () => 5_000 },
      publish: async () => undefined,
    });

    expect(restarted.getVersion()).toBeGreaterThan(first.getVersion());
  });
});
