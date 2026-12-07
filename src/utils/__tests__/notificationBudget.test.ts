import { budgetArms, oneShotBudget, ANDROID_ONE_SHOT_BUDGET, IOS_PENDING_LIMIT, NOTIFICATION_SLOT_RESERVE } from '../notificationBudget';

describe('oneShotBudget', () => {
  it('keeps iOS under the 64-request ceiling with the slot reserve', () => {
    expect(oneShotBudget('ios', 0)).toBe(IOS_PENDING_LIMIT - NOTIFICATION_SLOT_RESERVE);
    expect(oneShotBudget('ios', 10)).toBe(IOS_PENDING_LIMIT - NOTIFICATION_SLOT_RESERVE - 10);
  });

  it('never returns a negative budget when repeats fill the ceiling', () => {
    expect(oneShotBudget('ios', 100)).toBe(0);
  });

  it('uses the larger Android budget', () => {
    expect(oneShotBudget('android', 50)).toBe(ANDROID_ONE_SHOT_BUDGET);
  });
});

describe('budgetArms', () => {
  const arm = (at: number) => ({ at, label: String(at) });

  it('keeps the soonest-firing arms and drops the furthest', () => {
    const kept = budgetArms([arm(30), arm(10), arm(20)], 2);
    expect(kept.map((a) => a.at)).toEqual([10, 20]);
  });

  it('does not depend on input order', () => {
    const kept = budgetArms([arm(5), arm(1), arm(3)], 3);
    expect(kept.map((a) => a.at)).toEqual([1, 3, 5]);
  });

  it('returns nothing when the budget is zero or negative', () => {
    expect(budgetArms([arm(1)], 0)).toEqual([]);
    expect(budgetArms([arm(1)], -3)).toEqual([]);
  });

  it('does not mutate the input array', () => {
    const input = [arm(2), arm(1)];
    budgetArms(input, 1);
    expect(input.map((a) => a.at)).toEqual([2, 1]);
  });
});
