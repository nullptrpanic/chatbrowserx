import type { ParsedBrowserToolCall } from '../tools/browser/contract';
import type { BrowserToolFailureCode } from './browser-execution-types';
import type { PageScrollHierarchy } from './observation/page-observer';

export interface ReloadRecoveryState {
  readonly operation: ParsedBrowserToolCall['operation'];
  readonly code: BrowserToolFailureCode;
  readonly reloadAttempted: boolean;
}

export interface SelectableRefIdentity {
  readonly semanticKey: string;
  readonly selected: boolean | undefined;
}

export interface ScreenshotCoordinateScale {
  readonly x: number;
  readonly y: number;
}

/**
 * Owns all per-tab observation, selection, screenshot, and reload-recovery caches
 * so tab invalidation and runner release always clear every cache atomically.
 */
export class TabObservationStateStore {
  readonly screenshotScales = new Map<number, ScreenshotCoordinateScale>();
  readonly visualFallbackByTab = new Map<number, boolean>();
  readonly stateMismatchFallbackByTab = new Set<number>();
  readonly interactiveSnapshotByTab = new Map<number, string>();
  readonly scrollHierarchyByTab = new Map<number, PageScrollHierarchy>();
  readonly selectableRefsByTab = new Map<number, ReadonlyMap<string, SelectableRefIdentity>>();
  readonly semanticStructureByTab = new Map<number, string>();
  readonly failedSelectionsByTab = new Map<number, Map<string, boolean>>();
  readonly reloadRecoveryByTab = new Map<number, ReloadRecoveryState>();

  /** Clears observation caches (excluding reload recovery) for one tab or all tabs. */
  clearObservationCaches(tabId?: number): void {
    for (const cache of [
      this.screenshotScales,
      this.visualFallbackByTab,
      this.stateMismatchFallbackByTab,
      this.interactiveSnapshotByTab,
      this.scrollHierarchyByTab,
      this.selectableRefsByTab,
      this.semanticStructureByTab,
      this.failedSelectionsByTab,
    ]) {
      if (tabId === undefined) cache.clear();
      else cache.delete(tabId);
    }
  }

  /** Clears all per-tab state, including reload recovery, when a tab is closed or released. */
  clearTab(tabId: number): void {
    this.clearObservationCaches(tabId);
    this.reloadRecoveryByTab.delete(tabId);
  }
}
