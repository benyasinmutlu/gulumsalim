import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { vendorPayouts, vendors } from "../../db/schema/index";
import { normalizeIban } from "../../lib/iban";
import { isUniqueViolation } from "../../lib/pg-errors";
import { linkSettledAdjustmentsToPayoutTx, settleOpenAdjustmentsTx } from "./vendor-adjustments";
import { payoutPeriodKey } from "./vendor-payout-cycle";

export class InsufficientBalanceError extends Error {}
export class MissingBankAccountError extends Error {}
export class BankAccountMismatchError extends Error {}
export class BankAccountCoolingOffError extends Error {
  constructor(public availableAt: Date) {
    super("Banka hesabı güvenlik bekleme süresinde");
  }
}
export class PayoutPeriodAlreadyRequestedError extends Error {
  constructor(public periodKey: string) {
    super("Bu dönem için zaten bir ödeme talebi var");
  }
}

const BANK_ACCOUNT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Bakiye kontrolü ve düşümü aynı transaction içinde yapılır - iki eşzamanlı
// ödeme talebinin aynı bakiyeyi iki kez harcaması (race condition)
// mümkün değildir.
// Satıcı ödeme politikası §3: dönem başına tek ödeme. Elle talep de o anki
// 15 günlük döneme (period_key) yazılır; aynı dönemde otomatik ya da elle
// ikinci canlı talep uniq_vendor_payout_period'a takılır, transaction (cüzdan
// düşümü ve kesinti mahsubu dahil) geri alınır. Reddedilen talep dönemi
// kilitlemez (0104).
export async function requestPayout(vendorId: number, amount: number, iban: string, accountHolder: string, note?: string, now = new Date()) {
  const periodKey = payoutPeriodKey(now);
  try {
    return await insertPayoutRequest(vendorId, amount, iban, accountHolder, periodKey, now, note);
  } catch (err) {
    if (isUniqueViolation(err, "uniq_vendor_payout_period")) throw new PayoutPeriodAlreadyRequestedError(periodKey);
    throw err;
  }
}

async function insertPayoutRequest(
  vendorId: number,
  amount: number,
  iban: string,
  accountHolder: string,
  periodKey: string,
  now: Date,
  note?: string,
) {
  return db.transaction(async (tx) => {
    const normalizedAmount = amount.toFixed(2);
    const [vendor] = await tx
      .select({
        id: vendors.id,
        bankIban: vendors.bankIban,
        bankAccountHolder: vendors.bankAccountHolder,
        bankAccountChangedAt: vendors.bankAccountChangedAt,
      })
      .from(vendors)
      .where(eq(vendors.id, vendorId))
      .limit(1)
      .for("update");

    if (!vendor?.bankIban || !vendor.bankAccountHolder) throw new MissingBankAccountError();
    // İki taraf da normalize karşılaştırılır: 0104 öncesi boşluklu/küçük
    // harfle kaydedilmiş IBAN, formdan gelen normalize değerle 409 vermesin.
    const storedIban = normalizeIban(vendor.bankIban);
    const storedHolder = vendor.bankAccountHolder.trim();
    if (storedIban !== normalizeIban(iban) || storedHolder !== accountHolder.trim()) throw new BankAccountMismatchError();
    if (vendor.bankAccountChangedAt) {
      const availableAt = new Date(vendor.bankAccountChangedAt.getTime() + BANK_ACCOUNT_COOLDOWN_MS);
      if (availableAt.getTime() > now.getTime()) throw new BankAccountCoolingOffError(availableAt);
    }

    // Satıcı ödeme politikası §4: açık kesintiler (ceza, AI bedeli, iade geri
    // alımı) talepten önce ödenebilir bakiyeden mahsup edilir.
    const settlement = await settleOpenAdjustmentsTx(tx, vendorId);

    const [debitedVendor] = await tx
      .update(vendors)
      .set({
        walletBalance: sql`${vendors.walletBalance} - ${normalizedAmount}`,
      })
      .where(and(eq(vendors.id, vendorId), gte(vendors.walletBalance, normalizedAmount)))
      .returning({ id: vendors.id });

    if (!debitedVendor) {
      throw new InsufficientBalanceError();
    }

    const [payout] = await tx
      .insert(vendorPayouts)
      .values({ vendorId, amount: normalizedAmount, iban: storedIban, accountHolder: storedHolder, note, status: "pending", periodKey, deductedAmount: settlement.deducted })
      .returning();
    if (!payout) throw new Error("Ödeme talebi oluşturulamadı");
    await linkSettledAdjustmentsToPayoutTx(tx, settlement.settledIds, payout.id);

    return payout;
  });
}
