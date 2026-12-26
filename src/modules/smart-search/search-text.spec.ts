import {
  bodyTokens,
  fold,
  languageOf,
  lowerSurface,
  normaliseCode,
  planQuery,
  QUERY_MAX_CHARS,
  QUERY_MAX_TOKENS,
  stripHtml,
  surfaceWords,
  tokenise,
  uniqueTokens,
  STRIP_HTML_MAX_INPUT,
} from './search-text';

describe('fold', () => {
  it('Swedish: å ä ö and case do not matter', () => {
    expect(fold('Tröja')).toBe('troja');
    expect(fold('FÄRG')).toBe('farg');
    expect(fold('Blåbär på Åland')).toBe('blabar pa aland');
    expect(fold('troja')).toBe(fold('TRÖJA'));
  });

  it('German: umlauts fold to the base vowel and ß to ss', () => {
    expect(fold('Größe')).toBe('grosse');
    expect(fold('Mütze')).toBe('mutze');
    expect(fold('STRASSE')).toBe(fold('Straße'));
    expect(fold('Becher')).toBe('becher');
  });

  it('Turkish: dotted and dotless i, ş ğ ç ö ü', () => {
    expect(fold('IŞIK')).toBe('isik');
    expect(fold('ışık')).toBe('isik');
    expect(fold('İstanbul')).toBe('istanbul');
    expect(fold('Çanta')).toBe('canta');
    expect(fold('Gömlek')).toBe('gomlek');
    expect(fold('yağmurluk')).toBe('yagmurluk');
  });

  it('Arabic: tashkeel, tatweel, alef / ya / ta marbuta forms, digits', () => {
    // With and without diacritics.
    expect(fold('كُوبٌ')).toBe(fold('كوب'));
    // Tatweel.
    expect(fold('كـــوب')).toBe(fold('كوب'));
    // Alef forms.
    expect(fold('أحمر')).toBe(fold('احمر'));
    expect(fold('إطار')).toBe(fold('اطار'));
    expect(fold('آلة')).toBe(fold('اله'));
    // Alef maksura and ta marbuta.
    expect(fold('هدى')).toBe(fold('هدي'));
    expect(fold('هدية')).toBe(fold('هديه'));
    // Hamza carriers.
    expect(fold('مؤمن')).toBe(fold('مومن'));
    expect(fold('دافئ')).toBe(fold('دافي'));
    // Arabic-Indic digits.
    expect(fold('٢٠٢٦')).toBe('2026');
    expect(fold('۱۲۳')).toBe('123');
  });

  it('French and other Latin marks', () => {
    expect(fold('Éléphant à crème brûlée')).toBe('elephant a creme brulee');
    expect(fold('Œuvre')).toBe('oeuvre');
    expect(fold('Smørrebrød')).toBe('smorrebrod');
  });

  it('empty input', () => {
    expect(fold('')).toBe('');
  });
});

describe('tokenise', () => {
  it('splits on everything that is not a letter or digit and drops one-letter pieces', () => {
    expect(tokenise('Kaffe-mugg, 33cl (svart)!')).toEqual([
      'kaffe',
      'mugg',
      '33cl',
      'svart',
    ]);
    expect(tokenise('T-shirt')).toEqual(['shirt']);
    expect(tokenise(null)).toEqual([]);
    expect(tokenise('  ')).toEqual([]);
  });

  it('keeps order and duplicates; uniqueTokens removes them and caps', () => {
    expect(tokenise('mugg Mugg MUGG')).toEqual(['mugg', 'mugg', 'mugg']);
    expect(uniqueTokens(['b', 'a', 'b', 'c'], 2)).toEqual(['b', 'a']);
  });

  it('drops the Arabic article when a word is left', () => {
    expect(tokenise('الكوب الأحمر')).toEqual(tokenise('كوب أحمر'));
    // Too short to be article + word.
    expect(tokenise('الى')).toEqual([fold('الى')]);
  });

  it('drops over-long runs', () => {
    expect(tokenise('a'.repeat(41))).toEqual([]);
    expect(tokenise('a'.repeat(40))).toHaveLength(1);
  });
});

describe('normaliseCode', () => {
  it('keeps letters and digits only', () => {
    expect(normaliseCode('AB-123/x')).toBe('ab123x');
    expect(normaliseCode(' 7 350 0012 3456 7 ')).toBe('7350001234567');
  });

  it('rejects what is too short or too long to be a code', () => {
    expect(normaliseCode('a1')).toBeNull();
    expect(normaliseCode('')).toBeNull();
    expect(normaliseCode(null)).toBeNull();
    expect(normaliseCode('x'.repeat(65))).toBeNull();
  });
});

describe('stripHtml', () => {
  it('removes tags, scripts, styles and comments and decodes entities', () => {
    const html =
      '<p>Vit <strong>mugg</strong>&nbsp;i porslin</p><!-- hidden word -->' +
      '<script>var secret = "skript";</script><style>.x{color:red}</style>' +
      '<ul><li>Tv&aring; f&auml;rger</li><li>R&#246;d &amp; bl&#xE5;</li></ul>';
    const text = stripHtml(html);
    expect(text).toBe('Vit mugg i porslin Två färger Röd & blå');
    expect(text).not.toMatch(/hidden|skript|color/);
  });

  it('tags never glue two words together', () => {
    expect(tokenise(stripHtml('<p>svart</p><p>mugg</p>'))).toEqual([
      'svart',
      'mugg',
    ]);
  });

  it('empty and unknown input', () => {
    expect(stripHtml(null)).toBe('');
    expect(stripHtml('a &unknown; b')).toBe('a b');
  });

  it('unclosed comments, scripts and tags fall back to plain tag removal', () => {
    expect(stripHtml('a <!-- b <i>c</i> d')).toBe('a c d');
    expect(stripHtml('a <script>b</p> c')).toBe('a b c');
    expect(stripHtml('a <STYLE x="1">b</style > c <scripted>d')).toBe('a c d');
    expect(stripHtml('1 < 2 and no closer')).toBe('1 < 2 and no closer');
    expect(stripHtml('x <b>y</b> < z')).toBe('x y < z');
  });

  it('is linear: 100,000 unclosed openers do not stall the process', () => {
    const cases = [
      '<'.repeat(100_000),
      '<!--'.repeat(100_000),
      '<script>'.repeat(100_000),
      '<style '.repeat(100_000),
      '<a '.repeat(100_000),
      '</script '.repeat(50_000) + '<script>'.repeat(50_000),
      '&'.repeat(100_000),
      '&amp'.repeat(100_000),
    ];
    const started = process.hrtime.bigint();
    for (const html of cases) stripHtml(html);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    // The quadratic version needed several seconds for the first case alone.
    expect(ms).toBeLessThan(1000);
  });

  it('cuts the input to STRIP_HTML_MAX_INPUT', () => {
    const html = 'ord '.repeat(STRIP_HTML_MAX_INPUT / 4) + '<p>svans</p>';
    const text = stripHtml(html);
    expect(text.length).toBeLessThanOrEqual(STRIP_HTML_MAX_INPUT);
    expect(text).not.toContain('svans');
  });
});

describe('stop words and noise words', () => {
  it('body tokens drop the stop words of the document language only', () => {
    expect(bodyTokens('En mugg för kaffe och te', 'sv')).toEqual([
      'mugg',
      'kaffe',
      'te',
    ]);
    // "die" is a German article and an English word.
    expect(bodyTokens('die cast', 'en')).toEqual(['die', 'cast']);
    expect(bodyTokens('die Tasse', 'de')).toEqual(['tasse']);
  });

  it('languageOf reads the language of a locale parameter', () => {
    expect(languageOf('sv-SE')).toBe('sv');
    expect(languageOf(' AR ')).toBe('ar');
    expect(languageOf(undefined)).toBe('');
  });
});

describe('planQuery', () => {
  it('"present till barn" searches "barn"', () => {
    const plan = planQuery('present till barn', 'sv');
    expect(plan?.tokens).toEqual(['barn']);
    expect(plan?.dropped).toEqual(['present', 'till']);
    expect(plan?.folded).toBe('present till barn');
  });

  it('a query of noise words only keeps them', () => {
    expect(planQuery('present', 'sv')?.tokens).toEqual(['present']);
    expect(planQuery('till', 'sv')?.tokens).toEqual(['till']);
    expect(planQuery('هدية', 'ar')?.tokens).toEqual([fold('هدية')]);
  });

  it('stop words of another language are kept', () => {
    expect(planQuery('present till barn', 'en')?.tokens).toEqual([
      'till',
      'barn',
    ]);
  });

  it('folds, dedupes and keeps the typed order', () => {
    expect(planQuery('  Svart   MUGG svart ', 'sv')?.tokens).toEqual([
      'svart',
      'mugg',
    ]);
    expect(planQuery('Tröja', 'sv')?.tokens).toEqual(['troja']);
  });

  it('caps the text and the number of words', () => {
    const long = Array.from({ length: 30 }, (_, i) => `ord${i}`).join(' ');
    const plan = planQuery(long, 'sv');
    expect(plan?.tokens).toHaveLength(QUERY_MAX_TOKENS);
    const huge = planQuery('x'.repeat(30) + ' ' + 'mugg '.repeat(100), 'sv');
    expect(huge!.folded.length).toBeLessThanOrEqual(QUERY_MAX_CHARS);
  });

  it('gives every word the code spellings of its piece and of the whole text', () => {
    const dashed = planQuery('AB-123', 'sv');
    expect(dashed?.tokens).toEqual(['ab', '123']);
    expect(dashed?.codes).toEqual([['ab123'], ['ab123']]);
    const spaced = planQuery('ab 123', 'sv');
    expect(spaced?.codes).toEqual([['ab123'], ['123', 'ab123']]);
  });

  it('null for nothing searchable', () => {
    expect(planQuery('', 'sv')).toBeNull();
    expect(planQuery('   ', 'sv')).toBeNull();
    expect(planQuery('!!! ?', 'sv')).toBeNull();
    expect(planQuery(undefined, 'sv')).toBeNull();
    expect(planQuery(['mugg'], 'sv')).toBeNull();
  });
});

describe('surfaceWords / planQuery.surface (what the shopper is shown)', () => {
  it('pairs every written word with its token, spelling kept', () => {
    expect(surfaceWords('Röd Tröja, 2-pack')).toEqual([
      { token: 'rod', surface: 'Röd' },
      { token: 'troja', surface: 'Tröja' },
      { token: 'pack', surface: 'pack' },
    ]);
    // An accent typed as a combining mark stays on its letter (NFC).
    expect(surfaceWords('tro\u0308ja')).toEqual([
      { token: 'troja', surface: 'tröja' },
    ]);
  });

  it('keeps Arabic letter forms, tashkeel and the article; drops the tatweel', () => {
    expect(surfaceWords('قهوة الكوب')).toEqual([
      { token: fold('قهوة'), surface: 'قهوة' },
      { token: 'كوب', surface: 'الكوب' },
    ]);
    expect(surfaceWords('كـــوب')).toEqual([{ token: 'كوب', surface: 'كوب' }]);
  });

  it('lowerSurface lowers without losing letters', () => {
    expect(lowerSurface('TRÖJA')).toBe('tröja');
    expect(lowerSurface('İstanbul')).toBe('istanbul');
    expect(lowerSurface('قهوة')).toBe('قهوة');
  });

  it('planQuery gives each token the form that was typed', () => {
    const plan = planQuery('  Röd   TRÖJJA röd ', 'sv');
    expect(plan?.tokens).toEqual(['rod', 'trojja']);
    expect(plan?.surface).toEqual(['Röd', 'TRÖJJA']);
    const arabic = planQuery('قهوة الكوبب', 'ar');
    expect(arabic?.tokens).toEqual([fold('قهوة'), 'كوبب']);
    expect(arabic?.surface).toEqual(['قهوة', 'الكوبب']);
  });

  it('surface follows the kept tokens (stop and noise words dropped)', () => {
    const plan = planQuery('Present till Bärn', 'sv');
    expect(plan?.tokens).toEqual(['barn']);
    expect(plan?.surface).toEqual(['Bärn']);
    const dashed = planQuery('T-Shirt AB-123', 'sv');
    expect(dashed?.surface).toEqual(['Shirt', 'AB', '123']);
  });
});
