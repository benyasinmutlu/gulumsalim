// =============================================================================
// Satıcı kesinti defteri (satıcı ödeme politikası §4, satıcı sözleşmesi §9)
// =============================================================================
// Geç kargo / aldatıcı satış cezası, AI kullanım bedeli, iade geri alımı ve
// elle kesinti tek tabloda (vendor_adjustments) tutulur. Kayıt anında bakiye
// DEĞİŞMEZ; dönemsel hakediş ya da satıcının ödeme talebi oluşurken açık
// kesintiler ödenebilir bakiyeden (vendors.wallet_balance) mahsup edilir
// (settleOpenAdjustmentsTx). Bakiye yetmezse kalan, bir sonraki döneme devreder
// (settled_amount < amount, status open kalır).
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, vendorAdjustments, vendorEarnings, vendors, VENDOR_ADJUSTMENT_KINDS } from "../../db/schema/index";
import { formatKurus, toKurus } from "../accounting/accounting-money";
import { vendorAdjustmentRecordedEvent, vendorAdjustmentReversedEvent } from "../accounting/accounting-events";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type VendorAdjustmentKind = (typeof VENDOR_ADJUSTMENT_KINDS)[number];

export const VENDOR_ADJUSTMENT_KIND_LABEL: Record<VendorAdjustmentKind, string> = {
  late_shipment_penalty: "Geç kargo cezası",
  deception_penalty: "Aldatıcı satış cezası",
  ai_usage: "Yapay zekâ kullanım bedeli",
  refund_clawback: "İade geri alımı",
  manual: "Elle kesinti",
};

export interface RecordVendorAdjustmentInput {
  vendorId: number;
  kind: "late_shipment_penalty" | "deception_penalty" | "ai_usage" | "manual";
  amount: string; // TL, 2 hane, > 0
  orderItemId?: number | null;
  refType?: string | null;
  refId?: string | null;
  reason: string;
  createdByAdminId?: number | null;
}

export class InvalidAdjustmentAmountError extends Error {
  constructor() {
    super("Kesinti tutarı 0'dan büyük, en fazla 2 ondalıklı olmalı");
  }
}
export class AdjustmentNotFoundError extends Error {}
export class AdjustmentAlreadyReversedError extends Error {}

type InternalKind = VendorAdjustmentKind;

async function insertAdjustmentTx(tx: Tx, input: Omit<RecordVendorAdjustmentInput, "kind"> & { kind: InternalKind }) {
  const kurus = toKurus(input.amount);
  if (kurus === null || kurus <= 0n) throw new InvalidAdjustmentAmountError();
  const amount = formatKurus(kurus);
  const reason = input.reason.trim().slice(0, 500) || VENDOR_ADJUSTMENT_KIND_LABEL[input.kind];
  const [row] = await tx
    .insert(vendorAdjustments)
    .values({
      vendorId: input.vendorId,
      kind: input.kind,
      amount,
      orderItemId: input.orderItemId ?? null,
      refType: input.refType ?? null,
      refId: input.refId ?? null,
      reason,
      createdByAdminId: input.createdByAdminId ?? null,
    })
    .returning();
  if (!row) throw new Error("Kesinti kaydı oluşturulamadı");

  let orderId: number | null = null;
  if (row.orderItemId) {
    const [item] = await tx.select({ orderId: orderItems.orderId }).from(orderItems).where(eq(orderItems.id, row.orderItemId)).limit(1);
    orderId = item?.orderId ?? null;
  }
  await enqueueAccountingEventTx(tx, vendorAdjustmentRecordedEvent({
    adjustmentId: row.id,
    vendorId: row.vendorId,
    kind: row.kind,
    amount: row.amount,
    orderItemId: row.orderItemId,
    orderId,
    refType: row.refType,
    refId: row.refId,
    reason: row.reason,
    createdByAdminId: row.createdByAdminId,
    recordedAt: row.createdAt,
  }));
  return row;
}

// Diğer modüllerin (geç kargo işi, admin cezası, AI faturalama) kullandığı
// tek giriş noktası. Çağıranın transaction'ında yazar; muhasebe olayı da aynı
// transaction'da kuyruğa girer.
export async function recordVendorAdjustmentTx(tx: Tx, input: RecordVendorAdjustmentInput) {
  return insertAdjustmentTx(tx, input);
}

export async function recordVendorAdjustment(input: RecordVendorAdjustmentInput) {
  return db.transaction((tx) => recordVendorAdjustmentTx(tx, input));
}

export interface AdjustmentForSettlement {
  id: number;
  amount: string;
  settledAmount: string;
}

// SAF: açık kesintileri sırayla (eskiden yeniye) bakiyeden düşer.
export function planAdjustmentSettlement(walletKurus: bigint, open: AdjustmentForSettlement[]) {
  let remainingWallet = walletKurus > 0n ? walletKurus : 0n;
  const updates: Array<{ id: number; settledAmount: string; fullySettled: boolean }> = [];
  let deducted = 0n;
  for (const adjustment of open) {
    if (remainingWallet <= 0n) break;
    const amount = toKurus(adjustment.amount) ?? 0n;
    const settled = toKurus(adjustment.settledAmount) ?? 0n;
    const due = amount - settled;
    if (due <= 0n) continue;
    const take = due < remainingWallet ? due : remainingWallet;
    remainingWallet -= take;
    deducted += take;
    updates.push({ id: adjustment.id, settledAmount: formatKurus(settled + take), fullySettled: settled + take === amount });
  }
  return { deductedKurus: deducted, walletAfterKurus: walletKurus - deducted, updates };
}

// Satıcı satırını kilitler, açık kesintileri ödenebilir bakiyeden mahsup eder.
// Ödeme talebi oluşturan her yol (dönemsel iş ve satıcının elle talebi) bunu
// talepten ÖNCE aynı transaction'da çağırır.
export async function settleOpenAdjustmentsTx(tx: Tx, vendorId: number) {
  const [vendor] = await tx
    .select({ walletBalance: vendors.walletBalance })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1)
    .for("update");
  if (!vendor) return { deducted: "0.00", settledIds: [] as number[], partialIds: [] as number[] };
  const open = await tx
    .select({ id: vendorAdjustments.id, amount: vendorAdjustments.amount, settledAmount: vendorAdjustments.settledAmount })
    .from(vendorAdjustments)
    .where(and(eq(vendorAdjustments.vendorId, vendorId), eq(vendorAdjustments.status, "open")))
    .orderBy(asc(vendorAdjustments.createdAt), asc(vendorAdjustments.id))
    .for("update");
  const plan = planAdjustmentSettlement(toKurus(vendor.walletBalance) ?? 0n, open);
  if (plan.deductedKurus === 0n) return { deducted: "0.00", settledIds: [], partialIds: [] };
  const now = new Date();
  for (const update of plan.updates) {
    await tx
      .update(vendorAdjustments)
      .set(update.fullySettled
        ? { settledAmount: update.settledAmount, status: "settled", settledAt: now }
        : { settledAmount: update.settledAmount })
      .where(eq(vendorAdjustments.id, update.id));
  }
  const deducted = formatKurus(plan.deductedKurus);
  await tx
    .update(vendors)
    .set({ walletBalance: sql`${vendors.walletBalance} - ${deducted}` })
    .where(eq(vendors.id, vendorId));
  return {
    deducted,
    settledIds: plan.updates.filter((u) => u.fullySettled).map((u) => u.id),
    partialIds: plan.updates.filter((u) => !u.fullySettled).map((u) => u.id),
  };
}

export async function linkSettledAdjustmentsToPayoutTx(tx: Tx, adjustmentIds: number[], payoutId: number) {
  if (adjustmentIds.length === 0) return;
  await tx.update(vendorAdjustments).set({ settledPayoutId: payoutId }).where(inArray(vendorAdjustments.id, adjustmentIds));
}

// Admin bir kesintiyi iptal eder: o ana kadar mahsup edilen kısım satıcının
// ödenebilir bakiyesine geri yazılır; muhasebeye ters kayıt düşer.
export async function reverseVendorAdjustment(adjustmentId: number, adminId: number, reason: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(vendorAdjustments).where(eq(vendorAdjustments.id, adjustmentId)).limit(1).for("update");
    if (!row) throw new AdjustmentNotFoundError();
    if (row.status === "reversed") throw new AdjustmentAlreadyReversedError();
    const reversedAt = new Date();
    const [updated] = await tx
      .update(vendorAdjustments)
      .set({ status: "reversed", reversedAt, reversedByAdminId: adminId, reversalReason: reason.trim().slice(0, 500) })
      .where(eq(vendorAdjustments.id, adjustmentId))
      .returning();
    if ((toKurus(row.settledAmount) ?? 0n) > 0n) {
      await tx
        .update(vendors)
        .set({ walletBalance: sql`${vendors.walletBalance} + ${row.settledAmount}` })
        .where(eq(vendors.id, row.vendorId));
    }
    let orderId: number | null = null;
    if (row.orderItemId) {
      const [item] = await tx.select({ orderId: orderItems.orderId }).from(orderItems).where(eq(orderItems.id, row.orderItemId)).limit(1);
      orderId = item?.orderId ?? null;
    }
    await enqueueAccountingEventTx(tx, vendorAdjustmentReversedEvent({
      adjustmentId: row.id,
      vendorId: row.vendorId,
      kind: row.kind,
      amount: row.amount,
      settledAmountRefunded: row.settledAmount,
      orderId,
      reversedByAdminId: adminId,
      reason: reason.trim().slice(0, 500),
      reversedAt,
    }));
    return updated!;
  });
}

// Henüz mahsup edilmemiş (açık) kesinti toplamı.
export async function openAdjustmentsTotal(vendorId: number): Promise<string> {
  const [row] = await db
    .select({ total: sql<string>`COALESCE(SUM(${vendorAdjustments.amount} - ${vendorAdjustments.settledAmount}), 0)` })
    .from(vendorAdjustments)
    .where(and(eq(vendorAdjustments.vendorId, vendorId), eq(vendorAdjustments.status, "open")));
  return normalizeTotal(row?.total);
}

function normalizeTotal(value: string | null | undefined): string {
  const kurus = toKurus(value ?? "0");
  return kurus === null ? Number(value ?? 0).toFixed(2) : formatKurus(kurus);
}

export async function listVendorAdjustments(vendorId: number, limit = 50) {
  return db
    .select({
      id: vendorAdjustments.id,
      kind: vendorAdjustments.kind,
      amount: vendorAdjustments.amount,
      settledAmount: vendorAdjustments.settledAmount,
      status: vendorAdjustments.status,
      reason: vendorAdjustments.reason,
      orderItemId: vendorAdjustments.orderItemId,
      refType: vendorAdjustments.refType,
      refId: vendorAdjustments.refId,
      createdAt: vendorAdjustments.createdAt,
      settledAt: vendorAdjustments.settledAt,
      reversedAt: vendorAdjustments.reversedAt,
      reversalReason: vendorAdjustments.reversalReason,
      productName: orderItems.productNameSnapshot,
    })
    .from(vendorAdjustments)
    .leftJoin(orderItems, eq(orderItems.id, vendorAdjustments.orderItemId))
    .where(eq(vendorAdjustments.vendorId, vendorId))
    .orderBy(desc(vendorAdjustments.createdAt))
    .limit(limit);
}

export async function listAdjustmentsForAdmin(filter: { vendorId?: number; status?: string; limit?: number }) {
  const conditions = [];
  if (filter.vendorId) conditions.push(eq(vendorAdjustments.vendorId, filter.vendorId));
  if (filter.status) conditions.push(eq(vendorAdjustments.status, filter.status));
  return db
    .select({
      id: vendorAdjustments.id,
      vendorId: vendorAdjustments.vendorId,
      storeName: vendors.storeName,
      kind: vendorAdjustments.kind,
      amount: vendorAdjustments.amount,
      settledAmount: vendorAdjustments.settledAmount,
      status: vendorAdjustments.status,
      reason: vendorAdjustments.reason,
      orderItemId: vendorAdjustments.orderItemId,
      productName: orderItems.productNameSnapshot,
      createdAt: vendorAdjustments.createdAt,
      reversedAt: vendorAdjustments.reversedAt,
      reversalReason: vendorAdjustments.reversalReason,
    })
    .from(vendorAdjustments)
    .innerJoin(vendors, eq(vendors.id, vendorAdjustments.vendorId))
    .leftJoin(orderItems, eq(orderItems.id, vendorAdjustments.orderItemId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(vendorAdjustments.createdAt))
    .limit(Math.min(filter.limit ?? 100, 500));
}

// İade tamamlandığında satıcıdan geri alınacak net hakediş. Kazanç henüz
// serbest bırakılmadıysa (escrow) bakiyede hiç yoktur: kalem "refunded" olur
// ve kazanç asla serbest bırakılmaz - bakiyeden düşülecek bir şey yoktur.
// Serbest bırakılmışsa ödenebilir bakiyeden düşülür; bakiye yetmezse (para
// zaten ödenmiş) kalan kısım refund_clawback kesintisi olarak sonraki
// hakedişlerden mahsup edilir. Eski GREATEST(0, ...) tabanı bu farkı
// kaybediyordu (muhasebe denetimi H3).
export async function debitRefundedEarningTx(tx: Tx, input: { vendorId: number; orderItemId: number; refundId: number }) {
  const [earning] = await tx
    .select({ netAmount: vendorEarnings.netAmount, releasedAt: vendorEarnings.releasedAt })
    .from(vendorEarnings)
    .where(eq(vendorEarnings.orderItemId, input.orderItemId))
    .limit(1);
  if (!earning) return { walletDebit: null as string | null, clawback: null as string | null, netEarning: null as string | null };
  if (!earning.releasedAt) return { walletDebit: "0.00", clawback: null, netEarning: earning.netAmount };

  const [vendor] = await tx
    .select({ walletBalance: vendors.walletBalance })
    .from(vendors)
    .where(eq(vendors.id, input.vendorId))
    .limit(1)
    .for("update");
  const wallet = toKurus(vendor?.walletBalance ?? "0") ?? 0n;
  const net = toKurus(earning.netAmount) ?? 0n;
  const covered = wallet <= 0n ? 0n : net < wallet ? net : wallet;
  if (covered > 0n) {
    await tx
      .update(vendors)
      .set({ walletBalance: sql`${vendors.walletBalance} - ${formatKurus(covered)}` })
      .where(eq(vendors.id, input.vendorId));
  }
  const remainder = net - covered;
  if (remainder > 0n) {
    await insertAdjustmentTx(tx, {
      vendorId: input.vendorId,
      kind: "refund_clawback",
      amount: formatKurus(remainder),
      orderItemId: input.orderItemId,
      refType: "refund",
      refId: String(input.refundId),
      reason: "İade edilen kalemin daha önce ödenmiş hakedişi",
    });
  }
  return { walletDebit: formatKurus(covered), clawback: remainder > 0n ? formatKurus(remainder) : null, netEarning: earning.netAmount };
}
