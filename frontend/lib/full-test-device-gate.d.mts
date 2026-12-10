export type FullTestEntryDecision = 'allowed' | 'blocked';
export type FullTestWidthBucket = '<360' | '360-479' | '480-767';

export interface FullTestRuntimeConfigLike {
  fullTestMinViewportPx?: unknown;
}

export const DEFAULT_FULL_TEST_MIN_VIEWPORT_PX: 768;
export const MIN_VALID_VIEWPORT_PX: 320;

export function fullTestMinViewportPx(config?: FullTestRuntimeConfigLike | null): number;

export function measureViewportWidth(win?: { innerWidth?: unknown } | null): number | null;

export function fullTestEntryDecision(params?: {
  width?: number | null;
  min?: number;
}): FullTestEntryDecision;

export function fullTestWidthBucket(width?: number | null): FullTestWidthBucket;

export function fullTestPhoneBlockedEvent(
  surface: string,
  width?: number | null,
): {
  event_name: 'full_test_phone_blocked';
  event_data: {
    surface: string;
    width_bucket: FullTestWidthBucket;
  };
};
