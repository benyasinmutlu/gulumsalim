import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orderRefunds, orders, vendorEarnings, vendorPayouts, vendors } from "../../db/schema/index";
import { resolveItemRefundAmount } from "../accounting/accounting-money";
import { commissionTable, DEFAULT_COMMISSION_RATE } from "./commission";
import { getVendorBalanceBreakdown, listEarningEscrowStates } from "./vendor-escrow";
import { getVendorPayoutPeriodState, isAutomaticPayout, MIN_PAYOUT_KURUS } from "./vendor-payout-cycle";
import { formatKurus } from "../accounting/accounting-money";

const BANK_ACCOUNT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// bkz. mağaza denetimi VU-23: iade tamamlanınca kazanç kaydı silinmez ama
// net tutar cüzdandan düşülür ve kalem "refunded" olur
// (admin-refunds.repository.ts). Toplamlar bu kazançları saymamalı.
export const earningNotRefunded = ne(orderItems.vendorStatus, "refunded");

export async function getVendorWalletSummary(vendorId: number, now = new Date()) {
  const [vendor] = await db
    .select({
      walletBalance: vendors.walletBalance,
      commissionRate: vendors.commissionRate,
      bankName: vendors.bankName,
      bankIban: vendors.bankIban,
      bankAccountHolder: vendors.bankAccountHolder,
      bankAccountChangedAt: vendors.bankAccountChangedAt,
    })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1);

  const [earningsSum] = await db
    .select({
      totalGross: sql<string>`COALESCE(SUM(${vendorEarnings.grossAmount}), 0)`,
      totalNet: sql<string>`COALESCE(SUM(${vendorEarnings.netAmount}), 0)`,
    })
    .from(vendorEarnings)
    .innerJoin(orderItems, eq(vendorEarnings.orderItemId, orderItems.id))
    .where(and(eq(vendorEarnings.vendorId, vendorId), earningNotRefunded));

  const [paidOutSum] = await db
    .select({ totalPaid: sql<string>`COALESCE(SUM(${vendorPayouts.amount}), 0)` })
    .from(vendorPayouts)
    .where(and(eq(vendorPayouts.vendorId, vendorId), eq(vendorPayouts.status, "paid")));

  // Escrow kırılımı (bkz. vendor-escrow.ts): ödenebilir / cayma süresinde /
  // dondurulmuş / kesintiler / yoldaki kalemler.
  const [breakdown, payoutPeriod] = await Promise.all([
    getVendorBalanceBreakdown(vendorId, now),
    getVendorPayoutPeriodState(vendorId, now),
  ]);
  const override = vendor?.commissionRate !== null && vendor?.commissionRate !== undefined
    ? Number(vendor.commissionRate)
    : null;
  const coolingOffUntil = vendor?.bankAccountChangedAt
    ? new Date(vendor.bankAccountChangedAt.getTime() + BANK_ACCOUNT_COOLDOWN_MS)
    : null;

  return {
    // Ödeme talebinde kullanılabilecek tutar: açık kesintiler düşülmüş cüzdan.
    walletBalance: breakdown.payable,
    balance: breakdown,
    totalGross: earningsSum?.totalGross ?? "0.00",
    totalNet: earningsSum?.totalNet ?? "0.00",
    totalPaidOut: paidOutSum?.totalPaid ?? "0.00",
    pendingEarnings: breakdown.inTransit,
    bankName: vendor?.bankName ?? null,
    bankIban: vendor?.bankIban ?? null,
    bankAccountHolder: vendor?.bankAccountHolder ?? null,
    bankAccountChangedAt: vendor?.bankAccountChangedAt?.toISOString() ?? null,
    // Yeni IBAN'a ödeme bu ana kadar kapalı (24 saat güvenlik beklemesi).
    bankAccountCoolingOffUntil: coolingOffUntil && coolingOffUntil.getTime() > now.getTime() ? coolingOffUntil.toISOString() : null,
    minimumPayout: formatKurus(MIN_PAYOUT_KURUS),
    // 15 günlük dönem: bu dönemin talebi oluştu mu, reddedildi mi, bir
    // sonraki dönem ne zaman başlıyor (bkz. vendor-payout-cycle.ts).
    payoutPeriod,
    // bkz. kullanıcı isteği: "satıcıda ne kadar komisyon alınacak ... önemli" -
    // satıcıya özel oran varsa o, yoksa kategori tablosu (commissionTable).
    commissionRate: override ?? DEFAULT_COMMISSION_RATE,
    commissionOverride: override,
    commissionTable: commissionTable(),
  };
}

export async function listVendorEarnings(vendorId: number) {
  const [rows, states] = await Promise.all([listVendorEarningRows(vendorId), listEarningEscrowStates(vendorId)]);
  return rows.map((row) => {
    const state = states.get(row.id);
    return { ...row, escrowState: state?.state ?? (row.refunded ? "refunded" : "released"), releaseAt: state?.releaseAt ?? null };
  });
}

async function listVendorEarningRows(vendorId: number) {
  return db
    .select({
      id: vendorEarnings.id,
      orderItemId: vendorEarnings.orderItemId,
      orderNumber: orders.orderNumber,
      productName: orderItems.productNameSnapshot,
      netAmount: vendorEarnings.netAmount,
      // Brüt = kalem tutarı - satıcı finansmanlı kampanya indirimi; komisyon
      // bu tutar üzerinden, satın alma anında donmuş oranla alınır.
      grossAmount: vendorEarnings.grossAmount,
      commissionRate: vendorEarnings.commissionRate,
      commissionAmount: vendorEarnings.commissionAmount,
      itemTotal: orderItems.total,
      campaignDiscount: orderItems.campaignDiscount,
      createdAt: vendorEarnings.createdAt,
      // bkz. mağaza denetimi VU-23: iade edilen kazanç listede işaretlenir.
      refunded: sql<boolean>`${orderItems.vendorStatus} = 'refunded'`,
    })
    .from(vendorEarnings)
    .innerJoin(orderItems, eq(vendorEarnings.orderItemId, orderItems.id))
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(eq(vendorEarnings.vendorId, vendorId))
    .orderBy(desc(vendorEarnings.createdAt));
}

export async function listVendorPayouts(vendorId: number) {
  const rows = await db.select().from(vendorPayouts).where(eq(vendorPayouts.vendorId, vendorId)).orderBy(desc(vendorPayouts.requestedAt));
  // automatic: zamanlayıcının oluşturduğu dönem hakedişi; false = satıcının
  // kendi talebi (ikisi de period_key taşır).
  return rows.map((row) => ({ ...row, automatic: isAutomaticPayout(row) }));
}

// bkz. mağaza denetimi VU-23: tutar kalemin liste fiyatı değil, iade edilen
// (iyzico'ya istenen/onaylanan) ya da müşterinin fiilen ödediği tutardır -
// admin iade ekranıyla aynı kural (admin-refunds.repository.ts).
export async function listVendorRefundsWithOrder(vendorId: number) {
  const rows = await db
    .select({
      id: orderRefunds.id,
      orderNumber: orders.orderNumber,
      reason: orderRefunds.reason,
      status: orderRefunds.status,
      total: orderItems.total,
      paidAmount: orderItems.paidAmount,
      campaignDiscount: orderItems.campaignDiscount,
      platformDiscount: orderItems.platformDiscount,
      paymentBasketVersion: orders.paymentBasketVersion,
      refundedAmount: orderRefunds.refundedAmount,
      requestedAt: orderRefunds.requestedAt,
    })
    .from(orderRefunds)
    .innerJoin(orderItems, eq(orderRefunds.orderItemId, orderItems.id))
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(eq(orderRefunds.vendorId, vendorId))
    .orderBy(desc(orderRefunds.requestedAt))
    .limit(10);
  return rows.map(({ total, paidAmount, campaignDiscount, platformDiscount, paymentBasketVersion, refundedAmount, ...row }) => ({
    ...row,
    amount: refundedAmount ?? resolveItemRefundAmount({ total, paidAmount, campaignDiscount, platformDiscount, paymentBasketVersion }).amount,
  }));
}
