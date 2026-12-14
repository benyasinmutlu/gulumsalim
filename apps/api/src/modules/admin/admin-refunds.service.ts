import { refundItemPayment, refundPayment, verifyRefundSignature, type RefundResult } from "../orders/iyzico.client";
import { normalizeMoney } from "../accounting/accounting-money";
import {
  claimRefundForRelease,
  commitRefundRelease,
  resetRefundReleaseClaim,
  MissingPaymentInfoError,
  type RefundProviderConfirmation,
} from "./admin-refunds.repository";

export class RefundApiError extends Error {}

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

  return commitRefundRelease(info.refundId, info.orderItemId, info.vendorId, info.vendorNetEarning, confirmedRefund(result, info));
}

export { MissingPaymentInfoError };
