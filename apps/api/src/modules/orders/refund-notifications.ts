import { eq } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orderRefunds, orders } from "../../db/schema/index";
import { createNotification } from "../notifications/notifications.repository";
import { createCustomerNotification } from "../notifications/customer-notifications.repository";

// bkz. satıcı denetimi C1 (2026-12-22): müşteri iade talebi açtığında ya da
// iade kargosunu girdiğinde satıcıya hiçbir bildirim gitmiyordu; talep yalnız
// teslim edilmiş satırdaki bir rozette, 15'lik sayfalarda görünüyordu. Artık
// satıcı, yeni siparişte kullanılan AYNI kanaldan (panel bildirimi) haberdar
// edilir ve bildirim "İade talepleri" filtresine götürür. Hepsi commit'ten
// SONRA, en iyi çabayla çağrılır (hata yalnız loglanır).
export const VENDOR_REFUND_REQUESTS_LINK = "/satici/panel/siparisler?status=refund_requests";

interface RefundContext {
  vendorId: number;
  customerId: number;
  orderNumber: string;
  productNameSnapshot: string;
  returnTrackingCarrier: string | null;
  returnTrackingNumber: string | null;
}

async function loadRefundContext(refundId: number): Promise<RefundContext | null> {
  const [row] = await db
    .select({
      vendorId: orderRefunds.vendorId,
      customerId: orderRefunds.customerId,
      orderNumber: orders.orderNumber,
      productNameSnapshot: orderItems.productNameSnapshot,
      returnTrackingCarrier: orderRefunds.returnTrackingCarrier,
      returnTrackingNumber: orderRefunds.returnTrackingNumber,
    })
    .from(orderRefunds)
    .innerJoin(orderItems, eq(orderItems.id, orderRefunds.orderItemId))
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(eq(orderRefunds.id, refundId))
    .limit(1);
  return row ?? null;
}

export function vendorRefundRequestedMessage(ctx: Pick<RefundContext, "orderNumber" | "productNameSnapshot">): string {
  return `#${ctx.orderNumber} siparişindeki "${ctx.productNameSnapshot}" için müşteri iade talebi açtı. `
    + "Gerekçeyi ve fotoğrafları inceleyip talebi onaylayın ya da reddedin.";
}

export function vendorReturnShippedMessage(ctx: Pick<RefundContext, "orderNumber" | "productNameSnapshot" | "returnTrackingCarrier" | "returnTrackingNumber">): string {
  const tracking = ctx.returnTrackingNumber
    ? ` (${[ctx.returnTrackingCarrier, ctx.returnTrackingNumber].filter(Boolean).join(" - ")})`
    : "";
  return `#${ctx.orderNumber} siparişindeki "${ctx.productNameSnapshot}" iade için kargoya verildi${tracking}. `
    + "Ürün elinize ulaşınca \"Ürünü Teslim Aldım\" ile onaylayın; para iadesi ancak bundan sonra yapılır.";
}

export async function notifyVendorRefundRequested(refundId: number): Promise<void> {
  const ctx = await loadRefundContext(refundId);
  if (!ctx) return;
  await createNotification(ctx.vendorId, "refund_requested", "Yeni İade Talebi", vendorRefundRequestedMessage(ctx), VENDOR_REFUND_REQUESTS_LINK);
}

export async function notifyVendorReturnShipped(refundId: number): Promise<void> {
  const ctx = await loadRefundContext(refundId);
  if (!ctx) return;
  await createNotification(ctx.vendorId, "refund_return_shipped", "İade Ürünü Kargoya Verildi", vendorReturnShippedMessage(ctx), VENDOR_REFUND_REQUESTS_LINK);
}

export type RefundDecision = "approved" | "rejected";

// Müşteriye iade kararı (satıcı ya da satıcı adına yönetici).
export function customerRefundDecisionMessage(decision: RefundDecision, decidedBy: "vendor" | "admin", note?: string | null): string {
  const trimmed = note?.trim();
  if (decidedBy === "admin") {
    return decision === "approved"
      ? "Gülüm Şalım iade talebinizi satıcı adına onayladı. Ürünü kargolayıp takip numarasını sipariş sayfanızdan girmeyi unutmayın."
      : `Gülüm Şalım iade talebinizi inceledi ve reddetti.${trimmed ? ` Gerekçe: ${trimmed}` : ""}`;
  }
  return decision === "approved"
    ? "Satıcı iade talebinizi onayladı. Ürünü kargolayıp takip numarasını girmeyi unutmayın."
    : trimmed || "Satıcı iade talebinizi reddetti.";
}

export async function notifyCustomerRefundDecision(input: {
  customerId: number;
  decision: RefundDecision;
  decidedBy: "vendor" | "admin";
  note?: string | null;
}): Promise<void> {
  await createCustomerNotification(
    input.customerId,
    input.decision === "approved" ? "refund_approved" : "refund_rejected",
    input.decision === "approved" ? "İade Talebiniz Onaylandı" : "İade Talebiniz Reddedildi",
    customerRefundDecisionMessage(input.decision, input.decidedBy, input.note),
    "/hesabim/siparisler",
  );
}

// Yönetici, yanıt vermeyen satıcı adına karar verdiğinde satıcı da bilgilenir.
export async function notifyVendorAdminRefundDecision(refundId: number, decision: RefundDecision, reason: string): Promise<void> {
  const ctx = await loadRefundContext(refundId);
  if (!ctx) return;
  await createNotification(
    ctx.vendorId,
    "refund_decided_by_admin",
    decision === "approved" ? "İade Talebi Yönetim Tarafından Onaylandı" : "İade Talebi Yönetim Tarafından Reddedildi",
    `#${ctx.orderNumber} siparişindeki "${ctx.productNameSnapshot}" için açılan iade talebi yanıt verilmediği için yönetim tarafından `
      + `${decision === "approved" ? "onaylandı; ürün size geri gönderilecek, elinize ulaşınca \"Ürünü Teslim Aldım\" ile onaylayın" : "reddedildi"}. Gerekçe: ${reason}`,
    VENDOR_REFUND_REQUESTS_LINK,
  );
}
