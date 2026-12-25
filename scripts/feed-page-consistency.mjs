/**
 * READ-ONLY consistency check between a store's Google product feed and the
 * product pages it links to. Fetches the feed, then each item's page, and
 * compares what Google reads in both places: price + currency, availability,
 * image, shipping price and delivery days (feed `g:shipping` vs the page's
 * Product JSON-LD `shippingDetails`).
 *
 * Safe against production: GET requests only, low concurrency with a pause
 * between requests, one request per distinct page (variants share a page),
 * no retries, no database, no dependencies (Node 22, global fetch).
 *
 * The feed URL carries a secret token: it is passed as an argument by the
 * operator and never printed back (only the host and a masked path are).
 *
 *   node scripts/feed-page-consistency.mjs <feedUrl> [options]
 *     --limit N          check at most N pages (default: all)
 *     --concurrency N    parallel page requests, 1-4 (default 2)
 *     --delay MS         pause after each page request (default 300)
 *     --show N           mismatches to print (default 50)
 *     --json             machine-readable output
 *
 * Exit code: 0 = consistent, 1 = mismatches found, 2 = usage / fetch error.
 */
import { pathToFileURL } from 'node:url';

const USER_AGENT = 'feed-page-consistency/1.0';
const REQUEST_TIMEOUT_MS = 20000;
// The product page publishes shippingDetails for at most this many countries
// of a market (storefront shippingRateCountries).
const PAGE_MAX_SHIPPING_COUNTRIES = 10;

// ── Pure helpers (exported for the tests) ───────────────────────────────────

/** Host + path of a URL with every secret-looking part removed. */
export function maskUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '<invalid url>';
  }
  const segments = url.pathname.split('/');
  const feedsAt = segments.indexOf('feeds');
  const masked = segments.map((segment, i) => {
    // /feeds/<slug>/<token>/<file>: the token segment; and any other long
    // opaque segment, wherever it sits.
    if (feedsAt >= 0 && i === feedsAt + 2) return '***';
    return /^[A-Za-z0-9_-]{16,}$/.test(segment) ? '***' : segment;
  });
  const query = [...url.searchParams.keys()]
    .map((key) => (key === 'market' ? `market=${url.searchParams.get(key)}` : `${key}=***`))
    .join('&');
  return `${url.origin}${masked.join('/')}${query ? `?${query}` : ''}`;
}

export function decodeXml(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function tagValues(xml, name) {
  const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g');
  return [...xml.matchAll(re)].map((m) => decodeXml(m[1].trim()));
}

function tagValue(xml, name) {
  return tagValues(xml, name)[0] ?? null;
}

/** "49.00 SEK" -> { amount: 49, currency: 'SEK' }; null when malformed. */
export function parseMoney(text) {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s+([A-Za-z]{3})\s*$/.exec(text ?? '');
  return m ? { amount: Number(m[1]), currency: m[2].toUpperCase() } : null;
}

function intOrNull(text) {
  return text != null && /^\d+$/.test(text) ? Number(text) : null;
}

/** Items of a Google Merchant RSS feed (the flat form this API writes). */
export function parseFeed(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const body = m[1];
    const shipping = [...body.matchAll(/<g:shipping>([\s\S]*?)<\/g:shipping>/g)].map((s) => ({
      country: (tagValue(s[1], 'g:country') ?? '').toUpperCase(),
      service: tagValue(s[1], 'g:service'),
      price: parseMoney(tagValue(s[1], 'g:price')),
      min_handling_time: intOrNull(tagValue(s[1], 'g:min_handling_time')),
      max_handling_time: intOrNull(tagValue(s[1], 'g:max_handling_time')),
      min_transit_time: intOrNull(tagValue(s[1], 'g:min_transit_time')),
      max_transit_time: intOrNull(tagValue(s[1], 'g:max_transit_time')),
    }));
    // Item-level tags only: g:price also exists inside g:shipping.
    const own = body.replace(/<g:shipping>[\s\S]*?<\/g:shipping>/g, '');
    items.push({
      id: tagValue(own, 'g:id'),
      link: tagValue(own, 'g:link'),
      price: parseMoney(tagValue(own, 'g:price')),
      sale_price: parseMoney(tagValue(own, 'g:sale_price')),
      availability: tagValue(own, 'g:availability'),
      image_link: tagValue(own, 'g:image_link'),
      shipping,
    });
  }
  return items;
}

/** The page an item lives on: its link without the ?variant= parameter. */
export function pageUrlOf(link) {
  const url = new URL(link);
  const variant = url.searchParams.get('variant');
  url.searchParams.delete('variant');
  url.hash = '';
  return { page: url.toString(), variant };
}

/** Every JSON-LD node of an HTML document (arrays and @graph flattened). */
export function extractJsonLd(html) {
  const nodes = [];
  const re = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    let parsed;
    try {
      parsed = JSON.parse(m[1]);
    } catch {
      continue;
    }
    const push = (node) => {
      if (Array.isArray(node)) node.forEach(push);
      else if (node && typeof node === 'object') {
        if (Array.isArray(node['@graph'])) node['@graph'].forEach(push);
        else nodes.push(node);
      }
    };
    push(parsed);
  }
  return nodes;
}

function typesOf(node) {
  const t = node?.['@type'];
  return Array.isArray(t) ? t : t ? [t] : [];
}

function firstOf(value) {
  return Array.isArray(value) ? value[0] : value;
}

function imageOf(value) {
  const first = firstOf(value);
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object') return first.url ?? first.contentUrl ?? null;
  return null;
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function shippingOf(offer) {
  const list = offer?.shippingDetails;
  const rows = Array.isArray(list) ? list : list ? [list] : [];
  return rows.map((d) => ({
    country: String(firstOf(d?.shippingDestination)?.addressCountry ?? '').toUpperCase(),
    amount: numberOrNull(d?.shippingRate?.value),
    currency: d?.shippingRate?.currency ? String(d.shippingRate.currency).toUpperCase() : null,
    min_handling_time: numberOrNull(d?.deliveryTime?.handlingTime?.minValue),
    max_handling_time: numberOrNull(d?.deliveryTime?.handlingTime?.maxValue),
    min_transit_time: numberOrNull(d?.deliveryTime?.transitTime?.minValue),
    max_transit_time: numberOrNull(d?.deliveryTime?.transitTime?.maxValue),
  }));
}

function offerInfo(offer, image) {
  const availability = typeof offer?.availability === 'string' ? offer.availability : null;
  return {
    comparable_price: typesOf(offer).includes('Offer') || offer?.price != null,
    amount: numberOrNull(offer?.price),
    currency: offer?.priceCurrency ? String(offer.priceCurrency).toUpperCase() : null,
    availability: availability ? availability.replace(/^https?:\/\/schema\.org\//i, '') : null,
    image,
    shipping: shippingOf(offer),
  };
}

/**
 * What a product page publishes: the offer of every variant (by variant id,
 * from `ProductGroup.hasVariant[].offers.url`) and the single offer of a
 * product without variants. `found` is false when the page has no Product
 * structured data at all.
 */
export function pageOffers(nodes) {
  const out = { found: false, single: null, variants: new Map(), group: false };
  for (const node of nodes) {
    const types = typesOf(node);
    if (types.includes('ProductGroup')) {
      out.found = true;
      out.group = true;
      const groupImage = imageOf(node.image);
      for (const variant of Array.isArray(node.hasVariant) ? node.hasVariant : []) {
        const offer = firstOf(variant?.offers);
        if (!offer) continue;
        let id = null;
        try {
          id = new URL(offer.url).searchParams.get('variant');
        } catch {
          id = null;
        }
        const info = offerInfo(offer, imageOf(variant.image) ?? groupImage);
        if (id) out.variants.set(id, info);
        // Fallback for a product item of a variant product: the group has no
        // price of its own, shipping is the same on every variant.
        out.single ??= { ...info, comparable_price: false, image: groupImage ?? info.image };
      }
    } else if (types.includes('Product') && !out.found) {
      out.found = true;
      out.single = offerInfo(firstOf(node.offers), imageOf(node.image));
    }
  }
  return out;
}

function sameAmount(a, b) {
  return a != null && b != null && Math.abs(a - b) < 0.005;
}

/** Path of an image URL, for a comparison that ignores the serving host. */
function imagePath(url) {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
}

/**
 * Differences between one feed item and its page offer.
 * `mismatches` are real disagreements; `notes` are things worth a look that
 * are not a disagreement (another image host, nothing to compare against).
 */
export function compareItem(item, page) {
  const mismatches = [];
  const notes = [];
  const add = (field, feed, pageValue) => mismatches.push({ field, feed, page: pageValue });
  const { variant } = pageUrlOf(item.link);
  if (!page.found) {
    add('structured_data', 'item', 'no Product JSON-LD on the page');
    return { mismatches, notes };
  }
  const offer = variant ? page.variants.get(variant) : page.single;
  if (!offer) {
    add('offer', variant ? `variant ${variant}` : 'product', 'no matching offer on the page');
    return { mismatches, notes };
  }

  // Price: what the customer pays (sale_price when present).
  const feedPrice = item.sale_price ?? item.price;
  if (!offer.comparable_price) {
    notes.push({ field: 'price', note: 'page has no single price for this item (variant group)' });
  } else if (!feedPrice) {
    add('price', 'missing', `${offer.amount} ${offer.currency}`);
  } else {
    if (!sameAmount(feedPrice.amount, offer.amount)) add('price', feedPrice.amount, offer.amount);
    if (feedPrice.currency !== offer.currency) add('currency', feedPrice.currency, offer.currency);
  }

  // Availability.
  const feedAvailability = { in_stock: 'InStock', out_of_stock: 'OutOfStock' }[item.availability] ?? item.availability;
  if (offer.comparable_price && feedAvailability !== offer.availability) {
    add('availability', item.availability, offer.availability);
  }

  // Image: same file; the host may differ (media origin vs storefront).
  if (item.image_link || offer.image) {
    if (!item.image_link || !offer.image) {
      add('image', item.image_link ?? 'missing', offer.image ?? 'missing');
    } else if (item.image_link !== offer.image) {
      if (imagePath(item.image_link) !== imagePath(offer.image)) {
        add('image', item.image_link, offer.image);
      } else {
        notes.push({ field: 'image', note: 'same image path on another host or with other parameters' });
      }
    }
  }

  // Shipping: only feed rows with a price say anything about the cost.
  const priced = item.shipping.filter((s) => s.price);
  for (const row of priced) {
    const onPage = offer.shipping.find((s) => s.country === row.country);
    if (!onPage) {
      // The page lists at most PAGE_MAX_SHIPPING_COUNTRIES destinations of
      // a multi-country market; the feed lists them all. A country beyond
      // that cap has nothing to be compared against.
      if (offer.shipping.length >= PAGE_MAX_SHIPPING_COUNTRIES) {
        notes.push({ field: 'shipping', note: `${row.country}: beyond the countries the page lists` });
      } else {
        add(`shipping[${row.country}]`, `${row.price.amount} ${row.price.currency}`, 'no shippingDetails for this country');
      }
      continue;
    }
    if (!sameAmount(row.price.amount, onPage.amount)) {
      add(`shipping_price[${row.country}]`, row.price.amount, onPage.amount);
    }
    if (row.price.currency !== onPage.currency) {
      add(`shipping_currency[${row.country}]`, row.price.currency, onPage.currency);
    }
    for (const key of ['min_transit_time', 'max_transit_time', 'min_handling_time', 'max_handling_time']) {
      if (row[key] !== onPage[key]) add(`${key}[${row.country}]`, row[key], onPage[key]);
    }
  }
  for (const onPage of offer.shipping) {
    if (!priced.some((s) => s.country === onPage.country)) {
      add(`shipping[${onPage.country}]`, 'no priced g:shipping for this country', `${onPage.amount} ${onPage.currency}`);
    }
  }
  return { mismatches, notes };
}

/** Totals of a run, by mismatch field (the [country] suffix is dropped). */
export function summarize(results) {
  const byField = {};
  const noteCounts = {};
  let itemsWithMismatch = 0;
  for (const r of results) {
    if (r.mismatches.length) itemsWithMismatch++;
    for (const m of r.mismatches) {
      const key = m.field.replace(/\[.*\]$/, '');
      byField[key] = (byField[key] ?? 0) + 1;
    }
    for (const n of r.notes) noteCounts[n.field] = (noteCounts[n.field] ?? 0) + 1;
  }
  return { items: results.length, items_with_mismatch: itemsWithMismatch, by_field: byField, notes: noteCounts };
}

export function parseArgs(argv) {
  const opts = { feedUrl: null, limit: null, concurrency: 2, delay: 300, show: 50, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const num = () => {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error(`${arg} needs a whole number`);
      return n;
    };
    if (arg === '--json') opts.json = true;
    else if (arg === '--limit') opts.limit = num();
    else if (arg === '--concurrency') opts.concurrency = Math.min(4, Math.max(1, num()));
    else if (arg === '--delay') opts.delay = num();
    else if (arg === '--show') opts.show = num();
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`);
    else if (!opts.feedUrl) opts.feedUrl = arg;
    else throw new Error('Only one feed URL is expected');
  }
  if (!opts.feedUrl || !/^https?:\/\//i.test(opts.feedUrl)) {
    throw new Error('A feed URL (http/https) is required');
  }
  return opts;
}

// ── Network (GET only) ──────────────────────────────────────────────────────

async function get(url, accept) {
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    headers: { 'User-Agent': USER_AGENT, Accept: accept },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: res.status, finalUrl: res.url, text: res.ok ? await res.text() : '' };
}

/** Error text without the URL (a feed URL holds the token). */
function failureOf(err) {
  return err?.cause?.code ?? err?.name ?? 'request failed';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\nUsage: node scripts/feed-page-consistency.mjs <feedUrl> [--limit N] [--concurrency 1-4] [--delay MS] [--show N] [--json]`);
    return 2;
  }
  const log = opts.json ? () => {} : (line) => console.log(line);
  log(`Feed: ${maskUrl(opts.feedUrl)}`);

  let feed;
  try {
    feed = await get(opts.feedUrl, 'application/rss+xml, application/xml');
  } catch (err) {
    console.error(`Feed request failed: ${failureOf(err)}`);
    return 2;
  }
  if (feed.status !== 200) {
    console.error(`Feed request answered HTTP ${feed.status}`);
    return 2;
  }
  const items = parseFeed(feed.text).filter((i) => i.id && i.link && /^https?:\/\//i.test(i.link));
  const byPage = new Map();
  for (const item of items) {
    const { page } = pageUrlOf(item.link);
    if (!byPage.has(page)) byPage.set(page, []);
    byPage.get(page).push(item);
  }
  const pages = [...byPage.keys()].slice(0, opts.limit ?? undefined);
  log(`Items: ${items.length}, distinct pages: ${byPage.size}, checking ${pages.length} (concurrency ${opts.concurrency}, ${opts.delay} ms pause)`);

  const results = [];
  const pageErrors = [];
  let redirected = 0;
  let next = 0;
  const worker = async () => {
    while (next < pages.length) {
      const page = pages[next++];
      try {
        const res = await get(page, 'text/html');
        if (res.status !== 200) {
          pageErrors.push({ page, error: `HTTP ${res.status}` });
        } else {
          if (res.finalUrl && res.finalUrl !== page) redirected++;
          const offers = pageOffers(extractJsonLd(res.text));
          for (const item of byPage.get(page)) {
            results.push({ id: item.id, link: item.link, ...compareItem(item, offers) });
          }
        }
      } catch (err) {
        pageErrors.push({ page, error: failureOf(err) });
      }
      await sleep(opts.delay);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));

  const summary = { ...summarize(results), pages_checked: pages.length, pages_failed: pageErrors.length, pages_redirected: redirected };
  const failed = summary.items_with_mismatch > 0 || pageErrors.length > 0;
  if (opts.json) {
    console.log(JSON.stringify({ feed: maskUrl(opts.feedUrl), summary, page_errors: pageErrors, results: results.filter((r) => r.mismatches.length) }, null, 2));
    return failed ? 1 : 0;
  }
  log('');
  log(`Items compared:        ${summary.items}`);
  log(`Items with mismatches: ${summary.items_with_mismatch}`);
  log(`Pages failed:          ${summary.pages_failed}`);
  log(`Pages redirected:      ${summary.pages_redirected}`);
  for (const [field, count] of Object.entries(summary.by_field)) log(`  mismatch ${field}: ${count}`);
  for (const [field, count] of Object.entries(summary.notes)) log(`  note ${field}: ${count}`);
  let shown = 0;
  for (const r of results) {
    for (const m of r.mismatches) {
      if (shown++ >= opts.show) break;
      log(`- ${r.id} ${m.field}: feed=${JSON.stringify(m.feed)} page=${JSON.stringify(m.page)}  (${r.link})`);
    }
  }
  const total = results.reduce((n, r) => n + r.mismatches.length, 0);
  if (total > opts.show) log(`... ${total - opts.show} more (use --show N or --json)`);
  for (const e of pageErrors.slice(0, 20)) log(`! ${e.page}: ${e.error}`);
  log(failed ? '\nRESULT: differences found' : '\nRESULT: feed and pages agree');
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`Unexpected failure: ${failureOf(err)}`);
      process.exitCode = 2;
    },
  );
}
