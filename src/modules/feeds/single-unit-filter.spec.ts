import {
  leadingInteger,
  multiPackVariantIds,
  singleUnitKeys,
} from './single-unit-filter';

const v = (id: string, options: unknown) => ({ id, options });
const dropped = (
  variants: { id: string; options: unknown }[],
  names: string[],
  labels?: Parameters<typeof multiPackVariantIds>[2],
) => [...multiPackVariantIds(variants, names, labels)].sort();

describe('single unit filter', () => {
  it('leadingInteger reads the number a value starts with', () => {
    expect(leadingInteger('1 produkt')).toBe(1);
    expect(leadingInteger(' 3 flaskor')).toBe(3);
    expect(leadingInteger('10-pack')).toBe(10);
    expect(leadingInteger('2')).toBe(2);
    expect(leadingInteger(4)).toBe(4);
    expect(leadingInteger('Pack of 2')).toBeNull();
    expect(leadingInteger('')).toBeNull();
    expect(leadingInteger(null)).toBeNull();
    expect(leadingInteger({})).toBeNull();
  });

  it('keeps only the smallest number of the option', () => {
    const variants = [
      v('a1', { Färg: 'Röd', Antal: '1 produkt' }),
      v('a2', { Färg: 'Röd', Antal: '2 produkter' }),
      v('a3', { Färg: 'Röd', Antal: '3 produkter' }),
      v('b1', { Färg: 'Blå', Antal: '1 produkt' }),
      v('b2', { Färg: 'Blå', Antal: '2 produkter' }),
    ];
    expect(dropped(variants, ['Antal'])).toEqual(['a2', 'a3', 'b2']);
  });

  it('the smallest number need not be 1', () => {
    const variants = [
      v('k6', { Pack: '6 st' }),
      v('k2', { Pack: '2 st' }),
      v('k4', { Pack: '4 st' }),
    ];
    expect(dropped(variants, ['Pack'])).toEqual(['k4', 'k6']);
  });

  it('compares the numbers as numbers, not as text', () => {
    const variants = [
      v('p10', { Antal: '10 produkter' }),
      v('p2', { Antal: '2 produkter' }),
      v('p02', { Antal: '02 produkter' }),
      v('p100', { Antal: '100 produkter' }),
    ];
    expect(dropped(variants, ['Antal'])).toEqual(['p10', 'p100']);
  });

  it('values without a number keep every variant', () => {
    const variants = [v('s', { Antal: 'Enkel' }), v('d', { Antal: 'Dubbel' })];
    expect(dropped(variants, ['Antal'])).toEqual([]);
  });

  it('a product without the option is untouched', () => {
    const necklace = [
      v('n1', { Inskription: '1 Inskription' }),
      v('n2', { Inskription: '2 Inskriptioner' }),
    ];
    expect(dropped(necklace, ['Antal'])).toEqual([]);
    // ... and filtered only when the merchant picks that option.
    expect(dropped(necklace, ['Inskription'])).toEqual(['n2']);
  });

  it('the option name is matched case-insensitively and trimmed', () => {
    const variants = [
      v('1', { ' Antal': '1 st' }),
      v('2', { ' Antal': '2 st' }),
    ];
    expect(dropped(variants, ['  ANTAL '])).toEqual(['2']);
    expect(dropped(variants, ['antal'])).toEqual(['2']);
    expect(dropped(variants, ['Anta'])).toEqual([]);
  });

  it('no configured name drops nothing', () => {
    const variants = [v('1', { Antal: '1 st' }), v('2', { Antal: '2 st' })];
    expect(dropped(variants, [])).toEqual([]);
    expect(dropped(variants, ['', '  '])).toEqual([]);
  });

  it('matches the label of the feed locale, for the name and for the value', () => {
    const variants = [
      v('one', { Antal: 'En flaska' }),
      v('two', { Antal: 'Två flaskor' }),
    ];
    const labels = {
      names: { Antal: 'Quantity' },
      values: {
        Antal: { 'En flaska': '1 bottle', 'Två flaskor': '2 bottles' },
      },
    };
    expect(singleUnitKeys(variants, ['quantity'], labels)).toEqual(['Antal']);
    expect(dropped(variants, ['Quantity'], labels)).toEqual(['two']);
    // Without labels neither the name nor the values say anything.
    expect(dropped(variants, ['Quantity'])).toEqual([]);
    expect(dropped(variants, ['Antal'])).toEqual([]);
  });

  it('a variant without the option stays; one with a wordy value goes once a number exists', () => {
    const variants = [
      v('1', { Antal: '1 st' }),
      v('2', { Antal: '2 st' }),
      v('big', { Antal: 'Storpack' }),
      v('none', { Färg: 'Röd' }),
      v('odd', null),
    ];
    expect(dropped(variants, ['Antal'])).toEqual(['2', 'big']);
  });

  it('several pack options are applied one after the other and always leave a variant', () => {
    const variants = [
      v('a', { Antal: '1 st', Pack: '2 st' }),
      v('b', { Antal: '1 st', Pack: '4 st' }),
      v('c', { Antal: '2 st', Pack: '1 st' }),
    ];
    // "Antal" leaves a and b; "Pack" among those leaves a.
    expect(dropped(variants, ['Antal', 'Pack'])).toEqual(['b', 'c']);
    expect(dropped([v('only', { Antal: '3 st' })], ['Antal'])).toEqual([]);
  });

  it('counts: the size of the returned set is the number of variants left out', () => {
    const variants = [
      v('1', { Antal: '1 st' }),
      v('2', { Antal: '2 st' }),
      v('3', { Antal: '3 st' }),
    ];
    expect(multiPackVariantIds(variants, ['Antal']).size).toBe(2);
  });
});
