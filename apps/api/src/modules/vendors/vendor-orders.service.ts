import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../db/client";
import { categories, orderItems, products, vendorEarnings, vendors } from "../../db/schema/index";
import { env } from "../../config/env";
import { emailButton, emailHeading, emailProductRow, renderEmailLayout, sendMail } from "../../lib/mailer";
import { escapeHtml } from "../../lib/escape-html";
import { lockOrderRow, recomputeOrderStatus } from "../orders/order.repository";
import { syncShipmentAfterItemStatusChange } from "../orders/shipment.repository";
import { findCustomerById } from "../auth/auth.repository";
import { createCustomerNotification } from "../notifications/customer-notifications.repository";
import { notifyCustomerItemCancelled } from "../orders/cancellation-notifications";
import {
  correctVendorOrderItemTracking,
  findPaidOrderItemForAction,
  findVendorOrderItem,
  type OrderItemForAction,
  ShipmentProviderRegisteredError,
  updateVendorOrderItemStatus,
} from "./vendor-orders.repository";
import { type DeliverySource, isPttCarrierName, isPttTrackedShipment, sellerDeliveryBlockedMessage } from "../orders/delivery-rules";
import { PTT_CANCEL_LOCK_MESSAGE, statusTransitionMessage } from "./vendor-orders.list";

// bkz. satıcı denetimi VB-5: PTT paketi teslim aldıktan sonra iptal yok.
export const PTT_REGISTERED_CANCEL_MESSAGE = PTT_CANCEL_LOCK_MESSAGE.accepted;

// Commit'ten sonraki bildirimler en iyi çabadır: hata yalnız loglanır, başarıyla
// yazılmış durum değişikliği 500 dönüp satıcıyı tekrar denemeye (409) itmez.
export type BestEffortLog = { warn: (obj: unknown, msg?: string) => void };

async function bestEffort(log: BestEffortLog | undefined, context: Record<string, unknown>, label: string, task: () => Promise<unknown>) {
  try {
    await task();
  } catch (err) {
    log?.warn({ err, ...context }, label);
  }
}

// bkz. satıcı denetimi I2 (2026-12-22): PTT ön kaydı olan kalemi başka bir
// kargoyla göndermek PTT kaydını sildirir; satıcı bunu açıkça onaylamalıdır.
export class PttReleaseConfirmationRequiredError extends Error {}
export const PTT_RELEASE_CONFIRMATION_MESSAGE =
  "Bu ürün için PTT kaydınız var. Ürünü başka bir kargo firmasıyla gönderirseniz PTT kaydınız silinecek. Onaylayıp tekrar kaydedin.";
// PTT paketi teslim aldıysa taşıyıcı PTT olarak kalır.
export const PTT_ACCEPTED_CARRIER_MESSAGE =
  "PTT bu paketi teslim aldı; kargo firması PTT Kargo olarak kalmalı. Takip numarası PTT barkodudur.";

function pttRegistrationOf(item: Pick<OrderItemForAction, "shipmentProvider" | "shipmentProviderStatus" | "shipmentProviderEvents" | "inPttPackage">) {
  if (item.shipmentProvider !== "ptt" || !item.inPttPackage) return "none" as const;
  const status = item.shipmentProviderStatus;
  const hasEvents = Array.isArray(item.shipmentProviderEvents) && item.shipmentProviderEvents.length > 0;
  if (status === "tracking" || status === "delivered" || (status === "registered" && hasEvents)) return "accepted" as const;
  if (status === "registered" || status === "registering" || status === "registration_pending") return "pre_registered" as const;
  return "none" as const;
}
import { commissionRateForDelivery, DEFAULT_COMMISSION_RATE } from "./commission";
import { orderItemDeliveredEvent } from "../accounting/accounting-events";
import { vendorSaleValue } from "../accounting/accounting-money";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";

// bkz. kullanıcı isteği: "kargo ... gibi mailler gönderelim" - uygulama içi
// bildirime (createCustomerNotification) ek olarak e-posta da gider.
// E-posta başarısız olursa durum güncellemesini asla bozmaz, sadece
// sessizce loglanır (yutulur) - kargo durumu değişikliği e-postadan daha
// önemli, bir Resend hatası yüzünden geri alınmamalı.
async function sendOrderStatusEmail(customerId: number, subject: string, preheader: string, bodyHtml: string) {
  const customer = await findCustomerById(customerId);
  if (!customer) return;
  await sendMail(customer.email, subject, renderEmailLayout(preheader, bodyHtml)).catch(() => {});
}

export type OrderItemStatus = "pending" | "processing" | "shipped" | "delivered" | "cancelled";
type Status = OrderItemStatus;

// Sadece ileri yönde ve tek adımlık geçişlere izin verilir - "shipped"
// durumundaki bir kalem doğrudan "pending"e dönemez ya da "delivered"i
// atlayamaz. Kargoya verilmiş/teslim edilmiş bir kalem iptal edilemez.
const ALLOWED_TRANSITIONS: Record<Status, Status[]> = {
  pending: ["processing", "cancelled"],
  processing: ["shipped", "cancelled"],
  shipped: ["delivered"],
  delivered: [],
  cancelled: [],
};

export function isTransitionAllowed(current: OrderItemStatus, next: OrderItemStatus): boolean {
  return ALLOWED_TRANSITIONS[current].includes(next);
}

export function calculateEarning(total: string, commissionRatePercent: number | null) {
  const rate = commissionRatePercent ?? DEFAULT_COMMISSION_RATE;
  const grossCents = Math.round(Number(total) * 100);
  const commissionCents = Math.round(grossCents * rate / 100);
  const netCents = grossCents - commissionCents;
  return {
    grossAmount: (grossCents / 100).toFixed(2),
    commissionAmount: (commissionCents / 100).toFixed(2),
    netAmount: (netCents / 100).toFixed(2),
  };
}

// Hakediş brütü = kalem toplamı - satıcı finansmanlı kampanya payı (>= 0) =
// satıcının satış değeri (bkz. accounting-money.ts vendorSaleValue; satıcı
// cezaları da aynı tabanı kullanır).
export function earningGrossBase(total: string, vendorFundedCampaignDiscount: string | null | undefined): string {
  return vendorSaleValue(total, vendorFundedCampaignDiscount);
}

export class OrderItemNotFoundError extends Error {}
export class InvalidStatusTransitionError extends Error {}

export class MissingTrackingInfoError extends Error {}
// Owner kararı (2026-12-15): satıcı kalemi "teslim edildi" yapamaz (409).
export class SellerDeliveryNotAllowedError extends InvalidStatusTransitionError {}

// Teslim bildirimi (site içi + e-posta). Metin bugünküyle aynıdır; yalnız
// otomatik onayda müşteriye neden teslim sayıldığı ve ürün ulaşmadıysa ne
// yapacağı söylenir. E-posta hatası teslimi geri almaz (sendOrderStatusEmail).
async function notifyCustomerItemDelivered(item: OrderItemForAction, source: DeliverySource, autoConfirmDays: number) {
  const auto = source === "auto";
  await createCustomerNotification(
    item.customerId,
    "order_delivered",
    "Siparişiniz Teslim Edildi",
    auto
      ? `#${item.orderNumber} numaralı siparişinizdeki "${item.productNameSnapshot}" kargoya verilişinin üzerinden ${autoConfirmDays} gün geçtiği için teslim edildi sayıldı. Ürün size ulaşmadıysa bizimle iletişime geçin.`
      : `#${item.orderNumber} numaralı siparişinizdeki "${item.productNameSnapshot}" teslim edildi olarak işaretlendi.`,
    `/hesabim/siparisler/${item.orderNumber}`,
  );
  const trackHref = `${env.SITE_URL}/hesabim/siparisler/${item.orderNumber}`;
  await sendOrderStatusEmail(
    item.customerId,
    `Siparişiniz Teslim Edildi - #${item.orderNumber}`,
    `Siparişiniz teslim edildi - #${item.orderNumber}`,
    emailHeading("Siparişiniz Teslim Edildi ✅") +
      (auto
        ? `<p>#${escapeHtml(item.orderNumber)} numaralı siparişinizdeki ürün, kargoya verilişinin üzerinden ${autoConfirmDays} gün geçtiği için teslim edildi sayıldı:</p>`
        : `<p>#${escapeHtml(item.orderNumber)} numaralı siparişinizdeki ürün teslim edildi olarak işaretlendi:</p>`) +
      emailProductRow({
        image: item.productImage,
        name: item.productNameSnapshot,
        meta: `${item.quantity} adet`,
        priceHtml: `<strong>${Number(item.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</strong>`,
        href: item.productSlug ? `/urun/${item.productSlug}` : undefined,
      }) +
      (auto ? `<p>Ürün size ulaşmadıysa lütfen bizimle iletişime geçin.</p>` : "") +
      `<p>Bir sorun varsa sipariş sayfanızdan iade talebi oluşturabilirsiniz.</p>` +
      emailButton(trackHref, "Siparişimi Görüntüle"),
  );
}

// Teslimin TEK giriş noktası (PTT takibi, müşteri onayı, otomatik onay,
// admin düzeltmesi). Yetki/kural denetimi çağırandadır; burada yalnız
// "shipped" -> "delivered" geçişi, hakediş + muhasebe olayı
// (markDeliveredAndCreditEarning) ve müşteri bildirimi yapılır. Kalem artık
// "shipped" değilse (eşzamanlı başka bir onay ya da tekrar çalışan takip)
// InvalidStatusTransitionError atılır, hiçbir şey ikinci kez yazılmaz ve
// bildirim gitmez.
export async function deliverOrderItem(
  orderItemId: number,
  options: { source: DeliverySource; deliveredAt?: Date; item?: OrderItemForAction },
) {
  const item = options.item ?? await findPaidOrderItemForAction(orderItemId);
  if (!item) throw new OrderItemNotFoundError();
  if (item.vendorStatus !== "shipped") {
    throw new InvalidStatusTransitionError(`"${item.vendorStatus}" durumundaki kalem teslim edildi olarak işaretlenemez`);
  }
  const updated = await markDeliveredAndCreditEarning(item.vendorId, item.id, item.orderId, item.total, options.deliveredAt);
  await notifyCustomerItemDelivered(item, options.source, env.DELIVERY_AUTO_CONFIRM_DAYS).catch(() => {});
  return updated;
}

export interface TransitionOptions {
  // PTT ön kaydı olan kalemi başka kargoyla gönderirken satıcı onayı (I2).
  confirmPttRelease?: boolean;
  log?: BestEffortLog;
}

export async function transitionOrderItemStatus(
  vendorId: number,
  orderItemId: number,
  nextStatus: Status,
  tracking?: { carrier: string; number: string },
  options: TransitionOptions = {},
) {
  const item = await findVendorOrderItem(vendorId, orderItemId);
  if (!item) throw new OrderItemNotFoundError();

  // Owner kararı (2026-12-15): satıcının tıklaması cayma süresini, hakediş
  // blokajını ve komisyon tahakkukunu başlatmaz. PTT gönderisi PTT teslim
  // kaydıyla, diğer kargolar müşteri onayı ya da N gün sonra otomatik teslim
  // sayılır (bkz. orders/delivery-rules.ts, vendors/delivery-confirmation.ts).
  if (nextStatus === "delivered") {
    throw new SellerDeliveryNotAllowedError(sellerDeliveryBlockedMessage(
      isPttTrackedShipment(item.shipmentProvider, item.shipmentProviderStatus, item.trackingCarrier, item.inPttPackage),
      env.DELIVERY_AUTO_CONFIRM_DAYS,
    ));
  }

  if (!isTransitionAllowed(item.vendorStatus as Status, nextStatus)) {
    throw new InvalidStatusTransitionError(statusTransitionMessage(item.vendorStatus, nextStatus));
  }

  // bkz. kullanıcı isteği: "satıcı takip kodunu sisteme girecek" - zod
  // şeması (vendor-orders.schemas.ts) bunu HTTP gövdesi seviyesinde zaten
  // zorunlu kılıyor, burdaki kontrol servis fonksiyonunun doğrudan
  // çağrıldığı (ör. test) durumlar için ikinci bir güvenlik katmanı.
  if (nextStatus === "shipped" && (!tracking?.carrier || !tracking?.number)) {
    throw new MissingTrackingInfoError();
  }

  // bkz. satıcı denetimi I2: PTT kaydı olan kalem. PTT paketi teslim aldıysa
  // taşıyıcı PTT kalır; ön kayıt aşamasında başka kargo seçmek PTT kaydını
  // sildirir ve açık onay ister (onaysız 409; panel "PTT kaydınız silinecek" sorar).
  if (nextStatus === "shipped" && tracking) {
    const registration = pttRegistrationOf(item);
    const otherCarrier = !isPttCarrierName(tracking.carrier);
    if (registration === "accepted" && otherCarrier) throw new InvalidStatusTransitionError(PTT_ACCEPTED_CARRIER_MESSAGE);
    if (registration === "pre_registered" && otherCarrier && !options.confirmPttRelease) {
      throw new PttReleaseConfirmationRequiredError(PTT_RELEASE_CONFIRMATION_MESSAGE);
    }
  }

  let updated: Awaited<ReturnType<typeof updateVendorOrderItemStatus>>;
  try {
    updated = await updateVendorOrderItemStatus(
      vendorId,
      orderItemId,
      item.vendorStatus as "pending" | "processing",
      nextStatus as Exclude<Status, "pending" | "delivered">,
      tracking,
    );
  } catch (err) {
    // bkz. satıcı denetimi VB-5: PTT sonucu belirsizken ya da PTT paketi teslim
    // aldıktan sonra paketteki kalem satıcıdan iptal edilemez (409).
    if (err instanceof ShipmentProviderRegisteredError) throw new InvalidStatusTransitionError(PTT_CANCEL_LOCK_MESSAGE[err.lock]);
    throw err;
  }
  if (!updated) throw new InvalidStatusTransitionError("Ürün bu sırada başka bir işlemle güncellendi. Sayfayı yenileyip tekrar deneyin.");
  const context = { orderItemId, vendorId };
  // Satıcı ödenmiş kalemi iptal etti: müşteri iade bilgisiyle haberdar edilir
  // (site içi bildirim + e-posta). Bildirim hatası iptali geri almaz.
  if (nextStatus === "cancelled") {
    await bestEffort(options.log, context, "Satıcı iptali müşteriye bildirilemedi", () => notifyCustomerItemCancelled({
      vendorId,
      customerId: item.customerId,
      orderNumber: item.orderNumber,
      productNameSnapshot: item.productNameSnapshot,
      quantity: item.quantity,
      total: item.total,
      paidAmount: updated.paidAmount ?? null,
      // İptal transaction'ının hesapladığı gerçek iade tutarları (kalem net
      // tutarı; satıcının son kalemiyse kargo ücreti de).
      refundAmount: updated.refundAmount ?? null,
      shippingRefundAmount: updated.shippingRefundAmount ?? null,
      productImage: item.productImage,
      productSlug: item.productSlug,
    }, "vendor"));
  }
  if (nextStatus === "shipped") {
    await bestEffort(options.log, context, "Kargoya verildi bildirimi yazılamadı", () => createCustomerNotification(
      item.customerId,
      "order_shipped",
      "Siparişiniz Kargoya Verildi",
      `#${item.orderNumber} numaralı siparişinizdeki "${item.productNameSnapshot}" kargoya verildi.${tracking ? ` Takip no: ${tracking.number}` : ""}`,
      `/hesabim/siparisler/${item.orderNumber}`,
    ));
    const trackHref = `${env.SITE_URL}/hesabim/siparisler/${item.orderNumber}`;
    await bestEffort(options.log, context, "Kargoya verildi e-postası gönderilemedi", () => sendOrderStatusEmail(
      item.customerId,
      `Siparişiniz Kargoya Verildi - #${item.orderNumber}`,
      `Siparişiniz kargoya verildi - #${item.orderNumber}`,
      emailHeading("Siparişiniz Kargoya Verildi 📦") +
        `<p>#${escapeHtml(item.orderNumber)} numaralı siparişinizdeki ürün kargoya verildi:</p>` +
        emailProductRow({
          image: item.productImage,
          name: item.productNameSnapshot,
          meta: `${item.quantity} adet`,
          priceHtml: `<strong>${Number(item.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</strong>`,
          href: item.productSlug ? `/urun/${item.productSlug}` : undefined,
        }) +
        (tracking ? `<p>Kargo Firması: <strong>${escapeHtml(tracking.carrier)}</strong><br>Takip No: <strong>${escapeHtml(tracking.number)}</strong></p>` : "") +
        emailButton(trackHref, "Siparişimi Takip Et"),
    ));
  }
  return updated;
}

export class TrackingCorrectionItemNotFoundError extends Error {}

// bkz. satıcı denetimi I1: kargodaki (PTT ile takip edilmeyen) kalemin yanlış
// girilmiş taşıyıcı/takip numarası düzeltilir; müşteri yeni bilgiyle
// bilgilendirilir (site içi + e-posta, en iyi çaba).
export async function correctOrderItemTracking(
  vendorId: number,
  orderItemId: number,
  tracking: { carrier: string; number: string },
  options: { log?: BestEffortLog } = {},
) {
  const item = await findVendorOrderItem(vendorId, orderItemId);
  if (!item) throw new TrackingCorrectionItemNotFoundError();
  const result = await correctVendorOrderItemTracking(vendorId, orderItemId, tracking);
  if (!result) throw new InvalidStatusTransitionError("Ürün bu sırada başka bir işlemle güncellendi. Sayfayı yenileyip tekrar deneyin.");
  const context = { orderItemId, vendorId };
  const orderHref = `/hesabim/siparisler/${item.orderNumber}`;
  const text = `#${item.orderNumber} numaralı siparişinizdeki "${item.productNameSnapshot}" için kargo takip bilgisi güncellendi: ${tracking.carrier} - ${tracking.number}.`;
  await bestEffort(options.log, context, "Takip düzeltmesi müşteriye bildirilemedi", () => createCustomerNotification(
    item.customerId,
    "order_tracking_updated",
    "Kargo Takip Bilgisi Güncellendi",
    text,
    orderHref,
  ));
  await bestEffort(options.log, context, "Takip düzeltmesi e-postası gönderilemedi", () => sendOrderStatusEmail(
    item.customerId,
    `Kargo Takip Bilgisi Güncellendi - #${item.orderNumber}`,
    `Kargo takip bilgisi güncellendi - #${item.orderNumber}`,
    emailHeading("Kargo Takip Bilgisi Güncellendi") +
      `<p>${escapeHtml(text)}</p>` +
      `<p>Kargo Firması: <strong>${escapeHtml(tracking.carrier)}</strong><br>Takip No: <strong>${escapeHtml(tracking.number)}</strong></p>` +
      emailButton(`${env.SITE_URL}${orderHref}`, "Siparişimi Takip Et"),
  ));
  return result.item;
}

// Kazanç kaydı teslimat onaylandığı anda oluşur ama cüzdana HENÜZ geçmez:
// satıcı ödeme politikası §3 gereği 14 günlük cayma süresi iadesiz/
// uyuşmazlıksız geçince vendor-escrow.ts releaseEligibleEarnings ödenebilir
// bakiyeye aktarır (released_at). Kalem durumu, kazanç kaydı ve genel sipariş
// durumunun yeniden hesaplanması
// (bkz. order.repository.ts recomputeOrderStatus) tek transaction'da,
// ya hep ya hiç yazılır. vendor_earnings.order_item_id UNIQUE olduğu için
// aynı kalem yanlışlıkla iki kez "delivered"a alınsa bile çifte kazanç
// kredisi imkansızdır.
// deliveredAt: PTT teslim hareketinin tarihi (bkz. delivery-rules.ts
// pttDeliveryDate); verilmezse ya da gelecekteyse "şimdi".
async function markDeliveredAndCreditEarning(vendorId: number, orderItemId: number, orderId: number, total: string, requestedDeliveredAt?: Date) {
  return db.transaction(async (tx) => {
    const now = new Date();
    const deliveredAt = requestedDeliveredAt && requestedDeliveredAt.getTime() <= now.getTime() ? requestedDeliveredAt : now;
    // bkz. satıcı denetimi VB-9: sipariş satırı kilitlenir; eşzamanlı iki
    // "teslim edildi" geçişi birbirini eski durumda görüp siparişi "shipped"
    // bırakamaz.
    await lockOrderRow(tx, orderId);
    const [updatedItem] = await tx
      .update(orderItems)
      .set({ vendorStatus: "delivered", deliveredAt })
      .where(and(eq(orderItems.id, orderItemId), eq(orderItems.vendorId, vendorId), eq(orderItems.vendorStatus, "shipped")))
      .returning();
    if (!updatedItem) throw new InvalidStatusTransitionError("Sipariş kalemi başka bir işlem tarafından güncellendi");

    // Komisyon: sipariş anında kaleme donmuş oran (order_items.commission_rate,
    // bkz. order.repository.ts createOrderOnce). Satıcı ürünü satıştan sonra
    // düşük oranlı bir kategoriye taşıyarak komisyonu düşüremez. 0090 öncesi
    // kalemlerde oran yoktur: satıcıya özel oran, yoksa ürünün (ya da üst)
    // kategorisine göre tablo (bkz. commission.ts). Ürün sonradan silinmiş
    // olabilir: o zaman varsayılan oran.
    const rate = await commissionRateForDelivery(updatedItem.commissionRate, async () => {
      const parentCategories = alias(categories, "parent_categories");
      const [rateRow] = await tx
        .select({
          vendorOverride: vendors.commissionRate,
          categorySlug: categories.slug,
          parentCategorySlug: parentCategories.slug,
        })
        .from(vendors)
        .leftJoin(products, eq(products.id, updatedItem.productId))
        .leftJoin(categories, eq(categories.id, products.categoryId))
        .leftJoin(parentCategories, eq(parentCategories.id, categories.parentId))
        .where(eq(vendors.id, vendorId))
        .limit(1);
      return {
        vendorOverride: rateRow?.vendorOverride,
        categorySlug: rateRow?.categorySlug,
        parentCategorySlug: rateRow?.parentCategorySlug,
      };
    });
    // Satıcı finansmanlı kampanya payı hakediş brütünden düşülür; kupon
    // indirimi platformundur ve burada yoktur (bkz. order_items.campaign_discount).
    const earning = calculateEarning(earningGrossBase(total, updatedItem.campaignDiscount), rate);

    await tx.insert(vendorEarnings).values({ orderItemId, vendorId, ...earning, commissionRate: rate.toFixed(2) });

    // bkz. muhasebe denetim raporu §8.5: teslim + komisyon tahakkuku, kazanç
    // kaydıyla AYNI transaction'da outbox'a yazılır (komisyon faturası ve
    // satıcı carisi için). Oran, kazancın hesaplandığı oranın aynısıdır.
    await enqueueAccountingEventTx(tx, orderItemDeliveredEvent({
      orderItemId,
      orderId,
      vendorId,
      deliveredAt,
      total,
      paidAmount: updatedItem.paidAmount,
      commissionRatePercent: rate,
      ...earning,
    }));

    await recomputeOrderStatus(tx, orderId);
    // bkz. kargo/PTT denetim raporu Faz 2 (2026-09-10) bölüm 11: kalem
    // teslim edildiğinde bağlı Shipment'ı da senkronize et (tüm kalemleri
    // teslim edilince Shipment de "delivered" olur, bkz. shipment.repository.ts
    // recomputeShipmentStatus).
    await syncShipmentAfterItemStatusChange(tx, updatedItem.shipmentId, "delivered");

    return updatedItem;
  });
}
