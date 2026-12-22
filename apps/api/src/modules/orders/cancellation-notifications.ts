import { env } from "../../config/env";
import { emailButton, emailHeading, emailMuted, emailProductRow, renderEmailLayout, sendMail } from "../../lib/mailer";
import { escapeHtml } from "../../lib/escape-html";
import { findCustomerById } from "../auth/auth.repository";
import { createCustomerNotification } from "../notifications/customer-notifications.repository";
import { createNotification } from "../notifications/notifications.repository";
import { formatKurus, resolveRefundAmount, toKurus } from "../accounting/accounting-money";

export type ItemCancelledBy = "vendor" | "admin" | "customer";

export interface CancelledItemInfo {
  vendorId: number;
  customerId: number | null;
  orderNumber: string;
  productNameSnapshot: string;
  quantity: number;
  total: string;
  paidAmount: string | null;
  // İptal transaction'ının hesapladığı ve iade akışının GERÇEKTEN göndereceği
  // kalem tutarı (bkz. vendor-orders.repository.ts ItemCancellationOutcome).
  // Verilmezse tutar paidAmount/total'dan aynı kuralla (v1) türetilir.
  refundAmount?: string | null;
  // Bu iptal satıcının siparişteki son kalemiyse iade edilecek kargo ücreti.
  shippingRefundAmount?: string | null;
  productImage?: string | null;
  productSlug?: string | null;
}

function formatTry(amount: string | number): string {
  return `${Number(amount).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₺`;
}

const CANCELLER_TEXT: Record<Exclude<ItemCancelledBy, "customer">, string> = {
  vendor: "satıcı tarafından",
  admin: "Gülüm Şalım tarafından",
};

// İade edilecek kalem tutarı: iade akışının iyzico'ya göndereceği tutarın
// aynısı (bkz. accounting-money.ts resolveRefundAmount). Eskiden doğrudan
// paidAmount söyleniyordu; v1 sepette paidAmount kargo payı taşıdığı için
// müşteriye iade edilenden fazlası vaat ediliyordu (ör. 259,90 ₺ yerine 200,00 ₺).
export function refundAmountForCancelledItem(item: Pick<CancelledItemInfo, "paidAmount" | "total" | "refundAmount">): string {
  return item.refundAmount ?? resolveRefundAmount(item.total, item.paidAmount).amount;
}

// Müşteriye iade edilecek toplam (kalem + varsa kargo ücreti), tam kuruşta.
export function totalRefundForCancelledItem(item: Pick<CancelledItemInfo, "paidAmount" | "total" | "refundAmount" | "shippingRefundAmount">): string {
  const itemKurus = toKurus(refundAmountForCancelledItem(item)) ?? 0n;
  const shippingKurus = toKurus(item.shippingRefundAmount ?? null) ?? 0n;
  return formatKurus(itemKurus + shippingKurus);
}

export function customerCancellationMessage(item: CancelledItemInfo, cancelledBy: ItemCancelledBy): string {
  const who = cancelledBy === "customer" ? "talebiniz üzerine" : CANCELLER_TEXT[cancelledBy];
  const shipping = item.shippingRefundAmount && (toKurus(item.shippingRefundAmount) ?? 0n) > 0n ? item.shippingRefundAmount : null;
  const amountText = shipping
    ? `${formatTry(totalRefundForCancelledItem(item))} (ürün ${formatTry(refundAmountForCancelledItem(item))} + kargo ücreti ${formatTry(shipping)})`
    : formatTry(refundAmountForCancelledItem(item));
  return `#${item.orderNumber} numaralı siparişinizdeki "${item.productNameSnapshot}" ${who} iptal edildi. `
    + `Ödediğiniz ${amountText} ödemede kullandığınız karta iade edilecektir; `
    + "tutarın hesabınıza yansıması bankanıza göre birkaç iş günü sürebilir.";
}

export interface CompletedRefundInfo {
  customerId: number | null;
  orderNumber: string;
  // Kalem iadesi (yoksa yalnız kargo iadesi bildirilir).
  productNameSnapshot?: string | null;
  itemAmount?: string | null;
  shippingAmount?: string | null;
}

// SAF: iade tamamlandı mesajı - kartına gerçekten iade edilen tutar.
export function customerRefundCompletedMessage(info: CompletedRefundInfo): string | null {
  const itemKurus = toKurus(info.itemAmount ?? null) ?? 0n;
  const shippingKurus = toKurus(info.shippingAmount ?? null) ?? 0n;
  if (itemKurus + shippingKurus <= 0n) return null;
  const total = formatTry(formatKurus(itemKurus + shippingKurus));
  const subject = itemKurus > 0n && info.productNameSnapshot
    ? `#${info.orderNumber} numaralı siparişinizdeki "${info.productNameSnapshot}" için`
    : `#${info.orderNumber} numaralı siparişiniz için`;
  const breakdown = itemKurus > 0n && shippingKurus > 0n
    ? ` (ürün ${formatTry(formatKurus(itemKurus))} + kargo ücreti ${formatTry(formatKurus(shippingKurus))})`
    : itemKurus === 0n ? " (kargo ücreti)" : "";
  return `${subject} ${total}${breakdown} ödemede kullandığınız karta iade edildi; `
    + "tutarın hesabınıza yansıması bankanıza göre birkaç iş günü sürebilir.";
}

// Para iadesi iyzico'da tamamlanınca müşteri gerçekten iade edilen tutarı
// (kargo dahil) site içi bildirim + e-postayla öğrenir. Ateşle-unut: iade
// zaten commit edilmiştir; bildirim hatası çağıranda loglanır.
export async function notifyCustomerRefundCompleted(info: CompletedRefundInfo): Promise<void> {
  if (!info.customerId) return;
  const message = customerRefundCompletedMessage(info);
  if (!message) return;
  const orderHref = `/hesabim/siparisler/${info.orderNumber}`;
  const customer = await findCustomerById(info.customerId);
  await Promise.all([
    createCustomerNotification(info.customerId, "refund_completed", "İadeniz Yapıldı", message, orderHref),
    customer
      ? sendMail(
          customer.email,
          `İadeniz Yapıldı - #${info.orderNumber}`,
          renderEmailLayout(
            `İadeniz yapıldı - #${info.orderNumber}`,
            emailHeading("İadeniz Yapıldı") +
              `<p>${escapeHtml(message)}</p>` +
              emailMuted("İade, iyzico üzerinden ödemede kullandığınız karta yapılır.") +
              (customer.isGuest ? "" : emailButton(`${env.SITE_URL}${orderHref}`, "Siparişimi Görüntüle")),
          ),
        )
      : Promise.resolve(),
  ]);
}

// bkz. PF-9 / kullanıcı isteği: satıcı, admin veya müşteri ödenmiş bir kalemi
// iptal ettiğinde müşteri hem site içi bildirim hem e-posta alır (iade
// bilgisiyle). Ateşle-unut: iptal zaten commit edilmiştir; bildirim hatası
// iptali geri almaz, yalnız çağıran tarafından loglanır.
export async function notifyCustomerItemCancelled(item: CancelledItemInfo, cancelledBy: ItemCancelledBy): Promise<void> {
  if (!item.customerId) return;
  const message = customerCancellationMessage(item, cancelledBy);
  const orderHref = `/hesabim/siparisler/${item.orderNumber}`;
  const customer = await findCustomerById(item.customerId);
  await Promise.all([
    createCustomerNotification(item.customerId, "order_item_cancelled", "Sipariş Kaleminiz İptal Edildi", message, orderHref),
    customer
      ? sendMail(
          customer.email,
          `Sipariş Kaleminiz İptal Edildi - #${item.orderNumber}`,
          renderEmailLayout(
            `Sipariş kaleminiz iptal edildi - #${item.orderNumber}`,
            emailHeading("Sipariş Kaleminiz İptal Edildi") +
              `<p>${escapeHtml(message)}</p>` +
              emailProductRow({
                image: item.productImage ?? null,
                name: item.productNameSnapshot,
                meta: `${item.quantity} adet`,
                priceHtml: `<strong>${escapeHtml(formatTry(item.total))}</strong>`,
                href: item.productSlug ? `/urun/${item.productSlug}` : undefined,
              }) +
              emailMuted("İade, iyzico üzerinden ödemede kullandığınız karta yapılır.") +
              (customer.isGuest ? "" : emailButton(`${env.SITE_URL}${orderHref}`, "Siparişimi Görüntüle")),
          ),
        )
      : Promise.resolve(),
  ]);
}

// Müşteri iptalinde satıcı, ürünü kargolamasın diye bilgilendirilir.
export async function notifyVendorItemCancelledByCustomer(item: CancelledItemInfo): Promise<void> {
  await createNotification(
    item.vendorId,
    "order_item_cancelled",
    "Müşteri Siparişi İptal Etti",
    `#${item.orderNumber} siparişindeki "${item.productNameSnapshot}" müşteri tarafından kargoya verilmeden iptal edildi. Lütfen bu ürünü kargolamayın; stok geri yüklendi.`,
    "/satici/panel/siparisler",
  );
}
