import type { FastifyInstance } from "fastify";
import { findStalePendingOrders, markOrderPaymentFailed } from "./order.repository";
import { handlePaymentCallback, type PaymentCallbackOptions, type PaymentCallbackResult } from "./checkout.service";

// bkz. satın alma denetimi PF-1: bekleyen sipariş en erken bu yaştan sonra
// "başarısız" kapatılır. iyzico Checkout Form token'ının ömrünün (~30 dk)
// üzerindedir: bu süre dolmadan alıcı açık formda yeniden deneyebilir,
// 3-D Secure sürebilir ya da iyzico geçici olarak kesin cevap vermeyebilir.
// 15 dakikalık tarama aynen sürer; başarılı ödemeler yine erken kurtarılır,
// yalnız kapatma kararı bu eşiği bekler. Bedeli: terk edilmiş bir denemenin
// stok/kupon rezervasyonu en fazla ~1 saat (+ tarama aralığı) sürer.
export const PAYMENT_ABANDON_MS = 60 * 60 * 1000;

interface StaleOrder {
  id: number;
  orderNumber: string;
  paymentRef: string | null;
  createdAt: Date;
}

export interface ReconcileDeps {
  findStale: (olderThanMs: number, limit?: number) => Promise<StaleOrder[]>;
  handleCallback: (
    app: FastifyInstance,
    token: string,
    options?: PaymentCallbackOptions,
  ) => Promise<Pick<PaymentCallbackResult, "orderNumber" | "success" | "outcome" | "providerReportedSuccess"> | null>;
  markFailed: (orderId: number) => Promise<unknown>;
}

export interface ReconcileResult {
  checked: number;
  recovered: number;
  // Başarısız kapatılanlar (yaş >= PAYMENT_ABANDON_MS ve sonuç SUCCESS değil).
  closed: number;
  // Sonucu henüz kesinleşmemiş ya da kapatma eşiğine ulaşmamış olanlar.
  stillPending: number;
  errors: number;
}

const defaultDeps: ReconcileDeps = {
  findStale: findStalePendingOrders,
  handleCallback: handlePaymentCallback,
  markFailed: markOrderPaymentFailed,
};

export async function reconcilePendingOrders(
  app: FastifyInstance,
  {
    staleMs = 15 * 60 * 1000,
    abandonMs = PAYMENT_ABANDON_MS,
    limit = 100,
    now = () => Date.now(),
  }: { staleMs?: number; abandonMs?: number; limit?: number; now?: () => number } = {},
  deps: ReconcileDeps = defaultDeps,
): Promise<ReconcileResult> {
  const stale = await deps.findStale(staleMs, limit);
  const result: ReconcileResult = { checked: stale.length, recovered: 0, closed: 0, stillPending: 0, errors: 0 };

  for (const order of stale) {
    const ageMs = now() - order.createdAt.getTime();
    try {
      // iyzico token'ı hiç kaydedilmemiş sipariş: initialize ya hiç dönmedi
      // ya da formu müşteriye ulaşmadı (initialize en fazla 20 sn sürer, bu
      // sipariş en az staleMs yaşında). Ödenebilecek bir form olmadığı için
      // beklemeye gerek yok, stok hemen serbest bırakılır.
      if (!order.paymentRef) {
        await deps.markFailed(order.id);
        result.closed++;
        continue;
      }
      // Kesin FAILURE bile burada siparişi kapatmaz (closeOnDefinitiveFailure:
      // false): kapatma kararı aşağıdaki yaş kuralına bağlıdır.
      const outcome = await deps.handleCallback(app, order.paymentRef, { closeOnDefinitiveFailure: false });
      if (outcome?.success) {
        result.recovered++;
        continue;
      }
      // iyzico SUCCESS dedi ama doğrulanamadı (ör. fraudStatus 0): para
      // çekilmiş olabilir - yaş ne olursa olsun kapatılmaz, insan incelemesi.
      if (outcome?.providerReportedSuccess) {
        result.stillPending++;
        if (ageMs >= abandonMs) {
          app.log.error(
            { orderId: order.id, orderNumber: order.orderNumber, ageMs },
            "Sağlayıcı başarı bildirdi ama sipariş doğrulanamadı; otomatik kapatılmadı, admin incelemesi gerekli",
          );
        }
        continue;
      }
      if (ageMs >= abandonMs) {
        await deps.markFailed(order.id);
        result.closed++;
        continue;
      }
      result.stillPending++;
    } catch (error) {
      // Ağ hatası/zaman aşımı bir "sonuç" değildir: para çekilmiş olabilir.
      // Sipariş kapatılmaz, bir sonraki turda yeniden sorulur. Eşiği geçmiş
      // bir siparişte bu tekrarlanıyorsa insan incelemesi gerekir.
      result.errors++;
      app.log[ageMs >= abandonMs ? "error" : "warn"](
        { error, orderId: order.id, orderNumber: order.orderNumber, ageMs },
        "Ödeme mutabakatında sipariş işlenemedi; kapatılmadı, yeniden denenecek",
      );
    }
  }

  if (result.checked > 0) app.log.info(result, "Ödeme mutabakatı tamamlandı");
  return result;
}
