import { and, desc, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { db } from "../../db/client";
import { coupons, couponRedemptions, customers, orders } from "../../db/schema/index";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Queryable = Pick<typeof db, "select">;

// bkz. satın alma denetimi PF-13/PF-14: müşteri başına kupon limiti
// customerId'ye bağlıydı; her yeni misafir e-postası (büyük/küçük harf
// varyantı ya da "ad+1@" etiketi dahil) yeni bir müşteri satırı açtığı için
// limit sıfırlanıyordu. Limit artık normalize e-postaya göre sayılır:
// küçük harf, boşluksuz, yerel kısımdaki "+etiket" atılmış. Tamamen farklı
// e-posta adresleriyle tekrar kullanım bu yolla engellenemez (bkz. rapor).
export function canonicalEmailSql(column: PgColumn | SQL): SQL {
  return sql`regexp_replace(lower(trim(${column})), ${"\\+[^@]*@"}, '@')`;
}

export function canonicalEmail(email: string): string {
  return email.trim().toLowerCase().replace(/\+[^@]*@/, "@");
}

async function customerEmailKey(q: Queryable, customerId: number): Promise<string | null> {
  const [row] = await q.select({ email: customers.email }).from(customers).where(eq(customers.id, customerId)).limit(1);
  return row ? canonicalEmail(row.email) : null;
}

function sameBuyer(customerId: number, emailKey: string | null): SQL {
  return emailKey
    ? or(eq(customers.id, customerId), sql`${canonicalEmailSql(customers.email)} = ${emailKey}`)!
    : eq(customers.id, customerId);
}

// Owner kuralı + PF-13: kuponlar yalnız üye (misafir olmayan) müşterilere açıktır.
export async function isMemberCustomer(customerId: number | undefined): Promise<boolean> {
  if (!customerId) return false;
  const [row] = await db.select({ isGuest: customers.isGuest }).from(customers).where(eq(customers.id, customerId)).limit(1);
  return Boolean(row && !row.isGuest);
}

export async function findCouponByCode(code: string) {
  const [row] = await db
    .select()
    .from(coupons)
    .where(eq(coupons.code, code.trim().toUpperCase()))
    .limit(1);
  return row ?? null;
}

// Anasayfadaki "İlk Alışverişine Özel İndirim" kartı için - admin'in
// isFeatured işaretlediği, hâlâ aktif/süresi geçmemiş TEK kuponu döner.
export async function findFeaturedActiveCoupon() {
  const now = new Date();
  const candidates = await db
    .select()
    .from(coupons)
    .where(and(eq(coupons.isFeatured, true), eq(coupons.isActive, true)))
    .orderBy(desc(coupons.createdAt))
    .limit(5);
  // startsAt/endsAt kontrolü burada (SQL'de değil) yapılır - en fazla 5
  // adaylık küçük bir liste için basit/okunur kalsın diye.
  return candidates.find((c) => (!c.startsAt || c.startsAt <= now) && (!c.endsAt || c.endsAt >= now)) ?? null;
}

export async function countCustomerRedemptions(couponId: number, customerId: number) {
  const emailKey = await customerEmailKey(db, customerId);
  const rows = await db
    .select({ id: couponRedemptions.id })
    .from(couponRedemptions)
    .innerJoin(customers, eq(customers.id, couponRedemptions.customerId))
    .where(and(eq(couponRedemptions.couponId, couponId), sameBuyer(customerId, emailKey)));
  return rows.length;
}

// Ödeme GERÇEKTEN başarılı olunca çağrılır (bkz. checkout.service.ts
// handlePaymentCallback) - vendor_earnings/behavioral event'lerle aynı
// prensip, sipariş oluşturma anında değil.
export async function reserveCouponUse(tx: Tx, couponId: number, customerId: number): Promise<boolean> {
  const rows = await tx
    .update(coupons)
    .set({ usedCount: sql`${coupons.usedCount} + 1` })
    .where(and(eq(coupons.id, couponId), or(isNull(coupons.maxUsesTotal), lt(coupons.usedCount, coupons.maxUsesTotal))))
    .returning({ id: coupons.id, maxUsesPerCustomer: coupons.maxUsesPerCustomer });
  if (rows.length !== 1) return false;

  // Yukaridaki UPDATE kupon satirini kilitler. Ayni kuponla eszamanli iki
  // checkout bu noktadan seri gecer; dolayisiyla pending siparisler dahil
  // musteri limiti TOCTOU yarisi olmadan denetlenir. Bu transaction rollback
  // olursa usedCount artisi ve siparis de birlikte geri alinir.
  // bkz. PF-13: aynı normalize e-postaya sahip tüm müşteri satırları
  // (üye + misafir varyantları) tek alıcı sayılır.
  const emailKey = await customerEmailKey(tx, customerId);
  const [usage] = await tx
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(and(
      eq(orders.couponId, couponId),
      sameBuyer(customerId, emailKey),
      inArray(orders.paymentStatus, ["pending", "paid", "refunded"]),
    ));
  return (usage?.count ?? 0) <= rows[0]!.maxUsesPerCustomer;
}

export async function releaseCouponUse(tx: Tx, couponId: number): Promise<void> {
  await tx
    .update(coupons)
    .set({ usedCount: sql`GREATEST(${coupons.usedCount} - 1, 0)` })
    .where(eq(coupons.id, couponId));
}

export async function recordCouponRedemption(couponId: number, customerId: number, orderId: number) {
  await db.insert(couponRedemptions).values({ couponId, customerId, orderId });
}

// Admin kupon listesi: kişiye özel ödül kuponları (her ödenmiş siparişte bir
// tane) listeyi boğmasın diye yalnız genel (admin) kuponlar döner.
export async function listCoupons() {
  return db.select().from(coupons).where(isNull(coupons.customerId)).orderBy(desc(coupons.createdAt));
}

export async function createCoupon(data: {
  code: string;
  type: "percent" | "fixed";
  value: string;
  minOrderAmount?: string;
  maxUsesTotal?: number;
  maxUsesPerCustomer: number;
  startsAt?: Date;
  endsAt?: Date;
  isActive: boolean;
  isFeatured: boolean;
}) {
  const [row] = await db
    .insert(coupons)
    .values({ ...data, code: data.code.trim().toUpperCase() })
    .returning();
  return row!;
}

export async function updateCoupon(
  id: number,
  data: Partial<{
    type: "percent" | "fixed";
    value: string;
    minOrderAmount: string | null;
    maxUsesTotal: number | null;
    maxUsesPerCustomer: number;
    startsAt: Date | null;
    endsAt: Date | null;
    isActive: boolean;
    isFeatured: boolean;
  }>,
) {
  const [row] = await db.update(coupons).set(data).where(eq(coupons.id, id)).returning();
  return row ?? null;
}
