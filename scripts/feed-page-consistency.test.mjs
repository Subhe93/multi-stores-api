// Tests of the pure parts of feed-page-consistency.mjs (no network).
//   node --test scripts/feed-page-consistency.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareItem,
  extractJsonLd,
  maskUrl,
  pageOffers,
  pageUrlOf,
  parseArgs,
  parseFeed,
  parseMoney,
  summarize,
} from './feed-page-consistency.mjs';

const SHIPPING =
  '<g:shipping><g:country>SE</g:country><g:service>Standardfrakt</g:service><g:price>49.00 SEK</g:price>' +
  '<g:min_handling_time>1</g:min_handling_time><g:max_handling_time>2</g:max_handling_time>' +
  '<g:min_transit_time>3</g:min_transit_time><g:max_transit_time>7</g:max_transit_time></g:shipping>';

const feedItem = (over = {}) => {
  const f = {
    id: 'v1',
    link: 'https://namez.se/products/skylt?variant=v1',
    price: '249.00 SEK',
    sale: '<g:sale_price>199.00 SEK</g:sale_price>',
    availability: 'in_stock',
    image: 'https://api.example.com/uploads/a%20b.webp',
    shipping: SHIPPING,
    ...over,
  };
  return (
    `<item><g:id>${f.id}</g:id><g:title>Skylt &amp; Co</g:title><g:link>${f.link.replace(/&/g, '&amp;')}</g:link>` +
    `<g:image_link>${f.image}</g:image_link><g:availability>${f.availability}</g:availability>` +
    `<g:price>${f.price}</g:price>${f.sale}<g:brand>Namez</g:brand>${f.shipping}</item>`
  );
};

const feedXml = (...items) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n<title>x</title>\n${items.join('\n')}\n</channel>\n</rss>\n`;

const shippingDetails = (over = {}) => [
  {
    '@type': 'OfferShippingDetails',
    shippingRate: { '@type': 'MonetaryAmount', value: 49, currency: 'SEK', ...over.rate },
    shippingDestination: { '@type': 'DefinedRegion', addressCountry: over.country ?? 'SE' },
    deliveryTime: {
      '@type': 'ShippingDeliveryTime',
      ...(over.noHandling ? {} : { handlingTime: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 2, unitCode: 'DAY' } }),
      transitTime: { '@type': 'QuantitativeValue', minValue: 3, maxValue: over.maxTransit ?? 7, unitCode: 'DAY' },
    },
  },
];

const groupPage = (variantOver = {}, shipOver = {}) => {
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'ProductGroup',
    image: ['https://namez.se/media/group.webp'],
    url: 'https://namez.se/products/skylt',
    hasVariant: [
      {
        '@type': 'Product',
        image: 'https://api.example.com/uploads/a%20b.webp',
        offers: {
          '@type': 'Offer',
          url: 'https://namez.se/products/skylt?variant=v1',
          price: '199.00',
          priceCurrency: 'SEK',
          availability: 'https://schema.org/InStock',
          shippingDetails: shippingDetails(shipOver),
          ...variantOver,
        },
      },
    ],
  };
  return `<html><head><script type="application/ld+json">${JSON.stringify({ '@type': 'BreadcrumbList' })}</script>` +
    `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script></head></html>`;
};

const singlePage = (offerOver = {}) =>
  `<script data-x="1" type='application/ld+json'>${JSON.stringify({
    '@graph': [
      {
        '@type': 'Product',
        image: ['https://namez.se/uploads/p.webp'],
        offers: {
          '@type': 'Offer',
          price: 100,
          priceCurrency: 'SEK',
          availability: 'https://schema.org/OutOfStock',
          shippingDetails: shippingDetails(),
          ...offerOver,
        },
      },
    ],
  })}</script>`;

const compare = (itemXml, html) => compareItem(parseFeed(feedXml(itemXml))[0], pageOffers(extractJsonLd(html)));

test('maskUrl never shows the token', () => {
  const token = 'Zx9_abcDEF0123456789abcdef';
  const masked = maskUrl(`https://api.example.com/api/feeds/namez-se/${token}/google.xml?market=se&key=${token}`);
  assert.equal(masked, 'https://api.example.com/api/feeds/namez-se/***/google.xml?market=se&key=***');
  assert.ok(!masked.includes(token));
  // A short token in the feeds position is masked too.
  assert.equal(maskUrl('https://a.b/api/feeds/shop/short/google.xml'), 'https://a.b/api/feeds/shop/***/google.xml');
  assert.equal(maskUrl('not a url'), '<invalid url>');
});

test('parseFeed reads item and shipping fields apart', () => {
  const [item] = parseFeed(feedXml(feedItem()));
  assert.deepEqual(item.price, { amount: 249, currency: 'SEK' });
  assert.deepEqual(item.sale_price, { amount: 199, currency: 'SEK' });
  assert.equal(item.availability, 'in_stock');
  assert.equal(item.link, 'https://namez.se/products/skylt?variant=v1');
  assert.deepEqual(item.shipping, [
    {
      country: 'SE',
      service: 'Standardfrakt',
      price: { amount: 49, currency: 'SEK' },
      min_handling_time: 1,
      max_handling_time: 2,
      min_transit_time: 3,
      max_transit_time: 7,
    },
  ]);
  // Label-only row: no price, no times.
  const [labelOnly] = parseFeed(
    feedXml(feedItem({ shipping: '<g:shipping><g:country>SE</g:country><g:service>Standard</g:service></g:shipping>' })),
  );
  assert.equal(labelOnly.shipping[0].price, null);
  assert.deepEqual(labelOnly.price, { amount: 249, currency: 'SEK' });
  assert.equal(parseMoney('49,00 SEK'), null);
});

test('pageUrlOf strips only the variant parameter', () => {
  assert.deepEqual(pageUrlOf('https://namez.se/products/skylt?variant=v1&utm=x'), {
    page: 'https://namez.se/products/skylt?utm=x',
    variant: 'v1',
  });
  assert.deepEqual(pageUrlOf('https://namez.se/products/skylt'), { page: 'https://namez.se/products/skylt', variant: null });
});

test('a variant item that matches its page offer has no mismatch', () => {
  const out = compare(feedItem(), groupPage());
  assert.deepEqual(out, { mismatches: [], notes: [] });
});

test('price, currency, availability and image differences are reported', () => {
  const out = compare(
    feedItem({ availability: 'out_of_stock', image: 'https://api.example.com/uploads/other.webp' }),
    groupPage({ price: '189.00', priceCurrency: 'EUR' }),
  );
  assert.deepEqual(
    out.mismatches.map((m) => [m.field, m.feed, m.page]),
    [
      ['price', 199, 189],
      ['currency', 'SEK', 'EUR'],
      ['availability', 'out_of_stock', 'InStock'],
      ['image', 'https://api.example.com/uploads/other.webp', 'https://api.example.com/uploads/a%20b.webp'],
    ],
  );
});

test('without a sale price the regular price is compared; another image host is a note', () => {
  const out = compare(
    feedItem({ sale: '', price: '199.00 SEK', image: 'https://cdn.example.com/uploads/a b.webp' }),
    groupPage(),
  );
  assert.deepEqual(out.mismatches, []);
  assert.deepEqual(out.notes.map((n) => n.field), ['image']);
});

test('shipping price, days and country coverage are compared per country', () => {
  const dearer = compare(feedItem(), groupPage({}, { rate: { value: 59 }, maxTransit: 5, noHandling: true }));
  assert.deepEqual(
    dearer.mismatches.map((m) => [m.field, m.feed, m.page]),
    [
      ['shipping_price[SE]', 49, 59],
      ['max_transit_time[SE]', 7, 5],
      ['min_handling_time[SE]', 1, null],
      ['max_handling_time[SE]', 2, null],
    ],
  );
  const otherCountry = compare(feedItem(), groupPage({}, { country: 'NO' }));
  assert.deepEqual(otherCountry.mismatches.map((m) => m.field), ['shipping[SE]', 'shipping[NO]']);
  // A label-only feed row says nothing about the cost: the page rate is unmatched.
  const labelOnly = compare(
    feedItem({ shipping: '<g:shipping><g:country>SE</g:country><g:service>Standard</g:service></g:shipping>' }),
    groupPage(),
  );
  assert.deepEqual(labelOnly.mismatches.map((m) => m.field), ['shipping[SE]']);
  // Neither side publishes shipping: consistent.
  const none = compare(feedItem({ shipping: '' }), groupPage({ shippingDetails: undefined }));
  assert.deepEqual(none.mismatches, []);
});

test('a product item is compared with the single Product offer (@graph, single quotes)', () => {
  const item = feedItem({ id: 'p1', link: 'https://namez.se/products/enkel', price: '100.00 SEK', sale: '', availability: 'out_of_stock', image: 'https://namez.se/uploads/p.webp' });
  assert.deepEqual(compare(item, singlePage()), { mismatches: [], notes: [] });
  assert.deepEqual(
    compare(item, singlePage({ price: 120 })).mismatches.map((m) => m.field),
    ['price'],
  );
});

test('missing structured data or variant offer is a mismatch; a product item on a variant page is a note', () => {
  assert.deepEqual(compare(feedItem(), '<html></html>').mismatches.map((m) => m.field), ['structured_data']);
  assert.deepEqual(
    compare(feedItem({ id: 'v9', link: 'https://namez.se/products/skylt?variant=v9' }), groupPage()).mismatches.map((m) => m.field),
    ['offer'],
  );
  const productItem = compare(
    feedItem({ id: 'p1', link: 'https://namez.se/products/skylt', image: 'https://namez.se/media/group.webp' }),
    groupPage(),
  );
  assert.deepEqual(productItem.mismatches, []);
  assert.deepEqual(productItem.notes.map((n) => n.field), ['price']);
});

test('summarize counts by field without the country suffix', () => {
  const summary = summarize([
    compare(feedItem(), groupPage({}, { rate: { value: 59 } })),
    compare(feedItem(), groupPage()),
  ]);
  assert.deepEqual(summary, { items: 2, items_with_mismatch: 1, by_field: { shipping_price: 1 }, notes: {} });
});

test('parseArgs validates the URL and clamps the concurrency', () => {
  assert.deepEqual(parseArgs(['https://a.b/feed.xml', '--concurrency', '9', '--limit', '5', '--json']), {
    feedUrl: 'https://a.b/feed.xml',
    limit: 5,
    concurrency: 4,
    delay: 300,
    show: 50,
    json: true,
  });
  assert.throws(() => parseArgs([]));
  assert.throws(() => parseArgs(['ftp://a.b/feed.xml']));
  assert.throws(() => parseArgs(['https://a.b/x', '--nope']));
});

test('a feed country beyond the 10 countries a page lists is a note, not a mismatch', () => {
  const codes = ['SE', 'NO', 'DK', 'FI', 'DE', 'FR', 'NL', 'BE', 'AT', 'ES'];
  const row = (country) =>
    `<g:shipping><g:country>${country}</g:country><g:service>Standard</g:service><g:price>49.00 SEK</g:price>` +
    '<g:min_handling_time>1</g:min_handling_time><g:max_handling_time>2</g:max_handling_time>' +
    '<g:min_transit_time>3</g:min_transit_time><g:max_transit_time>7</g:max_transit_time></g:shipping>';
  const out = compare(
    feedItem({ shipping: [...codes, 'IT'].map(row).join('') }),
    groupPage({ shippingDetails: codes.flatMap((country) => shippingDetails({ country })) }),
  );
  assert.deepEqual(out.mismatches, []);
  assert.deepEqual(out.notes.map((n) => n.field), ['shipping']);
});
