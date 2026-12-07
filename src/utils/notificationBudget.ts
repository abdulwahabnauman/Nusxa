/**
 * Pending-notification budgeting.
 *
 * iOS keeps at most 64 pending local notification requests per app and
 * silently drops the rest, so one-shot dose occurrences (non-daily
 * regimens arm up to 21 days of them) must be budgeted explicitly.
 * Android allows far more, but exact alarms are a scarce OS resource too.
 *
 * The budget is spent earliest-first: a dropped reminder that fires
 * tomorrow is worse than a dropped one that would fire in three weeks.
 */

/** iOS hard ceiling for pending local notification requests */
export const IOS_PENDING_LIMIT = 64;

/** Slots kept free for refill, follow-up, snooze and re-arm reminders */
export const NOTIFICATION_SLOT_RESERVE = 6;

/** Budget for one-shot dose arms when the OS has no meaningful cap */
export const ANDROID_ONE_SHOT_BUDGET = 300;

/**
 * How many one-shot dose reminders may be armed.
 * Daily-repeating reminders already occupy one slot each on iOS.
 */
export function oneShotBudget(platform: string, repeatingCount: number): number {
  if (platform !== 'ios') return ANDROID_ONE_SHOT_BUDGET;
  return Math.max(0, IOS_PENDING_LIMIT - NOTIFICATION_SLOT_RESERVE - repeatingCount);
}

/** Keep the soonest-firing `max` arms; input order is irrelevant. */
export function budgetArms<T extends { at: number }>(arms: readonly T[], max: number): T[] {
  if (max <= 0) return [];
  return [...arms].sort((a, b) => a.at - b.at).slice(0, max);
}
