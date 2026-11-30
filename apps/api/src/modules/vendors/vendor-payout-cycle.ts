// =============================================================================
// 15 günlük dönemsel hakediş (satıcı komisyon ve ödeme politikası §3)
// =============================================================================
// Her ayın 1-15'i "A", 16-sonu "B" dönemidir (Europe/Istanbul). Dönem
// içindeki ilk turda her satıcı için: açık kesintiler ödenebilir bakiyeden
// mahsup edilir, kalan bakiye asgari tutarı (50 TL) geçiyor ve IBAN hazırsa
// bekleyen (admin onaylı) bir ödeme talebi oluşturulur. (vendor_id,
// period_key) benzersiz olduğu için aynı dönemde ikinci otomatik talep
// oluşamaz; IBAN güvenlik bekleme süresindeki satıcı aynı dönemin sonraki
// turlarında tekrar denenir.
import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { vendorAdjustments, vendorPayouts, vendors } from "../../db/schema/index";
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

export interface PayoutCycleResult {
  periodKey: string;
  created: number;
  skipped: number;
}

export async function runPayoutCycle(now = new Date()): Promise<PayoutCycleResult> {
  const periodKey = payoutPeriodKey(now);
  // Aday satıcılar: bakiyesi ya da açık kesintisi olanlar; bu dönem için
  // zaten otomatik talebi olanlar elenir. Yasaklı (taklit/ihlal) satıcıların
  // ödemesi politika §6 gereği admin kararıyla yapılır.
  const candidates = await db
    .select({ id: vendors.id })
    .from(vendors)
    .where(and(
      inArray(vendors.status, ["active", "suspended", "closed"]),
      or(
        gt(vendors.walletBalance, "0"),
        sql`EXISTS (SELECT 1 FROM "vendor_adjustments" va WHERE va.vendor_id = "vendors"."id" AND va.status = 'open')`,
      ),
      sql`NOT EXISTS (SELECT 1 FROM "vendor_payouts" vp WHERE vp.vendor_id = "vendors"."id" AND vp.period_key = ${periodKey})`,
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
        iban: vendor.bankIban,
        accountHolder: vendor.bankAccountHolder,
        note: `Dönemsel hakediş (${payoutPeriodLabel(periodKey)})`,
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
