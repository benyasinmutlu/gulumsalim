// =============================================================================
// iyzico ödeme sepeti v2 (SAF: DB/ağ yok).
// =============================================================================
// v1 (eski): kalemler indirimsiz satır toplamıyla gidiyordu, price = ara
// toplam, paidPrice = sipariş toplamı. Kargo ve kupon/kampanya indirimi
// yalnız paidPrice - price farkında duruyordu; iyzico bu farkı TÜM kalemlere
// oransal yaydığı için her kalemin tahsil edilen tutarı (paid_amount) kargo
// payı taşıyordu (canlı örnek: sipariş 44, price 200, paidPrice 259.90).
//
// v2: her kalem müşterinin o kalem için ödediği NET tutarla gider (kalem
// toplamı - satıcı kampanya payı - platform indirim payı), kargo ücreti
// alınan her satıcı için ayrı bir VIRTUAL "Kargo" kalemi eklenir ve
// price = paidPrice = sipariş toplamı = Σ kalemler. Böylece iyzico hiçbir
// tutarı yaymaz: kalem iadesi kalemin net tutarı, kargo iadesi kargo
// kaleminin kendi işlem kimliğiyle yapılır (bkz. order_shipping_charges).
import { formatKurus, orderItemNetKurus, toKurus } from "../accounting/accounting-money";

export const PAYMENT_BASKET_VERSION_LEGACY = 1;
export const PAYMENT_BASKET_VERSION_V2 = 2;

// iyzico 0 TL (ya da negatif) sepet kalemini kabul etmez. %100 kupon/kampanya
// bir kalemi 0 TL'ye düşürürse checkout bu hatayla reddedilir (stok
// rezervasyonu ve sipariş açılmadan); kalemi başka kalemlere "katlamak"
// kalem bazlı iadeyi bozacağı için bilinçli olarak yapılmaz.
export class NonPositiveBasketItemError extends Error {
  constructor(readonly itemName: string) {
    super(`Sepet kalemi 0 TL'ye düştüğü için ödeme alınamaz: ${itemName}`);
  }
}

// Fiyat motoru ile sepetin tutarsız olduğu (programlama hatası) durum:
// iyzico zaten reddederdi; erken ve açık hata verilir.
export class BasketTotalMismatchError extends Error {}

export function shippingBasketItemRef(orderNumber: string, vendorId: number): string {
  return `kargo-${orderNumber}-${vendorId}`;
}

export interface BasketOrderItemInput {
  paymentItemRef: string;
  name: string;
  total: string;
  // Satıcı finansmanlı kampanya payı (order_items.campaign_discount).
  campaignDiscount: string;
  // Platform finansmanlı indirim payı (order_items.platform_discount).
  platformDiscount: string;
}

export interface BasketShippingInput {
  paymentItemRef: string;
  vendorId: number;
  storeName?: string | null;
  amount: string;
}

export interface IyzicoBasketItem {
  id: string;
  name: string;
  category1: string;
  itemType: "PHYSICAL" | "VIRTUAL";
  price: string;
}

export interface PaymentBasketV2 {
  price: string;
  paidPrice: string;
  basketItems: IyzicoBasketItem[];
}

export function buildPaymentBasketV2(input: {
  total: string;
  items: BasketOrderItemInput[];
  shipping: BasketShippingInput[];
}): PaymentBasketV2 {
  const totalKurus = toKurus(input.total);
  if (totalKurus === null) throw new BasketTotalMismatchError("Geçersiz sipariş toplamı");
  let sum = 0n;
  const basketItems: IyzicoBasketItem[] = [];
  for (const item of input.items) {
    const net = orderItemNetKurus(item.total, item.campaignDiscount, item.platformDiscount);
    if (net <= 0n) throw new NonPositiveBasketItemError(item.name);
    sum += net;
    basketItems.push({ id: item.paymentItemRef, name: item.name, category1: "Giyim", itemType: "PHYSICAL", price: formatKurus(net) });
  }
  for (const charge of input.shipping) {
    const amount = toKurus(charge.amount);
    if (amount === null || amount <= 0n) throw new NonPositiveBasketItemError("Kargo");
    sum += amount;
    basketItems.push({
      id: charge.paymentItemRef,
      name: charge.storeName ? `Kargo Ücreti - ${charge.storeName}` : "Kargo Ücreti",
      category1: "Kargo",
      itemType: "VIRTUAL",
      price: formatKurus(amount),
    });
  }
  if (basketItems.length === 0 || sum !== totalKurus) {
    throw new BasketTotalMismatchError(`Sepet kalemleri toplamı (${formatKurus(sum)}) sipariş toplamına (${formatKurus(totalKurus)}) eşit değil`);
  }
  const price = formatKurus(totalKurus);
  return { price, paidPrice: price, basketItems };
}
