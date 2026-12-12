// M183: the two mails of the reviews app, bundled with the feature like the
// quote mails (catalog-quote/quote-mail.templates.ts): not NotificationTemplate
// events, so there is no seed / template-sync step and the owner cannot edit
// the wording in v1. Pure: input in, subject + HTML + plain text out.
//
// Texts are keyed by every platform email locale (PLATFORM_EMAIL_LOCALES,
// Kurdish Kurmanji included), so a missing language is a compile error. Every
// interpolated value is HTML-escaped; subjects are one line, at most 150
// characters. Arabic renders right-to-left.
import { emailButton, esc, layoutEmail } from '../mail/templates';

export const REVIEW_MAIL_LOCALES = [
  'en',
  'ar',
  'tr',
  'de',
  'fr',
  'sv',
  'ku',
] as const;
export type ReviewMailLocale = (typeof REVIEW_MAIL_LOCALES)[number];

/** EmailLog events of the two mails. */
export const REVIEW_REQUEST_EVENT = 'review_request';
export const REVIEW_PENDING_OWNER_EVENT = 'review_pending_owner';

const SUBJECT_MAX = 150;
/** Characters of a review body quoted in the owner mail. */
export const OWNER_MAIL_EXCERPT = 140;

/** The mail language of a raw locale (`sv-SE` -> `sv`), English otherwise. */
export function reviewMailLocaleOf(
  raw: string | null | undefined,
): ReviewMailLocale {
  const lang = (raw ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return (REVIEW_MAIL_LOCALES as readonly string[]).includes(lang)
    ? (lang as ReviewMailLocale)
    : 'en';
}

export interface ReviewRequestPhrases {
  subject: string;
  title: string;
  intro: string;
  button: string;
  note: string;
  ignore: string;
}

export interface ReviewOwnerPhrases {
  subject: string;
  title: string;
  intro: string;
  item: string;
  button: string;
  note: string;
}

export const REVIEW_REQUEST_TEXT: Record<
  ReviewMailLocale,
  ReviewRequestPhrases
> = {
  en: {
    subject: 'How do you like your order from {store}?',
    title: 'Tell us what you think',
    intro:
      'Thank you for your order {order}. Would you share your experience with the products below? Your review helps other customers.',
    button: 'Write a review',
    note: 'These links are personal and valid until {date}. Your review is shown with the name you choose, never with your email address.',
    ignore: 'If you do not want to write a review, simply ignore this email.',
  },
  ar: {
    subject: 'ما رأيك في طلبك من {store}؟',
    title: 'أخبرنا برأيك',
    intro:
      'شكراً لطلبك {order}. هل تشاركنا تجربتك مع المنتجات أدناه؟ مراجعتك تساعد العملاء الآخرين.',
    button: 'اكتب مراجعة',
    note: 'هذه الروابط شخصية وصالحة حتى {date}. تظهر مراجعتك بالاسم الذي تختاره، ولا يظهر بريدك الإلكتروني أبداً.',
    ignore: 'إذا كنت لا ترغب في كتابة مراجعة، فتجاهل هذا البريد ببساطة.',
  },
  tr: {
    subject: '{store} siparişinizi nasıl buldunuz?',
    title: 'Düşüncelerinizi bizimle paylaşın',
    intro:
      '{order} numaralı siparişiniz için teşekkür ederiz. Aşağıdaki ürünlerle ilgili deneyiminizi paylaşır mısınız? Yorumunuz diğer müşterilere yardımcı olur.',
    button: 'Yorum yaz',
    note: 'Bu bağlantılar size özeldir ve {date} tarihine kadar geçerlidir. Yorumunuz seçtiğiniz adla gösterilir, e-posta adresinizle asla gösterilmez.',
    ignore: 'Yorum yazmak istemiyorsanız bu e-postayı dikkate almayın.',
  },
  de: {
    subject: 'Wie gefällt Ihnen Ihre Bestellung bei {store}?',
    title: 'Sagen Sie uns Ihre Meinung',
    intro:
      'Vielen Dank für Ihre Bestellung {order}. Möchten Sie Ihre Erfahrungen mit den folgenden Produkten teilen? Ihre Bewertung hilft anderen Kundinnen und Kunden.',
    button: 'Bewertung schreiben',
    note: 'Diese Links sind persönlich und gültig bis {date}. Ihre Bewertung wird mit dem Namen angezeigt, den Sie wählen, niemals mit Ihrer E-Mail-Adresse.',
    ignore:
      'Wenn Sie keine Bewertung schreiben möchten, ignorieren Sie diese E-Mail einfach.',
  },
  fr: {
    subject: 'Que pensez-vous de votre commande chez {store} ?',
    title: 'Donnez-nous votre avis',
    intro:
      'Merci pour votre commande {order}. Voulez-vous partager votre expérience avec les produits ci-dessous ? Votre avis aide les autres clients.',
    button: 'Rédiger un avis',
    note: "Ces liens sont personnels et valables jusqu'au {date}. Votre avis est affiché avec le nom que vous choisissez, jamais avec votre adresse e-mail.",
    ignore:
      "Si vous ne souhaitez pas rédiger d'avis, ignorez simplement cet e-mail.",
  },
  sv: {
    subject: 'Vad tycker du om din beställning från {store}?',
    title: 'Berätta vad du tycker',
    intro:
      'Tack för din beställning {order}. Vill du dela med dig av din upplevelse av produkterna nedan? Din recension hjälper andra kunder.',
    button: 'Skriv en recension',
    note: 'Länkarna är personliga och gäller till och med {date}. Din recension visas med det namn du väljer, aldrig med din e-postadress.',
    ignore:
      'Om du inte vill skriva en recension kan du bortse från det här mejlet.',
  },
  ku: {
    subject: 'Siparîşa we ya ji {store} çawa bû?',
    title: 'Ji me re bibêjin hûn çi difikirin',
    intro:
      'Spas ji bo siparîşa we {order}. Hûn dixwazin ezmûna xwe ya bi berhemên jêrîn re parve bikin? Nirxandina we alîkariya kirîarên din dike.',
    button: 'Nirxandinekê binivîsin',
    note: 'Ev girêdan taybet in û heta {date} derbasdar in. Nirxandina we bi wî navî tê nîşandan ku hûn hilbijêrin, qet bi navnîşana e-nameya we re nayê nîşandan.',
    ignore:
      'Heke hûn naxwazin nirxandinekê binivîsin, tenê vê e-nameyê paşguh bikin.',
  },
};

export const REVIEW_OWNER_TEXT: Record<ReviewMailLocale, ReviewOwnerPhrases> = {
  en: {
    subject: 'Reviews waiting for your approval ({count}) – {store}',
    title: 'New reviews to approve',
    intro:
      'New reviews were written in {store} since the last email: {count}. Waiting for approval in total: {pending}.',
    item: '{stars} {product} — {name}',
    button: 'Open reviews',
    note: 'You get at most one of these emails per hour. You can turn them off under Reviews > Settings.',
  },
  ar: {
    subject: 'مراجعات بانتظار موافقتك ({count}) – {store}',
    title: 'مراجعات جديدة بانتظار الموافقة',
    intro:
      'مراجعات جديدة كُتبت في {store} منذ آخر بريد: {count}. إجمالي ما ينتظر الموافقة: {pending}.',
    item: '{stars} {product} — {name}',
    button: 'فتح المراجعات',
    note: 'يصلك هذا البريد مرة واحدة في الساعة على الأكثر. يمكنك إيقافه من المراجعات > الإعدادات.',
  },
  tr: {
    subject: 'Onayınızı bekleyen değerlendirmeler ({count}) – {store}',
    title: 'Onaylanacak yeni değerlendirmeler',
    intro:
      'Son e-postadan bu yana {store} mağazasında yazılan yeni değerlendirmeler: {count}. Onay bekleyenlerin toplamı: {pending}.',
    item: '{stars} {product} — {name}',
    button: 'Değerlendirmeleri aç',
    note: 'Bu e-postalardan saatte en fazla bir tane alırsınız. Değerlendirmeler > Ayarlar bölümünden kapatabilirsiniz.',
  },
  de: {
    subject: 'Bewertungen warten auf Ihre Freigabe ({count}) – {store}',
    title: 'Neue Bewertungen zur Freigabe',
    intro:
      'Neue Bewertungen in {store} seit der letzten E-Mail: {count}. Insgesamt warten auf Freigabe: {pending}.',
    item: '{stars} {product} — {name}',
    button: 'Bewertungen öffnen',
    note: 'Sie erhalten höchstens eine dieser E-Mails pro Stunde. Sie können sie unter Bewertungen > Einstellungen abschalten.',
  },
  fr: {
    subject: 'Avis en attente de votre validation ({count}) – {store}',
    title: 'Nouveaux avis à valider',
    intro:
      'Nouveaux avis rédigés sur {store} depuis le dernier e-mail : {count}. Total en attente de validation : {pending}.',
    item: '{stars} {product} — {name}',
    button: 'Ouvrir les avis',
    note: 'Vous recevez au maximum un de ces e-mails par heure. Vous pouvez les désactiver dans Avis > Paramètres.',
  },
  sv: {
    subject: 'Recensioner väntar på ditt godkännande ({count}) – {store}',
    title: 'Nya recensioner att godkänna',
    intro:
      'Nya recensioner i {store} sedan förra mejlet: {count}. Väntar på godkännande totalt: {pending}.',
    item: '{stars} {product} — {name}',
    button: 'Öppna recensioner',
    note: 'Du får högst ett sådant mejl per timme. Du kan stänga av dem under Recensioner > Inställningar.',
  },
  ku: {
    subject: 'Nirxandin li benda pejirandina we ne ({count}) – {store}',
    title: 'Nirxandinên nû ji bo pejirandinê',
    intro:
      'Ji e-nameya dawî ve li {store} nirxandinên nû hatin nivîsandin: {count}. Bi giştî li benda pejirandinê: {pending}.',
    item: '{stars} {product} — {name}',
    button: 'Nirxandinan veke',
    note: 'Hûn herî zêde saetê carekê yek ji van e-nameyan distînin. Hûn dikarin wan di bin Nirxandin > Mîheng (Reviews > Settings) de neçalak bikin.',
  },
};

export interface BuiltReviewMail {
  subject: string;
  html: string;
  text: string;
}

/** Replaces `{key}` placeholders (plain text; the caller escapes). */
function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in vars ? String(vars[key]) : match,
  );
}

/** One line, no control characters, at most 150 characters. */
export function cleanReviewSubject(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, SUBJECT_MAX)
  );
}

/** A long date in the mail language (UTC); the ISO date when Intl fails. */
export function formatReviewMailDate(
  value: string | Date,
  locale: ReviewMailLocale,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** `★` per rating point, `☆` for the rest of 5. */
export function reviewStars(rating: number): string {
  const n = Math.max(0, Math.min(5, Math.round(rating)));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

/** The first `max` code points of a text, with an ellipsis when cut. */
export function excerpt(text: string, max = OWNER_MAIL_EXCERPT): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > max
    ? `${chars.slice(0, max).join('')}…`
    : chars.join('');
}

const P = (text: string, extra = '') =>
  `<p style="font-size:14px;line-height:1.6;margin:0 0 16px;${extra}">${text}</p>`;
const SMALL = (text: string) =>
  `<p style="font-size:12px;line-height:1.5;color:#71717a;margin:0 0 12px;">${text}</p>`;

// -- Review request (to the buyer) -------------------------------------------

export interface ReviewRequestMailInput {
  locale: ReviewMailLocale;
  storeName: string;
  logoUrl?: string;
  orderNumber: string;
  /** One per product the buyer has not reviewed yet. */
  links: { title: string; url: string }[];
  /** Expiry of the links (the earliest one). */
  expiresAt: string | Date;
}

export function buildReviewRequestMail(
  input: ReviewRequestMailInput,
): BuiltReviewMail {
  const t = REVIEW_REQUEST_TEXT[input.locale] ?? REVIEW_REQUEST_TEXT.en;
  const vars = {
    store: input.storeName,
    order: input.orderNumber,
    date: formatReviewMailDate(input.expiresAt, input.locale),
  };
  const subject = cleanReviewSubject(fill(t.subject, vars));
  const products = input.links
    .map(
      (l) =>
        `<div style="border-top:1px solid #e4e4e7;padding:16px 0;">` +
        `<p style="font-size:14px;font-weight:600;margin:0 0 10px;">${esc(l.title)}</p>` +
        emailButton(t.button, l.url) +
        `</div>`,
    )
    .join('');
  const body =
    P(esc(fill(t.intro, vars))) +
    products +
    `<div style="border-top:1px solid #e4e4e7;padding-top:16px;">` +
    SMALL(esc(fill(t.note, vars))) +
    SMALL(esc(fill(t.ignore, vars))) +
    `</div>`;
  const html = layoutEmail(
    esc(t.title),
    body,
    { storeName: input.storeName, storeLogoUrl: input.logoUrl },
    input.locale === 'ar' ? 'rtl' : 'ltr',
  );
  const text = [
    t.title,
    '',
    fill(t.intro, vars),
    '',
    ...input.links.map((l) => `• ${l.title}: ${l.url}`),
    '',
    fill(t.note, vars),
    fill(t.ignore, vars),
  ].join('\n');
  return { subject, html, text };
}

// -- New reviews waiting (to the owner) --------------------------------------

export interface ReviewOwnerMailItem {
  rating: number;
  product: string;
  name: string;
  /** Start of the review text (already cut). */
  excerpt: string;
}

export interface ReviewOwnerMailInput {
  locale: ReviewMailLocale;
  storeName: string;
  logoUrl?: string;
  /** New PENDING reviews since the last mail. */
  count: number;
  /** PENDING reviews in total. */
  pending: number;
  /** Up to 5 newest of the new ones. */
  items: ReviewOwnerMailItem[];
  /** Dashboard moderation page. */
  url: string;
}

export function buildReviewOwnerMail(
  input: ReviewOwnerMailInput,
): BuiltReviewMail {
  const t = REVIEW_OWNER_TEXT[input.locale] ?? REVIEW_OWNER_TEXT.en;
  const vars = {
    store: input.storeName,
    count: input.count,
    pending: input.pending,
  };
  const subject = cleanReviewSubject(fill(t.subject, vars));
  const lineOf = (i: ReviewOwnerMailItem) =>
    fill(t.item, {
      stars: reviewStars(i.rating),
      product: i.product,
      name: i.name,
    });
  const items = input.items
    .map(
      (i) =>
        `<div style="border-top:1px solid #e4e4e7;padding:12px 0;">` +
        `<p style="font-size:14px;font-weight:600;margin:0 0 6px;">${esc(lineOf(i))}</p>` +
        (i.excerpt
          ? `<p style="font-size:13px;line-height:1.5;color:#3f3f46;margin:0;">${esc(i.excerpt)}</p>`
          : '') +
        `</div>`,
    )
    .join('');
  const body =
    P(esc(fill(t.intro, vars))) +
    items +
    `<div style="padding:16px 0;">${emailButton(t.button, input.url)}</div>` +
    SMALL(esc(t.note));
  const html = layoutEmail(
    esc(t.title),
    body,
    { storeName: input.storeName, storeLogoUrl: input.logoUrl },
    input.locale === 'ar' ? 'rtl' : 'ltr',
  );
  const text = [
    t.title,
    '',
    fill(t.intro, vars),
    '',
    ...input.items.flatMap((i) =>
      i.excerpt ? [`• ${lineOf(i)}`, `  ${i.excerpt}`] : [`• ${lineOf(i)}`],
    ),
    '',
    `${t.button}: ${input.url}`,
    '',
    t.note,
  ].join('\n');
  return { subject, html, text };
}
