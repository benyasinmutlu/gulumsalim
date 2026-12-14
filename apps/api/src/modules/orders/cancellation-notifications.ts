import { env } from "../../config/env";
import { emailButton, emailHeading, emailMuted, emailProductRow, renderEmailLayout, sendMail } from "../../lib/mailer";
import { escapeHtml } from "../../lib/escape-html";
import { findCustomerById } from "../auth/auth.repository";
import { createCustomerNotification } from "../notifications/customer-notifications.repository";
import { createNotification } from "../notifications/notifications.repository";

export type ItemCancelledBy = "vendor" | "admin" | "customer";

export interface CancelledItemInfo {
  vendorId: number;
  customerId: number | null;
  orderNumber: string;
  productNameSnapshot: string;
  quantity: number;
  total: string;
  paidAmount: string | null;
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

// İade edilecek tutar: iyzico'nun bu kalem için gerçekten tahsil ettiği tutar
// (paidAmount; sipariş indirimi düşülmüş olabilir), yoksa kalem toplamı.
export function refundAmountForCancelledItem(item: Pick<CancelledItemInfo, "paidAmount" | "total">): string {
  return item.paidAmount ?? item.total;
}

export function customerCancellationMessage(item: CancelledItemInfo, cancelledBy: ItemCancelledBy): string {
  const who = cancelledBy === "customer" ? "talebiniz üzerine" : CANCELLER_TEXT[cancelledBy];
  return `#${item.orderNumber} numaralı siparişinizdeki "${item.productNameSnapshot}" ${who} iptal edildi. `
    + `Ödediğiniz ${formatTry(refundAmountForCancelledItem(item))} ödemede kullandığınız karta iade edilecektir; `
    + "tutarın hesabınıza yansıması bankanıza göre birkaç iş günü sürebilir.";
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
