import { DayRange, totalDeliveryDays } from './delivery-days';

// The web's src/lib/deliveryDays.spec.ts runs the same cases.
describe('totalDeliveryDays', () => {
  const transit: DayRange = { min: 2, max: 4 };

  it('returns the transit reference when handling is absent', () => {
    expect(totalDeliveryDays(transit, null)).toBe(transit);
    expect(totalDeliveryDays(transit, undefined)).toBe(transit);
  });

  it.each([
    [
      { min: 2, max: 4 },
      { min: 1, max: 3 },
      { min: 3, max: 7 },
    ],
    [
      { min: 2, max: 4 },
      { min: 2, max: 2 },
      { min: 4, max: 6 },
    ],
    [
      { min: 3, max: 3 },
      { min: 0, max: 0 },
      { min: 3, max: 3 },
    ],
  ])('adds min to min and max to max: %j + %j', (t, h, expected) => {
    expect(totalDeliveryDays(t, h)).toEqual(expected);
  });

  it('does not mutate its inputs', () => {
    const handling = { min: 1, max: 3 };
    totalDeliveryDays(transit, handling);
    expect(transit).toEqual({ min: 2, max: 4 });
    expect(handling).toEqual({ min: 1, max: 3 });
  });

  it('returns null without transit days', () => {
    expect(totalDeliveryDays(null, { min: 1, max: 3 })).toBeNull();
    expect(totalDeliveryDays(undefined, { min: 1, max: 3 })).toBeNull();
  });

  it.each([
    [{ min: 3, max: 1 }],
    [{ min: -1, max: 2 }],
    [{ min: 1.5, max: 2 }],
    [{ min: '1', max: 2 }],
    [{ min: NaN, max: 2 }],
    [NaN],
  ])('returns the transit reference for invalid handling %j', (handling) => {
    expect(totalDeliveryDays(transit, handling as unknown as DayRange)).toBe(
      transit,
    );
  });
});
