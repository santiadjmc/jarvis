export const BOTTOM_THRESHOLD = 72;
export const TOP_THRESHOLD = 240;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
}

export function isPinned(metrics: ScrollMetrics, threshold = BOTTOM_THRESHOLD): boolean {
  return distanceFromBottom(metrics) <= threshold;
}

export function nearTop(metrics: ScrollMetrics, threshold = TOP_THRESHOLD): boolean {
  return metrics.scrollTop <= threshold;
}

export interface PinState {
  pinned: boolean;
}

export function nextPin(
  previous: PinState,
  metrics: ScrollMetrics,
  userInitiated: boolean,
): PinState {
  if (isPinned(metrics)) return previous.pinned ? previous : { pinned: true };
  if (userInitiated) return previous.pinned ? { pinned: false } : previous;
  return previous;
}
