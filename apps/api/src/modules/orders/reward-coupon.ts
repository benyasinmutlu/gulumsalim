import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { coupons, customers, orders } from "../../db/schema/index";
import { outer } from "../../lib/sql-helpers";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Queryable = Pick<typeof db, "select">;

// Owner kuralı (2026-11-30): üye müşteri her BAŞARILI (ödenmiş) alışverişten
// sonra bir sonraki alışverişinde geçerli, kişiye özel, tek kullanımlık %5
// indirim kuponu kazanır. Süresi yoktur; indirimi platform karşılar (satıcı
// hakedişi kupon öncesi kalem tutarından hesaplanır - mevcut kupon davranışı).
// Misafirler kupon kazanamaz ve kullanamaz.
export const REWARD_COUPON_PERCENT = 5;
export const REWARD_COUPON_PREFIX = "GS5-";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateRewardCouponCode(bytes: Buffer = randomBytes(8)): string {
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return `${REWARD_COUPON_PREFIX}${code}`;
}

// Ödeme pending->paid geçişiyle AYNI transaction'da çağrılır (bkz.
// order.repository.ts markOrderPaid); geçiş tek seferlik olduğundan ve
// coupons.source_order_id UNIQUE olduğundan aynı sipariş için ikinci kupon
// oluşamaz. Kupon üretimi ödeme kaydını ASLA bozmamalı: iç savepoint içinde
// çalışır, hata yalnız yutulur (kupon kaybı, ödeme geri alınmasından iyidir).
export async function issueRewardCouponTx(tx: Tx, orderId: number, customerId: number): Promise<string | null> {
  try {
    return await tx.transaction(async (sp) => {
      const [customer] = await sp
        .select({ isGuest: customers.isGuest })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
      if (!customer || customer.isGuest) return null;
      const [row] = await sp
        .insert(coupons)
        .values({
          code: generateRewardCouponCode(),
          type: "percent",
          value: REWARD_COUPON_PERCENT.toFixed(2),
          maxUsesTotal: 1,
          maxUsesPerCustomer: 1,
          isActive: true,
          isFeatured: false,
          customerId,
          sourceOrderId: orderId,
        })
        .onConflictDoNothing()
        .returning({ code: coupons.code });
      return row?.code ?? null;
    });
  } catch (err) {
    console.error("[reward-coupon] issue failed", { orderId, err });
    return null;
  }
}

// Kaynak sipariş tamamen iptal/iade olduysa ödül kuponu kullanılamaz: hiç
// iptal/iade edilmemiş kalemi kalmamış ya da ödemesi iade edilmiş sipariş.
export function voidSourceOrderSql() {
  return sql`(
    ${outer(orders.paymentStatus)} = 'refunded'
    OR NOT EXISTS (
      SELECT 1 FROM "order_items" oi
      WHERE oi.order_id = ${outer(orders.id)} AND oi.vendor_status NOT IN ('cancelled', 'refunded')
    )
  )`;
}

export async function isRewardSourceOrderVoid(q: Queryable, sourceOrderId: number): Promise<boolean> {
  const [row] = await q
    .select({ isVoid: sql<boolean>`${voidSourceOrderSql()}` })
    .from(orders)
    .where(eq(orders.id, sourceOrderId))
    .limit(1);
  return row ? Boolean(row.isVoid) : true;
}

// Kaynak sipariş boşa düştüyse henüz kullanılmamış ödül kuponu kalıcı olarak
// pasifleştirilir (Kuponlarım listesinden de düşer).
export async function revokeRewardCouponIfSourceVoid(couponId: number, sourceOrderId: number): Promise<boolean> {
  if (!(await isRewardSourceOrderVoid(db, sourceOrderId))) return false;
  await db
    .update(coupons)
    .set({ isActive: false })
    .where(and(eq(coupons.id, couponId), eq(coupons.usedCount, 0)));
  return true;
}

export interface CustomerCouponView {
  code: string;
  type: "percent" | "fixed";
  value: string;
  minOrderAmount: string | null;
  sourceOrderNumber: string | null;
  createdAt: Date;
}

// Hesabım > Kuponlarım: müşteriye özel, aktif, kullanılmamış ve kaynağı
// boşa düşmemiş kuponlar.
export async function listCustomerActiveCoupons(customerId: number): Promise<CustomerCouponView[]> {
  return db
    .select({
      code: coupons.code,
      type: coupons.type,
      value: coupons.value,
      minOrderAmount: coupons.minOrderAmount,
      sourceOrderNumber: orders.orderNumber,
      createdAt: coupons.createdAt,
    })
    .from(coupons)
    .leftJoin(orders, eq(orders.id, coupons.sourceOrderId))
    .where(and(
      eq(coupons.customerId, customerId),
      eq(coupons.isActive, true),
      or(isNull(coupons.maxUsesTotal), lt(coupons.usedCount, coupons.maxUsesTotal)),
      or(isNull(coupons.endsAt), gt(coupons.endsAt, sql`now()`)),
      or(isNull(coupons.sourceOrderId), sql`NOT ${voidSourceOrderSql()}`),
    ))
    .orderBy(desc(coupons.createdAt));
}

// Sipariş sonucu sayfası / onay e-postası: bu siparişin doğurduğu ödül kuponu.
export async function findRewardCouponForOrder(orderId: number): Promise<{ code: string; value: string; usable: boolean } | null> {
  const [row] = await db
    .select({ code: coupons.code, value: coupons.value, isActive: coupons.isActive, usedCount: coupons.usedCount })
    .from(coupons)
    .where(eq(coupons.sourceOrderId, orderId))
    .limit(1);
  if (!row) return null;
  return { code: row.code, value: row.value, usable: row.isActive && row.usedCount === 0 };
}

// Hesap silinince kullanılmamış kişisel kuponlar pasifleşir.
export async function deactivateCustomerCouponsTx(tx: Tx, customerId: number): Promise<void> {
  await tx.update(coupons).set({ isActive: false }).where(eq(coupons.customerId, customerId));
}

// Yardımcı (testler ve admin listesi için): ödül kuponu mu?
export function isRewardCoupon(coupon: { sourceOrderId: number | null }): boolean {
  return coupon.sourceOrderId !== null;
}

