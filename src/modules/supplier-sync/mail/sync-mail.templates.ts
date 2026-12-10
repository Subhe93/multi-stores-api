import { RUN_KIND_CATALOG } from '../supplier-sync.constants';
import {
  SYNC_MAIL_LOCALES,
  type SyncMailContent,
  type SyncMailLocale,
  type SyncMailMessage,
  type SyncMailRecipient,
} from './sync-mail.types';

// Texts of the failure mail of the schedules (plans/namez-business/
// PHASE4-DESIGN.md, 7.3). Own file, not in the platform's template list.
// Codes, counts and dates only: the run's error TEXT, an issue message, a
// supplier reference, a model name, an amount, a stock quantity, the login
// or any supplier address never reach a mail, because the content type has
// no field for them and every inserted value is escaped and checked here.

/** Groups of error codes; each has a fixed "why" and "what to do". */
export const MAIL_REASON_GROUPS = [
  'unreachable',
  'login',
  'not_verified',
  'list',
  'stock_guard',
  'guard',
  'shape',
  'limit',
  'other',
] as const;
export type MailReasonGroup = (typeof MAIL_REASON_GROUPS)[number];

/** Every code a mail explains. Anything else is explained as 'other'. */
export const MAIL_CODE_GROUP: Readonly<Record<string, MailReasonGroup>> = {
  SUPPLIER_UNAVAILABLE: 'unreachable',
  SUPPLIER_TIMEOUT: 'unreachable',
  SUPPLIER_NOT_JSON: 'unreachable',
  SUPPLIER_TLS: 'unreachable',
  SUPPLIER_REDIRECT: 'unreachable',
  RUN_ATTEMPTS_EXHAUSTED: 'unreachable',
  INTERNAL_ERROR: 'other',
  SUPPLIER_AUTH_REJECTED: 'login',
  SUPPLIER_FORBIDDEN: 'login',
  SUPPLIER_NO_CREDENTIALS: 'login',
  SUPPLIER_NOT_VERIFIED: 'not_verified',
  SUPPLIER_ENV_DEVELOPMENT: 'not_verified',
  SUPPLIER_LIST_SHORT: 'list',
  SUPPLIER_LIST_EMPTY: 'list',
  SUPPLIER_CATALOG_HOLLOW: 'list',
  STOCK_ANSWER_EMPTY: 'stock_guard',
  STOCK_ANSWER_SHORT: 'stock_guard',
  STOCK_MATCH_LOW: 'stock_guard',
  STOCK_ZERO_SHARE: 'stock_guard',
  SUPPLIER_SHAPE_MISMATCH: 'shape',
  SUPPLIER_TOO_LARGE: 'shape',
  SUPPLIER_RATE_LIMITED: 'limit',
  SUPPLIER_BUDGET_EXCEEDED: 'limit',
  SUPPLIER_DAILY_BUDGET: 'limit',
  SUPPLIER_SCHEDULE_CAP: 'limit',
};

export function reasonGroupOf(code: string | null): MailReasonGroup {
  if (code === null) return 'other';
  const g = Object.prototype.hasOwnProperty.call(MAIL_CODE_GROUP, code)
    ? MAIL_CODE_GROUP[code]
    : undefined;
  if (g) return g;
  if (code.startsWith('GUARD_')) return 'guard';
  return 'other';
}

/** A code as it may appear in a mail: upper-case letters, digits, `_`. */
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,47}$/;
export const safeCode = (v: unknown): string | null =>
  typeof v === 'string' && CODE_PATTERN.test(v) ? v : null;

export function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** One line of plain text: no control characters, bounded. */
function plain(v: string, max = 120): string {
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

interface Texts {
  subject: { catalog: string; stock: string; recovered: string; rate_limited: string };
  intro: { catalog: string; stock: string; recovered: string; rate_limited: string };
  slot: string;
  tries: string;
  code: string;
  why: Record<MailReasonGroup, string>;
  todo: Record<MailReasonGroup, string>;
  next: string;
  issues: string;
  levels: { ERROR: string; WARN: string; INFO: string };
  shop_catalog: string;
  shop_stock_last: string;
  shop_stock_ask: string;
  shop_stock_none: string;
  recovered_body: string;
  open: string;
  footer: string;
}

const T: Record<SyncMailLocale, Texts> = {
  en: {
    subject: {
      catalog: 'Supplier sync: the nightly catalogue update did not run',
      stock: 'Supplier sync: the stock update did not run',
      recovered: 'Supplier sync works again',
      rate_limited: 'Supplier sync: the supplier slowed down our calls',
    },
    intro: {
      catalog: 'The scheduled catalogue update from your supplier did not complete.',
      stock: 'The scheduled stock update from your supplier did not complete.',
      recovered: 'The scheduled supplier update completed again.',
      rate_limited: 'The supplier answered with a rate-limit signal; scheduled runs of this connection now pause longer between calls.',
    },
    slot: 'Scheduled for',
    tries: 'Tries',
    code: 'Code',
    why: {
      unreachable: "The supplier's system did not answer properly.",
      login: 'The supplier refused the saved login.',
      not_verified: 'The supplier connection is not active or not set to the live system.',
      list: "The supplier's product list looked incomplete, so the update stopped before changing anything.",
      stock_guard: "The supplier's stock answer looked wrong, so the update stopped before changing anything.",
      guard: 'A safety check stopped the update before it changed your shop.',
      shape: "The supplier's data did not have the expected format.",
      limit: 'The call limit toward the supplier was reached.',
      other: 'An unexpected error stopped the update.',
    },
    todo: {
      unreachable: 'Nothing to do now: we try again at the next scheduled time.',
      login: 'Open the supplier settings and connect again with a valid login.',
      not_verified: 'Open the supplier settings and check the connection.',
      list: 'Open the report and start a manual run if the supplier really changed its catalogue.',
      stock_guard: 'Open the report; if the numbers are right, start a manual stock update and confirm it.',
      guard: 'Open the report and start a manual run when you have checked it.',
      shape: 'Contact support: the supplier may have changed its system.',
      limit: 'Nothing to do now: we try again when the limit allows it.',
      other: 'Contact support if this happens again.',
    },
    next: 'Next try',
    issues: 'Findings of the run',
    levels: { ERROR: 'errors', WARN: 'warnings', INFO: 'notes' },
    shop_catalog: 'Your shop keeps showing the last good catalogue data.',
    shop_stock_last: 'Last good stock read',
    shop_stock_ask: 'From this time the shop shows "ask us" instead of stock numbers',
    shop_stock_none: 'No stock read has succeeded yet.',
    recovered_body: 'Your shop shows current supplier data again.',
    open: 'Open the supplier sync',
    footer: 'This message was sent automatically by the supplier sync.',
  },
  sv: {
    subject: {
      catalog: 'Leverantörssynk: den nattliga katalogsynken kördes inte',
      stock: 'Leverantörssynk: lagersynken kördes inte',
      recovered: 'Leverantörssynken fungerar igen',
      rate_limited: 'Leverantörssynk: leverantören bromsade våra anrop',
    },
    intro: {
      catalog: 'Den schemalagda katalogsynken från din leverantör slutfördes inte.',
      stock: 'Den schemalagda lagersynken från din leverantör slutfördes inte.',
      recovered: 'Den schemalagda leverantörssynken slutfördes igen.',
      rate_limited: 'Leverantören svarade med en begränsningssignal; schemalagda körningar pausar nu längre mellan anropen.',
    },
    slot: 'Schemalagd',
    tries: 'Försök',
    code: 'Kod',
    why: {
      unreachable: 'Leverantörens system svarade inte korrekt.',
      login: 'Leverantören nekade den sparade inloggningen.',
      not_verified: 'Leverantörsanslutningen är inte aktiv eller inte inställd på det skarpa systemet.',
      list: 'Leverantörens produktlista såg ofullständig ut, så synken stoppades innan något ändrades.',
      stock_guard: 'Leverantörens lagersvar såg fel ut, så synken stoppades innan något ändrades.',
      guard: 'En säkerhetskontroll stoppade synken innan butiken ändrades.',
      shape: 'Leverantörens data hade inte det förväntade formatet.',
      limit: 'Gränsen för anrop till leverantören nåddes.',
      other: 'Ett oväntat fel stoppade synken.',
    },
    todo: {
      unreachable: 'Inget att göra nu: vi försöker igen vid nästa schemalagda tid.',
      login: 'Öppna leverantörsinställningarna och anslut igen med en giltig inloggning.',
      not_verified: 'Öppna leverantörsinställningarna och kontrollera anslutningen.',
      list: 'Öppna rapporten och starta en manuell körning om leverantören verkligen ändrat sin katalog.',
      stock_guard: 'Öppna rapporten; om siffrorna stämmer, starta en manuell lagersynk och bekräfta den.',
      guard: 'Öppna rapporten och starta en manuell körning när du har kontrollerat den.',
      shape: 'Kontakta supporten: leverantören kan ha ändrat sitt system.',
      limit: 'Inget att göra nu: vi försöker igen när gränsen tillåter det.',
      other: 'Kontakta supporten om detta händer igen.',
    },
    next: 'Nästa försök',
    issues: 'Körningens fynd',
    levels: { ERROR: 'fel', WARN: 'varningar', INFO: 'noteringar' },
    shop_catalog: 'Butiken fortsätter att visa senaste korrekta katalogdata.',
    shop_stock_last: 'Senaste lyckade lageravläsning',
    shop_stock_ask: 'Från denna tid visar butiken "fråga oss" i stället för lagersiffror',
    shop_stock_none: 'Ingen lageravläsning har lyckats ännu.',
    recovered_body: 'Butiken visar aktuella leverantörsdata igen.',
    open: 'Öppna leverantörssynken',
    footer: 'Detta meddelande skickades automatiskt av leverantörssynken.',
  },
  de: {
    subject: {
      catalog: 'Lieferanten-Sync: die nächtliche Katalogaktualisierung lief nicht',
      stock: 'Lieferanten-Sync: die Bestandsaktualisierung lief nicht',
      recovered: 'Lieferanten-Sync funktioniert wieder',
      rate_limited: 'Lieferanten-Sync: der Lieferant hat unsere Abrufe gebremst',
    },
    intro: {
      catalog: 'Die geplante Katalogaktualisierung von Ihrem Lieferanten wurde nicht abgeschlossen.',
      stock: 'Die geplante Bestandsaktualisierung von Ihrem Lieferanten wurde nicht abgeschlossen.',
      recovered: 'Die geplante Lieferantenaktualisierung wurde wieder abgeschlossen.',
      rate_limited: 'Der Lieferant hat ein Begrenzungssignal gesendet; geplante Läufe pausieren jetzt länger zwischen den Abrufen.',
    },
    slot: 'Geplant für',
    tries: 'Versuche',
    code: 'Code',
    why: {
      unreachable: 'Das System des Lieferanten hat nicht korrekt geantwortet.',
      login: 'Der Lieferant hat die gespeicherte Anmeldung abgelehnt.',
      not_verified: 'Die Lieferantenverbindung ist nicht aktiv oder nicht auf das Live-System eingestellt.',
      list: 'Die Produktliste des Lieferanten wirkte unvollständig, daher wurde vor jeder Änderung gestoppt.',
      stock_guard: 'Die Bestandsantwort des Lieferanten wirkte falsch, daher wurde vor jeder Änderung gestoppt.',
      guard: 'Eine Sicherheitsprüfung hat die Aktualisierung gestoppt, bevor Ihr Shop geändert wurde.',
      shape: 'Die Daten des Lieferanten hatten nicht das erwartete Format.',
      limit: 'Das Abruflimit gegenüber dem Lieferanten wurde erreicht.',
      other: 'Ein unerwarteter Fehler hat die Aktualisierung gestoppt.',
    },
    todo: {
      unreachable: 'Jetzt nichts zu tun: wir versuchen es zum nächsten geplanten Zeitpunkt erneut.',
      login: 'Öffnen Sie die Lieferanteneinstellungen und verbinden Sie sich mit einer gültigen Anmeldung neu.',
      not_verified: 'Öffnen Sie die Lieferanteneinstellungen und prüfen Sie die Verbindung.',
      list: 'Öffnen Sie den Bericht und starten Sie einen manuellen Lauf, falls der Lieferant seinen Katalog wirklich geändert hat.',
      stock_guard: 'Öffnen Sie den Bericht; wenn die Zahlen stimmen, starten Sie eine manuelle Bestandsaktualisierung und bestätigen Sie sie.',
      guard: 'Öffnen Sie den Bericht und starten Sie nach der Prüfung einen manuellen Lauf.',
      shape: 'Kontaktieren Sie den Support: der Lieferant hat eventuell sein System geändert.',
      limit: 'Jetzt nichts zu tun: wir versuchen es erneut, sobald das Limit es zulässt.',
      other: 'Kontaktieren Sie den Support, wenn dies erneut passiert.',
    },
    next: 'Nächster Versuch',
    issues: 'Befunde des Laufs',
    levels: { ERROR: 'Fehler', WARN: 'Warnungen', INFO: 'Hinweise' },
    shop_catalog: 'Ihr Shop zeigt weiterhin die letzten gültigen Katalogdaten.',
    shop_stock_last: 'Letzte erfolgreiche Bestandsabfrage',
    shop_stock_ask: 'Ab diesem Zeitpunkt zeigt der Shop „Fragen Sie uns“ statt Bestandszahlen',
    shop_stock_none: 'Noch keine Bestandsabfrage war erfolgreich.',
    recovered_body: 'Ihr Shop zeigt wieder aktuelle Lieferantendaten.',
    open: 'Lieferanten-Sync öffnen',
    footer: 'Diese Nachricht wurde automatisch vom Lieferanten-Sync gesendet.',
  },
  fr: {
    subject: {
      catalog: "Synchronisation fournisseur : la mise à jour nocturne du catalogue n'a pas eu lieu",
      stock: "Synchronisation fournisseur : la mise à jour du stock n'a pas eu lieu",
      recovered: 'La synchronisation fournisseur fonctionne de nouveau',
      rate_limited: 'Synchronisation fournisseur : le fournisseur a ralenti nos appels',
    },
    intro: {
      catalog: "La mise à jour planifiée du catalogue de votre fournisseur n'a pas abouti.",
      stock: "La mise à jour planifiée du stock de votre fournisseur n'a pas abouti.",
      recovered: 'La mise à jour planifiée du fournisseur a de nouveau abouti.',
      rate_limited: 'Le fournisseur a répondu par un signal de limitation ; les exécutions planifiées marquent désormais des pauses plus longues entre les appels.',
    },
    slot: 'Prévue le',
    tries: 'Essais',
    code: 'Code',
    why: {
      unreachable: "Le système du fournisseur n'a pas répondu correctement.",
      login: "Le fournisseur a refusé l'identifiant enregistré.",
      not_verified: "La connexion au fournisseur n'est pas active ou n'est pas réglée sur le système réel.",
      list: 'La liste de produits du fournisseur semblait incomplète : la mise à jour a été arrêtée avant toute modification.',
      stock_guard: 'La réponse de stock du fournisseur semblait erronée : la mise à jour a été arrêtée avant toute modification.',
      guard: 'Un contrôle de sécurité a arrêté la mise à jour avant de modifier votre boutique.',
      shape: "Les données du fournisseur n'avaient pas le format attendu.",
      limit: "La limite d'appels vers le fournisseur a été atteinte.",
      other: 'Une erreur inattendue a arrêté la mise à jour.',
    },
    todo: {
      unreachable: "Rien à faire pour l'instant : nous réessayons à la prochaine heure planifiée.",
      login: 'Ouvrez les réglages du fournisseur et reconnectez-vous avec un identifiant valide.',
      not_verified: 'Ouvrez les réglages du fournisseur et vérifiez la connexion.',
      list: 'Ouvrez le rapport et lancez une exécution manuelle si le fournisseur a vraiment changé son catalogue.',
      stock_guard: 'Ouvrez le rapport ; si les chiffres sont justes, lancez une mise à jour manuelle du stock et confirmez-la.',
      guard: 'Ouvrez le rapport et lancez une exécution manuelle après vérification.',
      shape: 'Contactez le support : le fournisseur a peut-être modifié son système.',
      limit: "Rien à faire pour l'instant : nous réessayons dès que la limite le permet.",
      other: 'Contactez le support si cela se reproduit.',
    },
    next: 'Prochain essai',
    issues: "Constats de l'exécution",
    levels: { ERROR: 'erreurs', WARN: 'avertissements', INFO: 'notes' },
    shop_catalog: 'Votre boutique continue d’afficher les dernières données valides du catalogue.',
    shop_stock_last: 'Dernière lecture de stock réussie',
    shop_stock_ask: 'À partir de ce moment, la boutique affiche « demandez-nous » au lieu des quantités',
    shop_stock_none: "Aucune lecture de stock n'a encore réussi.",
    recovered_body: 'Votre boutique affiche de nouveau les données actuelles du fournisseur.',
    open: 'Ouvrir la synchronisation fournisseur',
    footer: 'Ce message a été envoyé automatiquement par la synchronisation fournisseur.',
  },
  tr: {
    subject: {
      catalog: 'Tedarikçi senkronu: gece katalog güncellemesi çalışmadı',
      stock: 'Tedarikçi senkronu: stok güncellemesi çalışmadı',
      recovered: 'Tedarikçi senkronu yeniden çalışıyor',
      rate_limited: 'Tedarikçi senkronu: tedarikçi çağrılarımızı yavaşlattı',
    },
    intro: {
      catalog: 'Tedarikçinizden planlanan katalog güncellemesi tamamlanmadı.',
      stock: 'Tedarikçinizden planlanan stok güncellemesi tamamlanmadı.',
      recovered: 'Planlanan tedarikçi güncellemesi yeniden tamamlandı.',
      rate_limited: 'Tedarikçi bir sınırlama sinyaliyle yanıt verdi; planlanan çalışmalar artık çağrılar arasında daha uzun bekliyor.',
    },
    slot: 'Planlanan zaman',
    tries: 'Deneme',
    code: 'Kod',
    why: {
      unreachable: 'Tedarikçinin sistemi düzgün yanıt vermedi.',
      login: 'Tedarikçi kayıtlı girişi reddetti.',
      not_verified: 'Tedarikçi bağlantısı etkin değil veya canlı sisteme ayarlı değil.',
      list: 'Tedarikçinin ürün listesi eksik göründü; güncelleme hiçbir şey değiştirmeden durduruldu.',
      stock_guard: 'Tedarikçinin stok yanıtı hatalı göründü; güncelleme hiçbir şey değiştirmeden durduruldu.',
      guard: 'Bir güvenlik kontrolü güncellemeyi mağazanız değişmeden önce durdurdu.',
      shape: 'Tedarikçinin verileri beklenen biçimde değildi.',
      limit: 'Tedarikçiye yönelik çağrı sınırına ulaşıldı.',
      other: 'Beklenmeyen bir hata güncellemeyi durdurdu.',
    },
    todo: {
      unreachable: 'Şimdilik yapılacak bir şey yok: bir sonraki planlanan zamanda yeniden deniyoruz.',
      login: 'Tedarikçi ayarlarını açın ve geçerli bir girişle yeniden bağlanın.',
      not_verified: 'Tedarikçi ayarlarını açın ve bağlantıyı kontrol edin.',
      list: 'Raporu açın; tedarikçi kataloğunu gerçekten değiştirdiyse manuel bir çalışma başlatın.',
      stock_guard: 'Raporu açın; sayılar doğruysa manuel bir stok güncellemesi başlatıp onaylayın.',
      guard: 'Raporu açın ve kontrol ettikten sonra manuel bir çalışma başlatın.',
      shape: 'Destek ile iletişime geçin: tedarikçi sistemini değiştirmiş olabilir.',
      limit: 'Şimdilik yapılacak bir şey yok: sınır izin verdiğinde yeniden deniyoruz.',
      other: 'Bu tekrar olursa destek ile iletişime geçin.',
    },
    next: 'Sonraki deneme',
    issues: 'Çalışmanın bulguları',
    levels: { ERROR: 'hata', WARN: 'uyarı', INFO: 'not' },
    shop_catalog: 'Mağazanız son geçerli katalog verilerini göstermeye devam ediyor.',
    shop_stock_last: 'Son başarılı stok okuması',
    shop_stock_ask: 'Bu zamandan itibaren mağaza stok sayıları yerine "bize sorun" gösterir',
    shop_stock_none: 'Henüz başarılı bir stok okuması yok.',
    recovered_body: 'Mağazanız yeniden güncel tedarikçi verilerini gösteriyor.',
    open: 'Tedarikçi senkronunu aç',
    footer: 'Bu mesaj tedarikçi senkronu tarafından otomatik olarak gönderildi.',
  },
  ar: {
    subject: {
      catalog: 'مزامنة المورّد: لم يتم تحديث الكتالوج الليلي',
      stock: 'مزامنة المورّد: لم يتم تحديث المخزون',
      recovered: 'مزامنة المورّد تعمل مجددًا',
      rate_limited: 'مزامنة المورّد: أبطأ المورّد طلباتنا',
    },
    intro: {
      catalog: 'لم يكتمل التحديث المجدول للكتالوج من المورّد.',
      stock: 'لم يكتمل التحديث المجدول للمخزون من المورّد.',
      recovered: 'اكتمل التحديث المجدول من المورّد مجددًا.',
      rate_limited: 'ردّ المورّد بإشارة تحديد للطلبات؛ أصبحت العمليات المجدولة تنتظر وقتًا أطول بين الطلبات.',
    },
    slot: 'الموعد المجدول',
    tries: 'المحاولات',
    code: 'الرمز',
    why: {
      unreachable: 'لم يستجب نظام المورّد بشكل صحيح.',
      login: 'رفض المورّد بيانات الدخول المحفوظة.',
      not_verified: 'اتصال المورّد غير نشط أو غير مضبوط على النظام الفعلي.',
      list: 'بدت قائمة منتجات المورّد ناقصة، فتوقف التحديث قبل تغيير أي شيء.',
      stock_guard: 'بدا رد المخزون من المورّد غير صحيح، فتوقف التحديث قبل تغيير أي شيء.',
      guard: 'أوقف فحص أمان التحديث قبل أن يغيّر متجرك.',
      shape: 'لم تكن بيانات المورّد بالصيغة المتوقعة.',
      limit: 'تم بلوغ حد الطلبات نحو المورّد.',
      other: 'أوقف خطأ غير متوقع التحديث.',
    },
    todo: {
      unreachable: 'لا شيء مطلوب الآن: سنعيد المحاولة في الموعد المجدول التالي.',
      login: 'افتح إعدادات المورّد وأعد الاتصال ببيانات دخول صحيحة.',
      not_verified: 'افتح إعدادات المورّد وتحقق من الاتصال.',
      list: 'افتح التقرير وابدأ تشغيلًا يدويًا إذا كان المورّد قد غيّر كتالوجه فعلًا.',
      stock_guard: 'افتح التقرير؛ إذا كانت الأرقام صحيحة فابدأ تحديثًا يدويًا للمخزون وأكّده.',
      guard: 'افتح التقرير وابدأ تشغيلًا يدويًا بعد مراجعته.',
      shape: 'تواصل مع الدعم: ربما غيّر المورّد نظامه.',
      limit: 'لا شيء مطلوب الآن: سنعيد المحاولة عندما يسمح الحد بذلك.',
      other: 'تواصل مع الدعم إذا تكرر ذلك.',
    },
    next: 'المحاولة التالية',
    issues: 'ملاحظات التشغيل',
    levels: { ERROR: 'أخطاء', WARN: 'تحذيرات', INFO: 'ملاحظات' },
    shop_catalog: 'يواصل متجرك عرض آخر بيانات صحيحة للكتالوج.',
    shop_stock_last: 'آخر قراءة ناجحة للمخزون',
    shop_stock_ask: 'ابتداءً من هذا الوقت يعرض المتجر "اسألنا" بدل أرقام المخزون',
    shop_stock_none: 'لم تنجح أي قراءة للمخزون بعد.',
    recovered_body: 'يعرض متجرك بيانات المورّد الحالية مجددًا.',
    open: 'افتح مزامنة المورّد',
    footer: 'أُرسلت هذه الرسالة تلقائيًا من مزامنة المورّد.',
  },
};

/** The mail locale of a store's primary locale; anything else is 'en'. */
export function mailLocaleOf(primary: string | null | undefined): SyncMailLocale {
  const base = (primary ?? '').toLowerCase().split(/[-_]/)[0];
  return (SYNC_MAIL_LOCALES as readonly string[]).includes(base)
    ? (base as SyncMailLocale)
    : 'en';
}

const INTL_LOCALE: Record<SyncMailLocale, string> = {
  en: 'en-GB',
  sv: 'sv-SE',
  de: 'de-DE',
  fr: 'fr-FR',
  tr: 'tr-TR',
  ar: 'ar',
};

function formatAt(iso: string | null, locale: SyncMailLocale, tz: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
      timeZone: tz,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
}

const safeCount = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

/** Only an http(s) address is linked; anything else is left out. */
function safeUrl(v: string | null): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The mail of one delivery. `audience` 'admin' is always English and names
 * the store; the owner's copy is in the store's language.
 */
export function renderSyncMail(
  content: SyncMailContent,
  audience: SyncMailRecipient,
  storeRef?: string | null,
): SyncMailMessage {
  const locale: SyncMailLocale = audience === 'admin' ? 'en' : content.locale;
  const t = T[locale] ?? T.en;
  const rtl = locale === 'ar';
  const tz = content.timezone || 'Europe/Stockholm';
  const store = plain(content.store_name || '-');
  const event = content.event;
  const catalog = content.kind === RUN_KIND_CATALOG;
  const key: keyof Texts['subject'] =
    event === 'slot_lost' ? (catalog ? 'catalog' : 'stock') : event;
  const subject = `[${store}] ${t.subject[key]}`;

  const code = safeCode(content.error_code);
  const group = reasonGroupOf(code);
  const lines: Array<{ label?: string; value: string }> = [];
  lines.push({ value: t.intro[key] });
  if (audience === 'admin') {
    lines.push({ label: 'Store', value: storeRef ? `${store} (${plain(storeRef, 64)})` : store });
    lines.push({ label: 'Kind', value: content.kind });
  }
  if (event === 'slot_lost') {
    const slot = formatAt(content.slot_at, locale, tz);
    if (slot) lines.push({ label: t.slot, value: slot });
    lines.push({ label: t.tries, value: String(safeCount(content.tries)) });
    if (code) lines.push({ label: t.code, value: code });
    lines.push({ value: t.why[group] });
    const levels = (['ERROR', 'WARN', 'INFO'] as const)
      .map((l) => ({ l, n: safeCount(content.issues_by_level?.[l]) }))
      .filter((x) => x.n > 0)
      .map((x) => `${x.n} ${t.levels[x.l]}`);
    const top = (content.top_issue_codes ?? [])
      .map((x) => ({ code: safeCode(x.code), n: safeCount(x.count) }))
      .filter((x): x is { code: string; n: number } => x.code !== null && x.n > 0)
      .slice(0, 5)
      .map((x) => `${x.code} (${x.n})`);
    if (levels.length || top.length) {
      lines.push({
        label: t.issues,
        value: [levels.join(', '), top.join(', ')].filter(Boolean).join(' · '),
      });
    }
    if (catalog) {
      lines.push({ value: t.shop_catalog });
    } else {
      const last = formatAt(content.stock_last_ok_at, locale, tz);
      const ask = formatAt(content.stock_ask_us_from, locale, tz);
      if (last) {
        lines.push({ label: t.shop_stock_last, value: last });
        if (ask) lines.push({ label: t.shop_stock_ask, value: ask });
      } else {
        lines.push({ value: t.shop_stock_none });
      }
    }
    lines.push({ value: t.todo[group] });
    const next = formatAt(content.next_slot_at, locale, tz);
    if (next) lines.push({ label: t.next, value: next });
  } else if (event === 'recovered') {
    lines.push({ value: t.recovered_body });
  } else if (code) {
    lines.push({ label: t.code, value: code });
  }
  const url = safeUrl(content.dashboard_url);

  const text = [
    ...lines.map((l) => (l.label ? `${l.label}: ${l.value}` : l.value)),
    ...(url ? ['', `${t.open}: ${url}`] : []),
    '',
    t.footer,
  ].join('\n');

  const dir = rtl ? 'rtl' : 'ltr';
  const htmlLines = lines
    .map((l) =>
      l.label
        ? `<p style="margin:0 0 8px"><strong>${escapeHtml(l.label)}:</strong> ${escapeHtml(l.value)}</p>`
        : `<p style="margin:0 0 12px">${escapeHtml(l.value)}</p>`,
    )
    .join('\n');
  const button = url
    ? `<p style="margin:16px 0"><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 16px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px">${escapeHtml(t.open)}</a></p>`
    : '';
  const html = `<!DOCTYPE html>
<html lang="${locale}" dir="${dir}">
<body style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111827">
<div dir="${dir}" style="max-width:560px;margin:0 auto;padding:16px">
<h2 style="font-size:16px;margin:0 0 16px">${escapeHtml(subject)}</h2>
${htmlLines}
${button}
<p style="margin:24px 0 0;color:#6b7280;font-size:12px">${escapeHtml(t.footer)}</p>
</div>
</body>
</html>`;
  return { subject, html, text };
}
