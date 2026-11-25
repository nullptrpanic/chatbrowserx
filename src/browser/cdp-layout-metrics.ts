import type Protocol from 'devtools-protocol';

export interface CdpViewportRect {
  readonly pageX: number;
  readonly pageY: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
}

export interface CdpContentSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Selects the best available CSS-pixel viewport from CDP `Page.getLayoutMetrics`.
 * Falls back to legacy visual/layout viewports when newer CSS fields are absent.
 */
export function resolveCssViewport(
  metrics: Partial<Protocol.Page.GetLayoutMetricsResponse>,
): CdpViewportRect | undefined {
  return (
    metrics.cssVisualViewport ??
    metrics.cssLayoutViewport ??
    metrics.visualViewport ??
    metrics.layoutViewport
  );
}

/** Selects the CSS-pixel document content size from CDP `Page.getLayoutMetrics`. */
export function resolveCssContentSize(
  metrics: Partial<Protocol.Page.GetLayoutMetricsResponse>,
): CdpContentSize | undefined {
  return metrics.cssContentSize ?? metrics.contentSize;
}
