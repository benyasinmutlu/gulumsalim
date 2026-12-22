import type { FastifyInstance } from "fastify";
import { recordOrphanedPayment } from "../accounting/accounting-outbox.repository";
import { classifyCheckoutFormResult, retrieveCheckoutForm, verifyCheckoutFormSignature, type CheckoutFormRetrieveResult } from "./iyzico.client";
import { findOrderItemsForPayment, findRecentlyFailedOrdersForPaymentCheck, findShippingChargesForPayment } from "./order.repository";
import { isVerifiedSuccessfulPayment, verifyPaymentBasketTransactions } from "./order-security";

// =============================================================================
// bkz. satın alma denetimi PF-1 takibi: "failed" kapanmış siparişin sonradan
// tahsil edilmiş olup olmadığını iyzico'ya bir kez daha sorar.
// =============================================================================
// Sipariş iki yoldan "failed" olur: callback'te kesin FAILURE ya da
// PAYMENT_ABANDON_MS sonrasında iyzico hâlâ SUCCESS demiyorsa mutabakat
// kapatması. İkisinde de alıcı aynı formda başka bir kartla yeniden denemiş,
// 3-D Secure geç tamamlanmış ya da iyzico o an kesin olmayan bir cevap vermiş
// olabilir; ikinci callback kaybolursa para çekilmiş ama sipariş iptal kalır.
// Bu iş yalnız TESPİT eder: sipariş failed->paid yapılmaz, otomatik iade
// yapılmaz (stok başkasına satılmış olabilir). Tespit, muhasebe outbox'ına
// needs_review "payment.orphaned" olayı olarak yazılır (ACCOUNTING_ENABLED
// kapalıyken de yazılır; worker needs_review işlemez) ve admin panelinde
// "Eşleşmeyen Ödemeler" uyarısı olarak görünür.

// Sipariş en az bu yaşta olmalı: iyzico formu ~30 dk geçerli, alıcı o süre
// boyunca yeniden deneyebilir.
export const POSTMORTEM_MIN_AGE_MS = 40 * 60 * 1000;
// Kapanmış siparişler bu pencere içinde izlenir.
export const POSTMORTEM_WINDOW_MS = 24 * 60 * 60 * 1000;
// Bir sipariş pencere boyunca en fazla bu kadar kez, aralarında en az
// POSTMORTEM_RECHECK_SPACING_MS olacak şekilde sorulur.
export const POSTMORTEM_MAX_CHECKS = 3;
export const POSTMORTEM_RECHECK_SPACING_MS = 4 * 60 * 60 * 1000;
// Tur başına en fazla bu kadar iyzico çağrısı (oran sınırı).
export const POSTMORTEM_MAX_CALLS_PER_RUN = 20;

type FailedOrder = Awaited<ReturnType<typeof findRecentlyFailedOrdersForPaymentCheck>>[number];

export type FailedOrderPaymentCheck =
  // iyzico SUCCESS dedi ve tutar/imza/kalem doğrulaması geçti: para çekildi.
  | "orphaned"
  // iyzico SUCCESS dedi ama doğrulama geçmedi (ör. fraudStatus 0, tutar
  // uyuşmazlığı): para çekilmiş olabilir, yine admin incelemesine düşer.
  | "orphaned_unverified"
  // Kesin FAILURE: tahsilat yok.
  | "not_captured"
  // Kesin olmayan cevap: bir sonraki kontrolde yeniden sorulur.
  | "inconclusive";

export interface PostmortemDeps {
  findCandidates: (opts: { minAgeMs: number; windowMs: number; limit: number }) => Promise<FailedOrder[]>;
  // Siparişin bu turda sorulup sorulamayacağına karar verir (aralık ve
  // toplam sayı sınırı; bkz. payment-postmortem.scheduler.ts Redis anahtarları).
  claimCheck: (orderId: number) => Promise<boolean>;
  retrieve: (token: string) => Promise<CheckoutFormRetrieveResult>;
  findPaymentItems: typeof findOrderItemsForPayment;
  // Ödeme sepeti v2'nin kargo kalemleri (v1 siparişlerde boş).
  findShippingCharges?: typeof findShippingChargesForPayment;
  recordOrphan: typeof recordOrphanedPayment;
  verifySignature: (result: CheckoutFormRetrieveResult) => boolean;
}

const defaultDeps: Omit<PostmortemDeps, "claimCheck"> = {
  findCandidates: (opts) => findRecentlyFailedOrdersForPaymentCheck(opts),
  retrieve: retrieveCheckoutForm,
  findPaymentItems: findOrderItemsForPayment,
  findShippingCharges: findShippingChargesForPayment,
  recordOrphan: recordOrphanedPayment,
  verifySignature: (result) => verifyCheckoutFormSignature(result),
};

export async function inspectFailedOrderPayment(
  app: FastifyInstance,
  order: FailedOrder,
  deps: Pick<PostmortemDeps, "retrieve" | "findPaymentItems" | "findShippingCharges" | "recordOrphan" | "verifySignature"> = defaultDeps,
  now: () => Date = () => new Date(),
): Promise<FailedOrderPaymentCheck> {
  if (order.paymentStatus !== "failed" || !order.paymentRef) return "not_captured";
  const result = await deps.retrieve(order.paymentRef);
  const classification = classifyCheckoutFormResult(result, { token: order.paymentRef, basketId: order.orderNumber });
  if (classification === "failure") return "not_captured";
  if (classification !== "success") return "inconclusive";

  // Sepet v1 ve v2 aynı kuralla doğrulanır (bkz. checkout.service.ts
  // handlePaymentCallback): kalem kümesi kayıtlı satırlara, tutar sürüme göre.
  const paymentBasket = verifyPaymentBasketTransactions(
    result.itemTransactions,
    await deps.findPaymentItems(order.id),
    deps.findShippingCharges ? await deps.findShippingCharges(order.id) : [],
  );
  const verified = deps.verifySignature(result) && paymentBasket !== null && isVerifiedSuccessfulPayment(result, order);
  app.log.error(
    {
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentId: result.paymentId,
      paidPrice: result.paidPrice,
      fraudStatus: result.fraudStatus,
      verified,
    },
    verified
      ? "Başarısız kapanmış siparişin ödemesi iyzico'da tahsil edilmiş görünüyor: para çekildi, sipariş iptal; admin incelemesi gerekli"
      : "Başarısız kapanmış sipariş için iyzico SUCCESS bildirdi ama doğrulanamadı; para çekilmiş olabilir, admin incelemesi gerekli",
  );
  await deps.recordOrphan({
    orderId: order.id,
    orderNumber: order.orderNumber,
    paymentId: result.paymentId,
    paidPrice: result.paidPrice,
    price: result.price,
    orderPaymentStatus: order.paymentStatus,
    detectedAt: now(),
    detectedBy: "postmortem",
    verified,
  });
  return verified ? "orphaned" : "orphaned_unverified";
}

export interface PostmortemResult {
  candidates: number;
  checked: number;
  orphaned: number;
  notCaptured: number;
  inconclusive: number;
  skipped: number;
  errors: number;
}

export async function checkRecentlyFailedPayments(
  app: FastifyInstance,
  deps: Pick<PostmortemDeps, "claimCheck"> & Partial<PostmortemDeps>,
  {
    minAgeMs = POSTMORTEM_MIN_AGE_MS,
    windowMs = POSTMORTEM_WINDOW_MS,
    maxCalls = POSTMORTEM_MAX_CALLS_PER_RUN,
  }: { minAgeMs?: number; windowMs?: number; maxCalls?: number } = {},
): Promise<PostmortemResult> {
  const resolved: PostmortemDeps = { ...defaultDeps, ...deps };
  // Aralık/sayı sınırına takılan siparişler de listeye gelir; aday listesi
  // çağrı sınırından geniş tutulur ki eski adaylar yenilerini aç bırakmasın.
  const candidates = await resolved.findCandidates({ minAgeMs, windowMs, limit: Math.max(maxCalls * 10, 50) });
  const result: PostmortemResult = { candidates: candidates.length, checked: 0, orphaned: 0, notCaptured: 0, inconclusive: 0, skipped: 0, errors: 0 };

  for (const order of candidates) {
    if (result.checked >= maxCalls) break;
    try {
      if (!(await resolved.claimCheck(order.id))) {
        result.skipped++;
        continue;
      }
      result.checked++;
      const outcome = await inspectFailedOrderPayment(app, order, resolved);
      if (outcome === "orphaned" || outcome === "orphaned_unverified") result.orphaned++;
      else if (outcome === "not_captured") result.notCaptured++;
      else result.inconclusive++;
    } catch (error) {
      // Ağ hatası/zaman aşımı: bu kontrol hakkı harcanmış sayılır (sınırlı
      // tekrar), sipariş durumu hiç değişmez.
      result.errors++;
      app.log.warn({ error, orderId: order.id, orderNumber: order.orderNumber }, "Kapanmış siparişin ödeme kontrolü yapılamadı");
    }
  }

  if (result.checked > 0 || result.errors > 0) app.log.info(result, "Kapanmış siparişlerin ödeme kontrolü tamamlandı");
  return result;
}
