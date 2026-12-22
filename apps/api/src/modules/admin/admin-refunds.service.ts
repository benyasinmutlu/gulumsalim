import { refundItemPayment, refundPayment, verifyRefundSignature, type RefundResult } from "../orders/iyzico.client";
import { normalizeMoney } from "../accounting/accounting-money";
import {
  claimRefundForRelease,
  commitRefundRelease,
  resetRefundReleaseClaim,
  MissingPaymentInfoError,
  type RefundProviderConfirmation,
} from "./admin-refunds.repository";
import {
  claimShippingRefundForRelease,
  commitShippingRefundRelease,
  findPendingShippingRefund,
  resetShippingRefundClaim,
} from "../orders/shipping-refunds.repository";
import { notifyCustomerRefundCompleted } from "../orders/cancellation-notifications";

export class RefundApiError extends Error {}
// Sonucu belirsiz kargo iadesi: kayıt "refunding" kalır, iyzico paneli kontrolü.
export class ShippingRefundUncertainError extends RefundApiError {}

// bkz. muhasebe denetim raporu B4: imzası doğrulanmış iyzico yanıtındaki tutar
// ve conversationId kalıcı yazılır (önceden atılıyordu). Tutar okunamazsa
// (beklenmez) iyzico'ya istenen tutar kaydedilir ve kaynağı ayrıca işaretlenir.
export function confirmedRefund(result: RefundResult, requested: { refundAmount: string; conversationId: string }): RefundProviderConfirmation {
  const providerPrice = normalizeMoney(result.price);
  const usable = providerPrice !== null && providerPrice !== "0.00";
  return {
    refundedAmount: usable ? providerPrice : requested.refundAmount,
    amountSource: usable ? "provider_response" : "requested_amount",
    providerRefundRef: result.conversationId ?? requested.conversationId,
    providerPaymentId: result.paymentId ?? null,
  };
}

// Kargo ücreti iadesinin sonucu (kalem iadesiyle birlikte denendiyse yanıtta
// döner; admin ekranı "kontrol gerekli" durumunu buradan da görür).
export type ShippingRefundOutcome =
  | { shippingChargeId: number; status: "refunded"; amount: string }
  | { shippingChargeId: number; status: "pending" | "needs_check"; amount: null; message: string };

// Kargo ücreti iadesi (sepet v2, bkz. shipping-refunds.repository.ts): kalem
// iadesiyle AYNI akış - claim, DB transaction'ı DIŞINDA iyzico kalem iadesi
// (kargo kaleminin paymentTransactionId'si), imzalı yanıtla commit. Ağ
// hatasında otomatik tekrar YOK (iyzico iadesi idempotent değil): kayıt
// "refunding" kalır, admin iyzico panelinden kontrol eder.
export async function releaseShippingRefund(shippingChargeId: number, adminIp: string, options: { notify?: boolean } = {}) {
  const info = await claimShippingRefundForRelease(shippingChargeId);
  let result: RefundResult;
  try {
    result = await refundItemPayment({ paymentTransactionId: info.paymentTransactionId, price: info.refundAmount, ip: adminIp, conversationId: info.conversationId });
  } catch {
    throw new ShippingRefundUncertainError("Kargo ücreti iadesinin sonucu belirsiz. Tekrar denemeden önce iyzico panelinden işlemi kontrol edin.");
  }
  if (result.status !== "success") {
    if (result.retryable === true) await resetShippingRefundClaim(info.shippingChargeId);
    throw new RefundApiError(result.errorMessage ?? "Kargo ücreti iadesi başarısız oldu");
  }
  if (!verifyRefundSignature(result)) {
    throw new ShippingRefundUncertainError("Kargo ücreti iade yanıtının imzası doğrulanamadı. iyzico panelinden işlemi kontrol edin.");
  }
  const confirmation = confirmedRefund(result, info);
  const charge = await commitShippingRefundRelease(info.shippingChargeId, confirmation);
  if (options.notify !== false) {
    void notifyCustomerRefundCompleted({
      customerId: info.customerId,
      orderNumber: info.orderNumber,
      shippingAmount: confirmation.refundedAmount,
    }).catch(() => undefined);
  }
  return { charge, refundedAmount: confirmation.refundedAmount };
}

// Kalem iadesi tamamlandıktan sonra aynı satıcının bekleyen kargo iadesi
// (satıcının son kalemi iptal/iade olduysa) aynı admin işlemiyle yapılır.
// Kalem iadesi zaten commit edildiği için buradaki hata kalem iadesini geri
// almaz; kayıt admin "Kargo Ücreti İadeleri" listesinde kalır.
export async function releaseDueShippingRefund(orderId: number, vendorId: number, adminIp: string): Promise<ShippingRefundOutcome | null> {
  const due = await findPendingShippingRefund(orderId, vendorId);
  if (!due) return null;
  try {
    const released = await releaseShippingRefund(due.id, adminIp, { notify: false });
    return { shippingChargeId: due.id, status: "refunded", amount: released.refundedAmount };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Kargo ücreti iadesi yapılamadı";
    return { shippingChargeId: due.id, status: err instanceof ShippingRefundUncertainError ? "needs_check" : "pending", amount: null, message };
  }
}

// bkz. kullanıcı isteği: "ürün satıcıya teslim edildiğinden emin
// olduğumuzda müşteriye parasını iade edeceğiz" - dış API çağrısı (iyzico)
// bilerek DB transaction'ının DIŞINDA yapılır (bkz. admin-refunds.
// repository.ts commitRefundRelease yorumu): önce gerçek para iadesi
// başarıyla tamamlanır, SONRA veritabanı bunu yansıtır. Tersi sıralama
// (önce DB, sonra iyzico) tutarsız bir duruma yol açardı - iyzico çağrısı
// başarısız olsa bile veritabanı "iade edildi" derdi.
export async function releaseRefund(refundId: number, adminIp: string) {
  const info = await claimRefundForRelease(refundId);

  let result;
  try {
    // Tutar kalem toplamı değil, iyzico'nun bu kalem için tahsil ettiği tutarla
    // sınırlı iade tutarıdır (bkz. claimRefundForRelease / resolveRefundAmount).
    result = info.refundTarget.mode === "item"
      ? await refundItemPayment({ paymentTransactionId: info.refundTarget.id, price: info.refundAmount, ip: adminIp, conversationId: info.conversationId })
      : await refundPayment({ paymentId: info.refundTarget.id, price: info.refundAmount, ip: adminIp, conversationId: info.conversationId });
  } catch {
    // iyzico iade servisleri idempotent degildir. Ag hatasinda istegin bankada
    // islenip islenmedigi bilinemez; otomatik tekrar cift iadeye yol acabilecegi
    // icin kayit 'refunding' kalir ve saglayici panelinde kontrol gerekir.
    throw new RefundApiError("İade sonucu belirsiz. Tekrar denemeden önce iyzico panelinden işlemi kontrol edin.");
  }
  if (result.status !== "success") {
    if (result.retryable === true) await resetRefundReleaseClaim(info.refundId);
    throw new RefundApiError(result.errorMessage ?? "İade işlemi başarısız oldu");
  }
  if (!verifyRefundSignature(result)) {
    throw new RefundApiError("İade yanıtının imzası doğrulanamadı. iyzico panelinden işlemi kontrol edin.");
  }

  const confirmation = confirmedRefund(result, info);
  const refund = await commitRefundRelease(info.refundId, info.orderItemId, info.vendorId, info.vendorNetEarning, confirmation);

  // Satıcının siparişteki son kalemiyse kargo ücreti de iade edilir (sepet v2,
  // Mesafeli Sözleşmeler Yönetmeliği md.15). Hata kalem iadesini bozmaz.
  const shippingRefund = info.orderId === undefined
    ? null
    : await releaseDueShippingRefund(info.orderId, info.vendorId, adminIp).catch(() => null);

  // Müşteri kartına gerçekten iade edilen tutarı (kargo dahil) öğrenir.
  if (info.orderNumber) {
    void notifyCustomerRefundCompleted({
      customerId: info.customerId ?? null,
      orderNumber: info.orderNumber,
      productNameSnapshot: info.productNameSnapshot ?? null,
      itemAmount: confirmation.refundedAmount,
      shippingAmount: shippingRefund?.status === "refunded" ? shippingRefund.amount : null,
    }).catch(() => undefined);
  }

  return shippingRefund ? { ...refund, shippingRefund } : refund;
}

export { MissingPaymentInfoError };
