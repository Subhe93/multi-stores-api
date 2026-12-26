import { currencyDecimals } from '../../common/money/currency.util';
import { PUSH_LOCALES, type PushLocale } from './dto/device.dto';

/**
 * `new_order`: a COD order at creation. `paid_order`: a Stripe / Kustom order
 * once its payment is confirmed (the app plays the paid-order sound).
 */
export type OrderPushType = 'new_order' | 'paid_order';

/** Android channels the app creates with the same ids. */
export const ORDER_PUSH_CHANNEL: Record<OrderPushType, string> = {
  new_order: 'orders',
  paid_order: 'paid-orders',
};

/** `paid_order.wav` is bundled in the app (expo-notifications `sounds`). */
export const ORDER_PUSH_SOUND: Record<OrderPushType, string> = {
  new_order: 'default',
  paid_order: 'paid_order.wav',
};

/** One message of the Expo Push API (the fields this API sends). */
export interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  data: { type: OrderPushType; order_id: string; order_number: string };
  channelId: string;
  sound: string;
  priority: 'high';
}

/** The only order fields a push may carry: number and total. */
export interface OrderPushOrder {
  id: string;
  order_number: string;
  total: unknown;
  currency: string;
}

const TITLES: Record<PushLocale, Record<OrderPushType, string>> = {
  en: { new_order: 'New order', paid_order: 'New paid order' },
  sv: { new_order: 'Ny order', paid_order: 'Ny betald order' },
  ar: { new_order: 'طلب جديد', paid_order: 'طلب مدفوع جديد' },
};

const ORDER_WORD: Record<PushLocale, string> = {
  en: 'Order',
  sv: 'Order',
  ar: 'الطلب',
};

// Arabic keeps Latin digits so the amount reads like the dashboard's.
const INTL_LOCALE: Record<PushLocale, string> = {
  en: 'en',
  sv: 'sv-SE',
  ar: 'ar-u-nu-latn',
};

/** A stored locale outside the app's languages falls back to English. */
export function pushLocaleOf(locale: string | null | undefined): PushLocale {
  return (PUSH_LOCALES as readonly string[]).includes(locale ?? '')
    ? (locale as PushLocale)
    : 'en';
}

/** Total with its currency, in the device's language. Never throws. */
export function formatPushTotal(
  total: unknown,
  currency: string,
  locale: PushLocale,
): string {
  const value = Number(total);
  const amount = Number.isFinite(value) ? value : 0;
  const digits = currencyDecimals(currency);
  try {
    return new Intl.NumberFormat(INTL_LOCALE[locale], {
      style: 'currency',
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(digits)}`;
  }
}

/**
 * The push of one order for one device. Title and body carry ONLY the order
 * number and the total: never the customer's name, address, email, phone or
 * the items (a notification shows on a locked screen).
 */
export function buildOrderPushMessage(
  device: { expo_push_token: string; locale: string },
  order: OrderPushOrder,
  type: OrderPushType,
): ExpoPushMessage {
  const locale = pushLocaleOf(device.locale);
  const total = formatPushTotal(order.total, order.currency, locale);
  return {
    to: device.expo_push_token,
    title: TITLES[locale][type],
    body: `${ORDER_WORD[locale]} ${order.order_number} · ${total}`,
    data: {
      type,
      order_id: order.id,
      order_number: order.order_number,
    },
    channelId: ORDER_PUSH_CHANNEL[type],
    sound: ORDER_PUSH_SOUND[type],
    priority: 'high',
  };
}
