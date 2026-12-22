// =============================================================================
// Ödeme callback güvenlik doğrulaması (port: top-level güvenlik incelemesi).
// =============================================================================
// iyzico callback'i (retrieveCheckoutForm ile server-to-server alınsa da)
// sipariş kaydıyla açıkça eşleştirilir: token siparişin paymentRef'i olmalı,
// basketId siparişin numarası olmalı VE tutarlar (BigInt kuruş — float YOK)
// birebir eşleşmeli. Bu, tamper edilmiş/yanlış-tutarlı bir "success"
// callback'inin siparişi ödenmiş işaretlemesini engeller (defense-in-depth;
// mevcut app/ akışı tutar doğrulaması yapmıyordu).
import { floorMoneyToKurus } from "../accounting/accounting-money";

interface PaymentOrder {
  orderNumber: string;
  paymentRef: string | null;
  subtotal: string;
  total: string;
  // bkz. orders.payment_basket_version ve payment-basket.ts. Yoksa 1 (eski).
  paymentBasketVersion?: number | null;
}

interface PaymentResult {
  status: string;
  paymentStatus: string;
  fraudStatus?: number;
  token: string;
  basketId: string;
  price: string;
  paidPrice: string;
}

interface ProviderItemTransaction {
  itemId?: string;
  paymentTransactionId?: string;
  paidPrice?: string | number;
}

interface PaymentOrderItem {
  id: number;
  productId: number;
  paymentItemRef: string | null;
}

export interface VerifiedPaymentItem {
  orderItemId: number;
  paymentTransactionId: string;
  // bkz. muhasebe denetim raporu B4/H5: iyzico'nun bu kalem için tahsil ettiği
  // tutar, kuruşa aşağı yuvarlanmış 2 haneli string (iade tavanı; bkz.
  // floorMoneyToKurus). Eksik/geçersiz değerde alan hiç eklenmez; ödeme
  // kabulü bu alana BAĞLI DEĞİLDİR (yalnız kayıt amaçlı).
  paidPrice?: string;
}

// Ödeme sepeti v2'nin satıcı başına kargo kalemi (order_shipping_charges).
interface PaymentShippingCharge {
  id: number;
  paymentItemRef: string;
}

export interface VerifiedShippingCharge {
  shippingChargeId: number;
  paymentTransactionId: string;
  paidPrice?: string;
}

export interface VerifiedPaymentBasket {
  items: VerifiedPaymentItem[];
  shipping: VerifiedShippingCharge[];
}

// Sağlayıcının itemTransactions listesi siparişin sepetiyle BİREBİR eşleşmeli:
// v1 (kargo kalemi yok) = sipariş kalemleri; v2 = sipariş kalemleri + satıcı
// başına kargo kalemleri. Eksik, fazla, tekrarlı ya da tanınmayan kalem varsa
// null (ödeme doğrulanmış sayılmaz).
export function verifyPaymentBasketTransactions(
  providerItems: ProviderItemTransaction[] | undefined,
  orderItems: PaymentOrderItem[],
  shippingCharges: PaymentShippingCharge[] = [],
): VerifiedPaymentBasket | null {
  if (!providerItems || orderItems.length === 0 || providerItems.length !== orderItems.length + shippingCharges.length) return null;
  const byProviderId = new Map<string, { paymentTransactionId: string; paidPrice: string | null }>();
  for (const item of providerItems) {
    if (!item.itemId || !item.paymentTransactionId || byProviderId.has(item.itemId)) return null;
    byProviderId.set(item.itemId, { paymentTransactionId: item.paymentTransactionId, paidPrice: floorMoneyToKurus(item.paidPrice) });
  }

  const modern = orderItems.every((item) => item.paymentItemRef);
  const legacyProductIdsAreUnique = new Set(orderItems.map((item) => item.productId)).size === orderItems.length;
  if (!modern && !legacyProductIdsAreUnique) return null;
  // Kargo kalemi yalnız v2 (UUID referanslı) siparişlerde vardır.
  if (!modern && shippingCharges.length > 0) return null;

  const mapped: VerifiedPaymentItem[] = [];
  for (const item of orderItems) {
    const key = modern ? item.paymentItemRef! : String(item.productId);
    const provider = byProviderId.get(key);
    if (!provider) return null;
    mapped.push({
      orderItemId: item.id,
      paymentTransactionId: provider.paymentTransactionId,
      ...(provider.paidPrice ? { paidPrice: provider.paidPrice } : {}),
    });
  }
  const shipping: VerifiedShippingCharge[] = [];
  for (const charge of shippingCharges) {
    const provider = byProviderId.get(charge.paymentItemRef);
    if (!provider) return null;
    shipping.push({
      shippingChargeId: charge.id,
      paymentTransactionId: provider.paymentTransactionId,
      ...(provider.paidPrice ? { paidPrice: provider.paidPrice } : {}),
    });
  }
  return { items: mapped, shipping };
}

// v1 (kargo kalemsiz) eşleme - geriye dönük uyumlu yardımcı.
export function verifyPaymentItemTransactions(
  providerItems: ProviderItemTransaction[] | undefined,
  orderItems: PaymentOrderItem[],
): VerifiedPaymentItem[] | null {
  return verifyPaymentBasketTransactions(providerItems, orderItems, [])?.items ?? null;
}

// Para string'ini tam sayı kuruşa çevirir. En fazla 2 ondalık; "149.900"
// gibi geçersiz biçimler null döner (reddedilir). Float kullanılmaz.
function moneyInCents(value: string): bigint | null {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match?.[1]) return null;
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
}

// Sepet sürümüne göre iyzico'ya gönderilen "price": v1 = ara toplam
// (indirimsiz kalemler), v2 = sipariş toplamı (net kalemler + kargo
// kalemleri). paidPrice her iki sürümde de sipariş toplamıdır. Bilinmeyen
// sürüm hiçbir tutarla eşleşmez.
function expectedProviderPrice(order: PaymentOrder): string | null {
  const version = order.paymentBasketVersion ?? 1;
  if (version === 1) return order.subtotal;
  if (version === 2) return order.total;
  return null;
}

export function isVerifiedSuccessfulPayment(result: PaymentResult, order: PaymentOrder): boolean {
  const resultPrice = moneyInCents(result.price);
  const resultPaidPrice = moneyInCents(result.paidPrice);
  const expectedPriceText = expectedProviderPrice(order);
  const expectedPrice = expectedPriceText === null ? null : moneyInCents(expectedPriceText);
  const orderTotal = moneyInCents(order.total);

  return (
    result.status === "success"
    && result.paymentStatus === "SUCCESS"
    // iyzico: yalnizca fraudStatus=1 olan odeme sevk/teslim edilmeli.
    && result.fraudStatus === 1
    && result.token === order.paymentRef
    && result.basketId === order.orderNumber
    && resultPrice !== null
    && expectedPrice !== null
    && resultPrice === expectedPrice
    && resultPaidPrice !== null
    && resultPaidPrice === orderTotal
  );
}
