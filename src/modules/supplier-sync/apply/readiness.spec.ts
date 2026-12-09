import { NO_MODEL_PRICE, type ModelPrice } from './apply.types';
import { CollectionRules } from './collection-rules';
import { ModelPlanner } from './model-planner';
import {
  executePlan,
  fourVariants,
  makeIndex,
  makeModel,
  makeSettings,
  planInput,
  type Rows,
} from './planner-fixtures.mockspec';
import {
  decimalUnits,
  isPriceAboveZero,
  isReady,
  notReadyReasons,
  shouldPublish,
  type ReadinessInput,
} from './readiness';

// T-U5: "ready" and the publish rule (PHASE2-DESIGN 8).

const ready: ReadinessInput = {
  has_title: true,
  has_color_option: true,
  has_size_option: true,
  base_price: '100.00',
  variants: [{ is_active: true, price_adjustment: '0' }],
  text_lang_is_primary: true,
  translated: false,
};

describe('readiness', () => {
  it('reads decimal strings without float arithmetic', () => {
    expect(decimalUnits('0')).toBe(0n);
    expect(decimalUnits('12.5')).toBe(125000n);
    expect(decimalUnits('-3.25')).toBe(-32500n);
    expect(decimalUnits('abc')).toBeNull();
    expect(decimalUnits(12)).toBeNull();
    expect(isPriceAboveZero('0', '0')).toBe(false);
    expect(isPriceAboveZero('0.00', '0.01')).toBe(true);
    expect(isPriceAboveZero('10', '-10')).toBe(false);
    expect(isPriceAboveZero('x', '1')).toBe(false);
  });

  it('is ready with a title, both options, a priced active variant and primary-language text', () => {
    expect(notReadyReasons(ready)).toEqual([]);
    expect(isReady(ready)).toBe(true);
    // A reviewed translation stands in for primary-language text.
    expect(
      isReady({ ...ready, text_lang_is_primary: false, translated: true }),
    ).toBe(true);
  });

  it('names each reason a model is not ready', () => {
    expect(notReadyReasons({ ...ready, has_title: false })).toEqual([
      'no_title',
    ]);
    expect(notReadyReasons({ ...ready, has_color_option: false })).toEqual([
      'option_missing',
    ]);
    expect(notReadyReasons({ ...ready, has_size_option: false })).toEqual([
      'option_missing',
    ]);
    expect(notReadyReasons({ ...ready, text_lang_is_primary: false })).toEqual([
      'untranslated',
    ]);
    expect(
      notReadyReasons({
        ...ready,
        variants: [{ is_active: false, price_adjustment: '0' }],
      }),
    ).toEqual(['no_priced_active_variant']);
    expect(notReadyReasons({ ...ready, variants: [] })).toEqual([
      'no_priced_active_variant',
    ]);
  });

  it('is never ready without a price', () => {
    for (const translated of [true, false]) {
      expect(
        isReady({
          ...ready,
          translated,
          base_price: NO_MODEL_PRICE.base_price,
          variants: [
            { is_active: true, price_adjustment: '0' },
            { is_active: true, price_adjustment: '0.00' },
          ],
        }),
      ).toBe(false);
    }
  });

  it('publishes only a ready draft whose status is the import’s own', () => {
    const base = {
      publish: 'when_ready' as const,
      ready: true,
      stored_status: 'DRAFT' as const,
      applied_status: 'DRAFT' as const,
      status_locked: false,
      archived: false,
    };
    expect(shouldPublish(base)).toBe(true);
    expect(shouldPublish({ ...base, publish: 'never' })).toBe(false);
    expect(shouldPublish({ ...base, ready: false })).toBe(false);
    expect(shouldPublish({ ...base, status_locked: true })).toBe(false);
    expect(shouldPublish({ ...base, archived: true })).toBe(false);
    expect(shouldPublish({ ...base, stored_status: 'PENDING_REVIEW' })).toBe(
      false,
    );
    expect(shouldPublish({ ...base, stored_status: 'PUBLISHED' })).toBe(false);
    expect(shouldPublish({ ...base, applied_status: 'PUBLISHED' })).toBe(false);
  });
});

describe('readiness: the planner in phase 2', () => {
  const planner = new ModelPlanner(new CollectionRules());
  const index = makeIndex({}, { 'brand:roly': 'col-roly' });
  const settings = makeSettings({
    options: { publish: 'when_ready' },
    text_lang_is_primary: true,
  });
  const imported = (price: ModelPrice = NO_MODEL_PRICE): Rows => {
    const rows: Rows = {
      model: makeModel(),
      variants: fourVariants(),
      shop: null,
    };
    const plan = planner.plan(planInput(rows, settings, index, price));
    expect(plan.action).toBe('CREATE');
    return executePlan(rows, plan, settings);
  };

  it('creates a draft even when the run asks to publish', () => {
    const plan = planner.plan(
      planInput(
        { model: makeModel(), variants: fourVariants(), shop: null },
        settings,
        index,
      ),
    );
    expect(plan.product!.create!.status).toBe('DRAFT');
    expect(plan.publish).toBeUndefined();
  });

  it('publishes nothing with `when_ready` while no model has a price', () => {
    const rows = imported();
    const plan = planner.plan(planInput(rows, settings, index));
    expect(plan.action).toBe('UNCHANGED');
    expect(plan.write).toBe(false);
    expect(plan.publish).toBeUndefined();
    expect(plan.product).toBeUndefined();
    expect(rows.shop!.status).toBe('DRAFT');
  });

  it('does not publish a draft the owner priced by hand: the import resolved no price', () => {
    const rows = imported();
    rows.shop!.base_price = '149.00';
    const plan = planner.plan(planInput(rows, settings, index));
    expect(plan.publish).toBeUndefined();
    expect(plan.product).toBeUndefined();
    expect(plan).toMatchObject({ action: 'UNCHANGED', write: false });
  });

  it('would publish a priced, ready draft (the rule phase 3 switches on)', () => {
    const price: ModelPrice = {
      priced: true,
      base_price: '149.00',
      variants: new Map(),
    };
    const rows = imported(price);
    expect(rows.shop!.status).toBe('DRAFT');
    const plan = planner.plan(planInput(rows, settings, index, price));
    expect(plan.publish).toBe(true);
    expect(plan.product).toEqual({ set: { status: 'PUBLISHED' } });
    const after = executePlan(rows, plan, settings);
    expect(planner.plan(planInput(after, settings, index, price)).action).toBe(
      'UNCHANGED',
    );
    // The same model is not published with `never`, nor in another language.
    const never = makeSettings({ text_lang_is_primary: true });
    expect(
      planner.plan(planInput(rows, never, index, price)).publish,
    ).toBeUndefined();
    const foreign = makeSettings({ options: { publish: 'when_ready' } });
    expect(
      planner.plan(planInput(rows, foreign, index, price)).publish,
    ).toBeUndefined();
  });

  it('does not publish a draft whose status the owner set', () => {
    const price: ModelPrice = {
      priced: true,
      base_price: '149.00',
      variants: new Map(),
    };
    const rows = imported(price);
    rows.shop!.status = 'PENDING_REVIEW';
    const plan = planner.plan(planInput(rows, settings, index, price));
    expect(plan.publish).toBeUndefined();
    expect(plan.product).toBeUndefined();
    expect(plan.locks_new).toEqual(['status']);
  });
});
