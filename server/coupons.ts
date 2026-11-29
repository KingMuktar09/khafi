// Store coupons — admin-created discount codes for the book store.
//
// A coupon is: code (e.g. GHAYB10), discount as % off or flat Rs off,
// expiry date, max total uses, max uses per buyer, and which books it
// applies to (empty = all books). One coupon per order.
//
// Rules enforced HERE, server-side, never in the browser:
//   - The browser never sets the price. Order creation re-validates
//     the coupon and recomputes the discount from the book's real
//     price. A forged discount is impossible: the amount in the UPI
//     QR comes from the server.
//   - Usage counts update ONLY on verified payment (in the fulfillment
//     path). A failed, expired or cancelled order never burns a use.
//   - Expired, disabled, used-up, or wrong-book coupons are rejected
//     with a clear message.
//   - Per-buyer limit is keyed by the buyer's normalized contact
//     (email lowercased, or WhatsApp digits) — counted across VERIFIED
//     orders only.
//
// Storage: same pattern as server/payments.ts — the durable copy is
// data/coupons.json (admin writes go through the same durable-save
// path). A Supabase table is the documented next step, not built yet.

export type CouponKind = 'percent' | 'flat';

export interface Coupon {
  /** Stable id, e.g. "cpn_9f2c…". Never the code itself. */
  id: string;
  /** Uppercase code, e.g. "GHAYB10". Looked up case-insensitively. */
  code: string;
  kind: CouponKind;
  /** Percent: 1-100. Flat: discount in integer paise. */
  value: number;
  /** Book ids this coupon applies to. Empty = all books. */
  bookIds: string[];
  /** ISO expiry, or undefined = never expires. */
  expiresAt?: string;
  /** Max total uses, or null/undefined = unlimited. */
  maxUses?: number | null;
  /** Max uses per buyer (by contact), or null/undefined = unlimited. */
  maxUsesPerBuyer?: number | null;
  /** Disabled coupons never validate. */
  enabled: boolean;
  /** Verified-payment uses so far. */
  uses: number;
  /** True for the built-in test coupons (TEST10, TESTFLAT20). */
  test?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CouponStore {
  coupons: Coupon[];
}

/** The smallest payable amount: a discount never makes a book free —
 *  the UPI QR needs a real amount, and a Rs 0 order cannot be
 *  attributed. */
export const MIN_COUPON_FINAL_PAISE = 100;

export function normalizeCouponCode(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function newCouponId(): string {
  try {
    const uuid = (globalThis as any)?.crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid) return `cpn_${uuid.replace(/-/g, '').slice(0, 16)}`;
  } catch {}
  return `cpn_${Date.now().toString(36)}${Math.floor(Math.random() * 0xffffffff).toString(16)}`;
}

/**
 * Discount in integer paise for a price. Percent rounds DOWN so the
 * buyer never pays a fraction of a paise more than the coupon promises.
 * Flat is capped so the final price never drops below Rs 1.
 */
export function computeDiscountPaise(pricePaise: number, coupon: Coupon): number {
  if (!Number.isInteger(pricePaise) || pricePaise <= 0) return 0;
  if (coupon.kind === 'percent') {
    const pct = Math.min(100, Math.max(1, Math.floor(coupon.value)));
    return Math.floor((pricePaise * pct) / 100);
  }
  const flat = Math.max(0, Math.floor(coupon.value));
  return Math.min(flat, Math.max(0, pricePaise - MIN_COUPON_FINAL_PAISE));
}

export function couponFinalPaise(pricePaise: number, coupon: Coupon): number {
  return Math.max(MIN_COUPON_FINAL_PAISE, pricePaise - computeDiscountPaise(pricePaise, coupon));
}

export function isCouponExpired(coupon: Coupon, nowMs: number = Date.now()): boolean {
  if (!coupon.expiresAt) return false;
  const exp = Date.parse(coupon.expiresAt);
  return Number.isFinite(exp) && exp <= nowMs;
}

export function couponUsesLeft(coupon: Coupon): number | null {
  if (coupon.maxUses === null || coupon.maxUses === undefined) return null;
  return Math.max(0, coupon.maxUses - coupon.uses);
}

export type CouponCheck =
  | { ok: true; discountPaise: number; finalPaise: number }
  | { ok: false; error: string };

/** Type guard for a failed coupon check. The repo's tsconfig has no
 *  strictNullChecks, so `if (!check.ok)` does NOT narrow the union —
 *  use this guard instead of reading `check.error` after a plain
 *  `!check.ok` test. */
export function isCouponCheckFailure(check: CouponCheck): check is { ok: false; error: string } {
  return !check.ok;
}

/**
 * Validate a coupon for one order. Pure function — the order route
 * and the preview route share it, so the browser can never get a
 * different answer than the server enforces. `priorUsesByBuyer` is
 * the count of VERIFIED orders this buyer already used this coupon
 * for (0 when unknown — the route counts it from the order store).
 */
export function validateCouponForOrder(
  coupon: Coupon | null | undefined,
  input: {
    bookId: string;
    pricePaise: number;
    priorUsesByBuyer?: number;
    nowMs?: number;
  }
): CouponCheck {
  const nowMs = input.nowMs ?? Date.now();
  if (!coupon) return { ok: false, error: 'No coupon with that code.' };
  if (!coupon.enabled) return { ok: false, error: 'This coupon is disabled.' };
  if (isCouponExpired(coupon, nowMs)) return { ok: false, error: 'This coupon has expired.' };
  if (coupon.bookIds && coupon.bookIds.length > 0 && !coupon.bookIds.includes(input.bookId)) {
    return { ok: false, error: 'This coupon does not apply to this book.' };
  }
  const left = couponUsesLeft(coupon);
  if (left !== null && left <= 0) return { ok: false, error: 'This coupon has been used up.' };
  const perBuyer = coupon.maxUsesPerBuyer;
  if (
    perBuyer !== null &&
    perBuyer !== undefined &&
    (input.priorUsesByBuyer ?? 0) >= perBuyer
  ) {
    return { ok: false, error: 'You have already used this coupon the maximum times.' };
  }
  if (!Number.isInteger(input.pricePaise) || input.pricePaise <= 0) {
    return { ok: false, error: 'This book has no price set.' };
  }
  const discountPaise = computeDiscountPaise(input.pricePaise, coupon);
  if (discountPaise <= 0) return { ok: false, error: 'This coupon gives no discount on this book.' };
  return {
    ok: true,
    discountPaise,
    finalPaise: couponFinalPaise(input.pricePaise, coupon),
  };
}

export function findCouponByCode(coupons: Coupon[], code: string): Coupon | null {
  const wanted = normalizeCouponCode(code);
  if (!wanted) return null;
  return coupons.find((c) => normalizeCouponCode(c.code) === wanted) || null;
}

/** Public view for the admin list: everything except nothing hidden
 *  (coupons hold no secrets — the code itself is meant to be shared).
 *  Adds usesLeft for the admin page. */
export function publicCouponView(coupon: Coupon): Record<string, unknown> {
  return {
    id: coupon.id,
    code: coupon.code,
    kind: coupon.kind,
    value: coupon.value,
    bookIds: coupon.bookIds || [],
    expiresAt: coupon.expiresAt || '',
    maxUses: coupon.maxUses ?? null,
    maxUsesPerBuyer: coupon.maxUsesPerBuyer ?? null,
    enabled: coupon.enabled,
    uses: coupon.uses,
    usesLeft: couponUsesLeft(coupon),
    test: Boolean(coupon.test),
    createdAt: coupon.createdAt,
    updatedAt: coupon.updatedAt,
  };
}

export function sortCouponsNewestFirst(coupons: Coupon[]): Coupon[] {
  return [...coupons].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function createCouponRecord(input: {
  code: string;
  kind: CouponKind;
  value: number;
  bookIds?: string[];
  expiresAt?: string;
  maxUses?: number | null;
  maxUsesPerBuyer?: number | null;
  test?: boolean;
}): { coupon: Coupon; error?: string } {
  const code = normalizeCouponCode(input.code);
  if (!code || code.length < 3 || code.length > 20) {
    return { coupon: null as unknown as Coupon, error: 'Coupon code must be 3 to 20 letters or numbers.' };
  }
  if (input.kind !== 'percent' && input.kind !== 'flat') {
    return { coupon: null as unknown as Coupon, error: 'Discount must be percent or flat.' };
  }
  if (input.kind === 'percent' && (!Number.isFinite(input.value) || input.value < 1 || input.value > 100)) {
    return { coupon: null as unknown as Coupon, error: 'Percent off must be 1 to 100.' };
  }
  if (input.kind === 'flat' && (!Number.isFinite(input.value) || input.value < 100)) {
    return { coupon: null as unknown as Coupon, error: 'Flat off must be at least Rs 1 (100 paise).' };
  }
  const now = new Date().toISOString();
  const coupon: Coupon = {
    id: newCouponId(),
    code,
    kind: input.kind,
    value: Math.floor(input.value),
    bookIds: Array.isArray(input.bookIds)
      ? input.bookIds.map((b) => String(b).trim()).filter(Boolean)
      : [],
    expiresAt:
      typeof input.expiresAt === 'string' && input.expiresAt.trim()
        ? new Date(input.expiresAt.trim()).toISOString()
        : undefined,
    maxUses:
      input.maxUses === null || input.maxUses === undefined
        ? null
        : Math.max(1, Math.floor(input.maxUses)),
    maxUsesPerBuyer:
      input.maxUsesPerBuyer === null || input.maxUsesPerBuyer === undefined
        ? null
        : Math.max(1, Math.floor(input.maxUsesPerBuyer)),
    enabled: true,
    uses: 0,
    test: Boolean(input.test),
    createdAt: now,
    updatedAt: now,
  };
  if (coupon.expiresAt && Number.isNaN(Date.parse(coupon.expiresAt))) {
    return { coupon: null as unknown as Coupon, error: 'Expiry date is not a valid date.' };
  }
  return { coupon };
}

/** Parse a stored store object (from JSON) into a clean CouponStore.
 *  Bad rows are dropped, never trusted. */
export function loadCouponStoreFromObject(obj: unknown): CouponStore {
  try {
    const list = Array.isArray((obj as any)?.coupons) ? (obj as any).coupons : [];
    const coupons: Coupon[] = [];
    for (const c of list) {
      if (!c || typeof c.id !== 'string' || typeof c.code !== 'string') continue;
      if (c.kind !== 'percent' && c.kind !== 'flat') continue;
      if (!Number.isFinite(c.value) || c.value <= 0) continue;
      coupons.push({
        id: c.id,
        code: normalizeCouponCode(c.code),
        kind: c.kind,
        value: Math.floor(c.value),
        bookIds: Array.isArray(c.bookIds) ? c.bookIds.filter((b: any) => typeof b === 'string') : [],
        expiresAt: typeof c.expiresAt === 'string' && c.expiresAt ? c.expiresAt : undefined,
        maxUses: Number.isFinite(c.maxUses) ? Math.max(1, Math.floor(c.maxUses)) : null,
        maxUsesPerBuyer: Number.isFinite(c.maxUsesPerBuyer)
          ? Math.max(1, Math.floor(c.maxUsesPerBuyer))
          : null,
        enabled: c.enabled !== false,
        uses: Number.isFinite(c.uses) ? Math.max(0, Math.floor(c.uses)) : 0,
        test: Boolean(c.test),
        createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date().toISOString(),
        updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : new Date().toISOString(),
      });
    }
    return { coupons };
  } catch {
    return { coupons: [] };
  }
}

export function loadCouponStoreFromJson(text: string): CouponStore {
  try {
    return loadCouponStoreFromObject(JSON.parse(text));
  } catch {
    return { coupons: [] };
  }
}

export function serializeCouponStore(store: CouponStore): string {
  return JSON.stringify(store, null, 2) + '\n';
}

/** Built-in TEST coupons, seeded in data/coupons.json. Clearly marked
 *  test — they are for trying the flow, not for real sales. Muktar
 *  can disable or delete them from the admin page. */
export function seedTestCoupons(nowMs: number = Date.now()): Coupon[] {
  const now = new Date(nowMs).toISOString();
  return [
    {
      id: 'cpn_test10',
      code: 'TEST10',
      kind: 'percent',
      value: 10,
      bookIds: [],
      expiresAt: undefined,
      maxUses: 100,
      maxUsesPerBuyer: 5,
      enabled: true,
      uses: 0,
      test: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'cpn_testflat20',
      code: 'TESTFLAT20',
      kind: 'flat',
      value: 2000,
      bookIds: [],
      expiresAt: undefined,
      maxUses: 100,
      maxUsesPerBuyer: 5,
      enabled: true,
      uses: 0,
      test: true,
      createdAt: now,
      updatedAt: now,
    },
  ];
}
