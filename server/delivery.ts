// Delivery outbox — the backup delivery of the Drive link.
//
// After a verified payment, the buyer sees the Drive link + Download
// button on the success page right away. The link is ALSO sent to the
// Gmail or WhatsApp the buyer entered at checkout, so they still have
// it if they missed the download or lost the page.
//
// How each channel actually sends (honest, no faking):
//   - EMAIL: this site cannot send mail by itself — it has no mail
//     sender. A verified order creates a delivery record with status
//     'pending'. A scheduled check (Muse cron, using the already
//     connected Gmail account muktarmondal902@gmail.com) reads pending
//     deliveries from GET /api/cron/deliveries/pending, sends each
//     mail, then marks it sent via POST /api/cron/deliveries/:id/sent
//     with the Gmail message id. Until the cron runs, the record sits
//     in the admin page as "waiting to send" — never shown as sent.
//   - WHATSAPP: the site has no WhatsApp Business sender, so there is
//     no automatic WhatsApp send. A WhatsApp delivery is recorded with
//     status 'manual' and the admin page shows a wa.me link with the
//     message prefilled — Muktar taps it on his phone and sends it.
//     The admin marks it sent afterwards. The buyer page says so
//     honestly ("we will send the link on WhatsApp") instead of
//     pretending an automatic send happened.
//
// The Drive link sent is the book's Google Drive view link
// (externalUrl) — the same link the site's "Open in Drive" uses.
// The site download itself goes through the existing
// /api/books/:id/download route with the buyer's unlock token.

import type { StoreOrder } from './storeOrders.js';

export type DeliveryChannel = 'email' | 'whatsapp';
export type DeliveryStatus = 'pending' | 'sent' | 'manual' | 'failed';

export interface Delivery {
  id: string;
  orderId: string;
  bookId: string;
  bookTitle: string;
  channel: DeliveryChannel;
  /** Email address or WhatsApp number the link goes to. */
  address: string;
  driveUrl: string;
  /** The message text (email body / WhatsApp text). */
  message: string;
  status: DeliveryStatus;
  createdAt: string;
  sentAt?: string;
  gmailMessageId?: string;
  error?: string;
}

export interface DeliveryStore {
  deliveries: Delivery[];
}

function newDeliveryId(): string {
  try {
    const uuid = (globalThis as any)?.crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid) return `dlv_${uuid.replace(/-/g, '').slice(0, 16)}`;
  } catch {}
  return `dlv_${Date.now().toString(36)}${Math.floor(Math.random() * 0xffffffff).toString(16)}`;
}

/** The message every buyer gets: book title, Drive link, order id,
 *  and the single-use key. Signed only as "Ghayb Chronicles" — never
 *  a real name. */
export function buildDeliveryMessage(order: StoreOrder, bookTitle: string, driveUrl: string): string {
  const lines = [
    `Your book from Ghayb Chronicles: ${bookTitle}`,
    '',
    `Drive link: ${driveUrl}`,
    `Order: ${order.id}`,
  ];
  if (order.issuedKeyPlain) {
    lines.push(`Your key: ${order.issuedKeyPlain}`);
    lines.push('Enter this key on the book page to open it. It works once.');
  }
  lines.push('', 'Thank you — Ghayb Chronicles');
  return lines.join('\n');
}

export function buildDeliveryEmailSubject(bookTitle: string): string {
  return `Your book: ${bookTitle} — Ghayb Chronicles`;
}

/** wa.me link with the message prefilled. The admin taps it on his
 *  phone; WhatsApp opens with the text ready to send. */
export function buildWhatsAppLink(phone: string, message: string): string {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/** Create the delivery record for a just-verified order. Email goes
 *  to the 'pending' queue (the Gmail cron sends it); WhatsApp is
 *  'manual' (admin sends via the wa.me link). */
export function createDeliveryForOrder(
  order: StoreOrder,
  bookTitle: string,
  driveUrl: string,
  nowMs: number = Date.now()
): Delivery | null {
  if (!driveUrl) return null;
  const message = buildDeliveryMessage(order, bookTitle, driveUrl);
  return {
    id: newDeliveryId(),
    orderId: order.id,
    bookId: order.bookId,
    bookTitle,
    channel: order.contactType,
    address: order.contact,
    driveUrl,
    message,
    status: order.contactType === 'email' ? 'pending' : 'manual',
    createdAt: new Date(nowMs).toISOString(),
  };
}

export function publicDeliveryView(delivery: Delivery): Record<string, unknown> {
  return {
    id: delivery.id,
    orderId: delivery.orderId,
    bookId: delivery.bookId,
    bookTitle: delivery.bookTitle,
    channel: delivery.channel,
    address: delivery.address,
    driveUrl: delivery.driveUrl,
    status: delivery.status,
    createdAt: delivery.createdAt,
    sentAt: delivery.sentAt || '',
  };
}

export function sortDeliveriesNewestFirst(deliveries: Delivery[]): Delivery[] {
  return [...deliveries].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function loadDeliveryStoreFromObject(obj: unknown): DeliveryStore {
  try {
    const list = Array.isArray((obj as any)?.deliveries) ? (obj as any).deliveries : [];
    const deliveries: Delivery[] = [];
    for (const d of list) {
      if (!d || typeof d.id !== 'string' || typeof d.orderId !== 'string') continue;
      if (d.channel !== 'email' && d.channel !== 'whatsapp') continue;
      deliveries.push({
        id: d.id,
        orderId: d.orderId,
        bookId: typeof d.bookId === 'string' ? d.bookId : '',
        bookTitle: typeof d.bookTitle === 'string' ? d.bookTitle : '',
        channel: d.channel,
        address: typeof d.address === 'string' ? d.address : '',
        driveUrl: typeof d.driveUrl === 'string' ? d.driveUrl : '',
        message: typeof d.message === 'string' ? d.message : '',
        status:
          d.status === 'sent' || d.status === 'manual' || d.status === 'failed'
            ? d.status
            : 'pending',
        createdAt: typeof d.createdAt === 'string' ? d.createdAt : new Date().toISOString(),
        sentAt: typeof d.sentAt === 'string' ? d.sentAt : undefined,
        gmailMessageId: typeof d.gmailMessageId === 'string' ? d.gmailMessageId : undefined,
        error: typeof d.error === 'string' ? d.error : undefined,
      });
    }
    return { deliveries };
  } catch {
    return { deliveries: [] };
  }
}

export function loadDeliveryStoreFromJson(text: string): DeliveryStore {
  try {
    return loadDeliveryStoreFromObject(JSON.parse(text));
  } catch {
    return { deliveries: [] };
  }
}

export function serializeDeliveryStore(store: DeliveryStore): string {
  return JSON.stringify(store, null, 2) + '\n';
}
