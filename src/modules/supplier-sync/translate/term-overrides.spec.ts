import {
  cleanTermOverrides,
  familyKey,
  familyOverrideOf,
  NO_FAMILY,
  overrideOf,
  termOverridesFor,
} from './term-overrides';

// Curated term overrides: lookup per connector and language, own-key maps,
// values cleaned like option values.

describe('termOverridesFor', () => {
  it('has a list for Roly into Swedish (any Swedish locale)', () => {
    const a = termOverridesFor('roly', 'sv-SE');
    expect(a).not.toBeNull();
    expect(termOverridesFor('roly', 'sv')).toBe(a);
    for (const map of [
      a!.colors,
      a!.sizes,
      a!.families,
      a!.genders,
      a!.categories,
    ]) {
      expect(Object.getPrototypeOf(map)).toBeNull();
      for (const v of Object.values(map)) {
        expect(typeof v).toBe('string');
        // Only a family may be '' (NO_FAMILY: a season or collection).
        if (map !== a!.families) expect(v).not.toBe('');
      }
    }
    expect(familyOverrideOf(a!.families, 'T-SHIRTS')).toBe('T-shirt');
    expect(familyOverrideOf(a!.families, 'Christmas')).toBe(NO_FAMILY);
    expect(familyOverrideOf(a!.families, 'NO SUCH FAMILY')).toBeNull();
  });

  it('has no list for another connector or language', () => {
    expect(termOverridesFor('stamina', 'sv-SE')).toBeNull();
    expect(termOverridesFor('roly', 'en-GB')).toBeNull();
    expect(termOverridesFor('roly', 'de')).toBeNull();
    expect(termOverridesFor(null, 'sv-SE')).toBeNull();
    expect(termOverridesFor('roly', undefined)).toBeNull();
  });
});

describe('cleanTermOverrides', () => {
  const raw = JSON.parse(
    '{"__proto__": "Evil", "01": "  VIT  ", "02": "", "03": 5, "04": "Flaskgrön"}',
  ) as Record<string, unknown>;

  it('cleans values like option values and drops empty or non-text ones', () => {
    const o = cleanTermOverrides({ colors: raw });
    expect({ ...o.colors }).toEqual({
      ['__proto__']: 'Evil',
      '01': 'Vit',
      '04': 'Flaskgrön',
    });
    expect(Object.getPrototypeOf(o.colors)).toBeNull();
    // An own `__proto__` key is a plain entry, not the prototype.
    expect(overrideOf(o.colors, '__proto__')).toBe('Evil');
    expect(overrideOf(o.colors, 'constructor')).toBeNull();
    expect(overrideOf(o.colors, 'toString')).toBeNull();
  });

  it('keeps size labels as written (no title case)', () => {
    const o = cleanTermOverrides({ sizes: { U: 'ONE SIZE​' } });
    expect(o.sizes.U).toBe('ONE SIZE');
  });

  it('keys families by their normalised upper-case name', () => {
    const o = cleanTermOverrides({
      families: { ' sweat  shirts ': 'Sweatshirts', POLO: 'PIKÉ' },
    });
    expect({ ...o.families }).toEqual({
      'SWEAT SHIRTS': 'Sweatshirts',
      POLO: 'Piké',
    });
    expect(familyKey('  t-shirt ')).toBe('T-SHIRT');
  });

  it('keeps a blank family as NO_FAMILY, but not a blank colour', () => {
    const o = cleanTermOverrides({
      families: { christmas: '', SUMMER: '   ', CAPS: 'Keps' },
      colors: { '01': '' },
    });
    expect({ ...o.families }).toEqual({
      CHRISTMAS: NO_FAMILY,
      SUMMER: NO_FAMILY,
      CAPS: 'Keps',
    });
    expect({ ...o.colors }).toEqual({});
    expect(familyOverrideOf(o.families, ' Christmas ')).toBe(NO_FAMILY);
    expect(familyOverrideOf(o.families, 'caps')).toBe('Keps');
    expect(familyOverrideOf(o.families, null)).toBeNull();
    expect(familyOverrideOf(o.families, 'constructor')).toBeNull();
    // overrideOf never returns the blank marker.
    expect(overrideOf(o.families, 'CHRISTMAS')).toBeNull();
  });

  it('accepts missing kinds', () => {
    const o = cleanTermOverrides({});
    expect({
      ...o.colors,
      ...o.sizes,
      ...o.families,
      ...o.genders,
      ...o.categories,
    }).toEqual({});
  });

  it('cleans category names at the collection name limit, exact own keys', () => {
    const raw = JSON.parse(
      '{"novelty_roly":"  Nyheter  ","blank":"   ","num":7,"__proto__":"X"}',
    ) as Record<string, unknown>;
    raw.long = 'a'.repeat(300);
    const o = cleanTermOverrides({ categories: raw });
    expect(Object.getPrototypeOf(o.categories)).toBeNull();
    expect(overrideOf(o.categories, 'novelty_roly')).toBe('Nyheter');
    expect(overrideOf(o.categories, 'NOVELTY_ROLY')).toBeNull();
    expect(overrideOf(o.categories, 'blank')).toBeNull();
    expect(overrideOf(o.categories, 'num')).toBeNull();
    expect(overrideOf(o.categories, 'constructor')).toBeNull();
    expect(o.categories.long.length).toBeLessThanOrEqual(200);
  });
});
