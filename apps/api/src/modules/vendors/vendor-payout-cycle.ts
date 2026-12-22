// =============================================================================
// 15 günlük dönemsel hakediş (satıcı komisyon ve ödeme politikası §3)
// =============================================================================
// Her ayın 1-15'i "A", 16-sonu "B" dönemidir (Europe/Istanbul). Zamanlayıcı
// (15 dakikada bir) dönem içinde her satıcı için: açık kesintiler ödenebilir
// bakiyeden mahsup edilir, kalan bakiye asgari tutarı (50 TL) geçiyor ve IBAN
// hazırsa bekleyen (admin onaylı) bir ödeme talebi oluşturulur. Dönem başına
// tek CANLI (bekleyen/ödenmiş) talep vardır (uniq_vendor_payout_period, 0104
// itibarıyla reddedilenler hariç); bakiye dönem ortasında 50 TL'yi geçerse
// talep o an oluşur. Reddedilen talep dönemi kilitlemez: satıcı elle yeniden
// talep edebilir; otomatik tur ise aynı IBAN'a tekrar talep açmaz (aynı
// gerekçeyle 15 dakikada bir yeniden reddedilmesin), ancak satıcı red
// sonrasında banka hesabını değiştirdiyse yeniden dener. IBAN güvenlik bekleme
// süresindeki satıcı aynı dönemin sonraki turlarında tekrar denenir.
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { vendorAdjustments, vendorPayouts, vendors } from "../../db/schema/index";
import { normalizeIban } from "../../lib/iban";
import { isUniqueViolation } from "../../lib/pg-errors";
import { formatKurus, toKurus } from "../accounting/accounting-money";
import { createNotification } from "../notifications/notifications.repository";
import { linkSettledAdjustmentsToPayoutTx, settleOpenAdjustmentsTx } from "./vendor-adjustments";

export const MIN_PAYOUT_KURUS = 5_000n; // vendor-finance.schemas.ts asgari talep (50 TL) ile aynı
const BANK_ACCOUNT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const ISTANBUL_OFFSET_MS = 3 * 60 * 60 * 1000; // Türkiye 2016'dan beri sabit UTC+3

export function istanbulDateParts(date: Date) {
  const shifted = new Date(date.getTime() + ISTANBUL_OFFSET_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

export function payoutPeriodKey(date: Date): string {
  const { year, month, day } = istanbulDateParts(date);
  return `${year}-${String(month).padStart(2, "0")}-${day <= 15 ? "A" : "B"}`;
}

export function payoutPeriodLabel(periodKey: string): string {
  const [year, month, half] = periodKey.split("-");
  return `${month}.${year} ${half === "A" ? "1." : "2."} dönem`;
}

// Bir sonraki dönemin başlangıcı: ayın 16'sı ya da sonraki ayın 1'i, 00:00
// İstanbul. Bu dönemin talebi oluştuysa yeni bakiye en erken bu anda ödemeye
// hazırlanır.
export function nextPayoutPeriodStart(date: Date): Date {
  const { year, month, day } = istanbulDateParts(date);
  const [nextYear, nextMonth, nextDay] = day <= 15 ? [year, month, 16] : month === 12 ? [year + 1, 1, 1] : [year, month + 1, 1];
  return new Date(Date.UTC(nextYear, nextMonth - 1, nextDay) - ISTANBUL_OFFSET_MS);
}

// Otomatik dönem talebinin notu; elle talepte satıcının kendi notu (ya da
// boş) durur. Listede "otomatik" / "satıcı talebi" ayrımı buradan yapılır.
export function automaticPayoutNote(periodKey: string): string {
  return `Dönemsel hakediş (${payoutPeriodLabel(periodKey)})`;
}

export function isAutomaticPayout(row: { periodKey: string | null; note: string | null }): boolean {
  return row.periodKey !== null && row.note === automaticPayoutNote(row.periodKey);
}

// Otomatik tur bu dönem için talep açmayacak mı? Canlı talep var ya da
// reddedilen talepten sonra banka hesabı değişmedi (bkz. dosya başı).
const periodBlocksAutoPayoutSql = (periodKey: string) => sql`(
  EXISTS (
    SELECT 1 FROM "vendor_payouts" vp
    WHERE vp.vendor_id = "vendors"."id" AND vp.period_key = ${periodKey} AND vp.status <> 'rejected'
  )
  OR EXISTS (
    SELECT 1 FROM "vendor_payouts" vp
    WHERE vp.vendor_id = "vendors"."id" AND vp.period_key = ${periodKey} AND vp.status = 'rejected'
      AND ("vendors"."bank_account_changed_at" IS NULL OR vp.processed_at IS NULL
        OR vp.processed_at >= "vendors"."bank_account_changed_at")
  )
)`;

// runPayoutCycle'ın aday elemesiyle aynı kural, tek satıcı için (test ve
// teşhis amaçlı).
export async function isAutoPayoutBlocked(vendorId: number, periodKey: string): Promise<boolean> {
  const [row] = await db
    .select({ blocked: sql<boolean>`${periodBlocksAutoPayoutSql(periodKey)}` })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1);
  return row?.blocked === true;
}

export interface VendorPayoutPeriodState {
  periodKey: string;
  periodLabel: string;
  // Bu dönemin bitişi = bir sonraki dönemin başlangıcı (ISO).
  nextPeriodStartsAt: string;
  // Bu dönemin canlı (bekleyen/ödenmiş) talebi; varsa dönemde yeni talep olmaz.
  livePayout: { id: number; amount: string; status: "pending" | "paid"; requestedAt: string; automatic: boolean } | null;
  // Canlı talep yoksa bu dönemde en son reddedilen talep (gerekçesiyle).
  rejectedPayout: { id: number; amount: string; rejectionReason: string | null; processedAt: string | null } | null;
  // Otomatik tur bu dönem talep açabilir mi (canlı talep yok ve red sonrası
  // banka hesabı değiştiyse ya da hiç red yoksa).
  autoPayoutPossible: boolean;
}

export async function getVendorPayoutPeriodState(vendorId: number, now = new Date()): Promise<VendorPayoutPeriodState> {
  const periodKey = payoutPeriodKey(now);
  const [rows, [vendor]] = await Promise.all([
    db
      .select({
        id: vendorPayouts.id,
        amount: vendorPayouts.amount,
        status: vendorPayouts.status,
        note: vendorPayouts.note,
        periodKey: vendorPayouts.periodKey,
        requestedAt: vendorPayouts.requestedAt,
        processedAt: vendorPayouts.processedAt,
        rejectionReason: vendorPayouts.rejectionReason,
      })
      .from(vendorPayouts)
      .where(and(eq(vendorPayouts.vendorId, vendorId), eq(vendorPayouts.periodKey, periodKey)))
      .orderBy(desc(vendorPayouts.requestedAt), desc(vendorPayouts.id)),
    db.select({ bankAccountChangedAt: vendors.bankAccountChangedAt }).from(vendors).where(eq(vendors.id, vendorId)).limit(1),
  ]);
  return describePayoutPeriod(periodKey, now, rows, vendor?.bankAccountChangedAt ?? null);
}

export function describePayoutPeriod(
  periodKey: string,
  now: Date,
  rows: {
    id: number;
    amount: string;
    status: "pending" | "paid" | "rejected";
    note: string | null;
    periodKey: string | null;
    requestedAt: Date;
    processedAt: Date | null;
    rejectionReason: string | null;
  }[],
  bankAccountChangedAt: Date | null,
): VendorPayoutPeriodState {
  const live = rows.find((row) => row.status !== "rejected");
  const rejected = live ? undefined : rows.find((row) => row.status === "rejected");
  const rejectionBlocksAuto = Boolean(rejected)
    && (!bankAccountChangedAt || !rejected!.processedAt || rejected!.processedAt.getTime() >= bankAccountChangedAt.getTime());
  return {
    periodKey,
    periodLabel: payoutPeriodLabel(periodKey),
    nextPeriodStartsAt: nextPayoutPeriodStart(now).toISOString(),
    livePayout: live
      ? {
        id: live.id,
        amount: live.amount,
        status: live.status as "pending" | "paid",
        requestedAt: live.requestedAt.toISOString(),
        automatic: isAutomaticPayout(live),
      }
      : null,
    rejectedPayout: rejected
      ? { id: rejected.id, amount: rejected.amount, rejectionReason: rejected.rejectionReason, processedAt: rejected.processedAt?.toISOString() ?? null }
      : null,
    autoPayoutPossible: !live && !rejectionBlocksAuto,
  };
}

export interface PayoutCycleResult {
  periodKey: string;
  created: number;
  skipped: number;
}

export async function runPayoutCycle(now = new Date()): Promise<PayoutCycleResult> {
  const periodKey = payoutPeriodKey(now);
  // Aday satıcılar: bakiyesi ya da açık kesintisi olanlar; bu dönem için
  // canlı talebi olanlar (ve aynı IBAN'la reddedilenler) elenir. Yasaklı
  // (taklit/ihlal) satıcıların ödemesi politika §6 gereği admin kararıyla yapılır.
  const candidates = await db
    .select({ id: vendors.id })
    .from(vendors)
    .where(and(
      inArray(vendors.status, ["active", "suspended", "closed"]),
      or(
        gt(vendors.walletBalance, "0"),
        sql`EXISTS (SELECT 1 FROM "vendor_adjustments" va WHERE va.vendor_id = "vendors"."id" AND va.status = 'open')`,
      ),
      sql`NOT ${periodBlocksAutoPayoutSql(periodKey)}`,
    ));

  let created = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    try {
      const result = await createPeriodPayoutForVendor(candidate.id, periodKey, now);
      if (result) created++;
      else skipped++;
    } catch (error) {
      if (isUniqueViolation(error)) {
        skipped++;
        continue;
      }
      throw error;
    }
  }
  return { periodKey, created, skipped };
}

export async function createPeriodPayoutForVendor(vendorId: number, periodKey: string, now = new Date()) {
  const payout = await db.transaction(async (tx) => {
    const settlement = await settleOpenAdjustmentsTx(tx, vendorId);
    const [vendor] = await tx
      .select({
        walletBalance: vendors.walletBalance,
        bankIban: vendors.bankIban,
        bankAccountHolder: vendors.bankAccountHolder,
        bankAccountChangedAt: vendors.bankAccountChangedAt,
      })
      .from(vendors)
      .where(eq(vendors.id, vendorId))
      .limit(1);
    if (!vendor) return null;
    const wallet = toKurus(vendor.walletBalance) ?? 0n;
    const cooling = vendor.bankAccountChangedAt
      && vendor.bankAccountChangedAt.getTime() + BANK_ACCOUNT_COOLDOWN_MS > now.getTime();
    if (wallet < MIN_PAYOUT_KURUS || !vendor.bankIban || !vendor.bankAccountHolder || cooling) {
      // Kesinti mahsubu yine kalıcıdır; talep bir sonraki turda/dönemde.
      return null;
    }
    const amount = formatKurus(wallet);
    await tx
      .update(vendors)
      .set({ walletBalance: sql`${vendors.walletBalance} - ${amount}` })
      .where(eq(vendors.id, vendorId));
    const [row] = await tx
      .insert(vendorPayouts)
      .values({
        vendorId,
        amount,
        // 0104 öncesi boşluklu/küçük harfli kaydedilmiş IBAN da talepte
        // normalize görünür (admin havalesi için).
        iban: normalizeIban(vendor.bankIban),
        accountHolder: vendor.bankAccountHolder.trim(),
        note: automaticPayoutNote(periodKey),
        status: "pending",
        periodKey,
        deductedAmount: settlement.deducted,
      })
      .returning();
    if (!row) throw new Error("Dönemsel ödeme talebi oluşturulamadı");
    await linkSettledAdjustmentsToPayoutTx(tx, settlement.settledIds, row.id);
    return row;
  });
  if (payout) {
    const deducted = Number(payout.deductedAmount);
    await createNotification(
      vendorId,
      "payout_scheduled",
      "Dönemsel Hakediş Hazırlandı",
      `${payoutPeriodLabel(periodKey)} hakedişiniz ${Number(payout.amount).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺ olarak hazırlandı${deducted > 0 ? ` (${deducted.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺ kesinti mahsup edildi)` : ""}. Onaydan sonra IBAN hesabınıza aktarılır.`,
      "/satici/panel/finans",
    ).catch(() => undefined);
  }
  return payout;
}

// Raporlama: dönemde mahsup edilen kesinti (bilgi amaçlı).
export async function countOpenAdjustments(vendorId: number) {
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(vendorAdjustments)
    .where(and(eq(vendorAdjustments.vendorId, vendorId), eq(vendorAdjustments.status, "open")));
  return row?.count ?? 0;
}
