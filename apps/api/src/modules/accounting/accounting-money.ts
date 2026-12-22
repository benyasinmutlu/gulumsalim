// =============================================================================
// Muhasebe katmanının SAF para yardımcıları (DB/ağ yok -> kolay test).
// =============================================================================
// Tutarlar burada ASLA JS float'ı ile hesaplanmaz: numeric kolonlardan gelen
// ondalık string'ler (ör. "149.90") veya iyzico'nun döndürdüğü değerler
// (ör. "149.9" / 149.9) BigInt kuruşa çevrilir, karşılaştırma/seçim kuruşta
// yapılır ve sonuç yine 2 haneli kesin bir string olarak geri verilir.

const MONEY_PATTERN = /^(0|[1-9]\d*)(?:\.(\d+))?$/;

// Negatif olmayan bir tutarı kuruşa çevirir. Sondaki sıfırlar atılır
// ("1.10000000" -> 110n); bundan sonra 2'den fazla anlamlı ondalık kalırsa
// (ör. "33.333") ya da biçim geçersizse null döner - yuvarlama UYDURULMAZ.
export function toKurus(value: string | number | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const match = MONEY_PATTERN.exec(text);
  if (!match?.[1]) return null;
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > 2) return null;
  return BigInt(match[1]) * 100n + BigInt(fraction.padEnd(2, "0"));
}

export function formatKurus(kurus: bigint): string {
  const negative = kurus < 0n;
  const abs = negative ? -kurus : kurus;
  return `${negative ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
}

// "149.9" -> "149.90"; geçersiz/yuvarlama gerektiren değerlerde null.
export function normalizeMoney(value: string | number | null | undefined): string | null {
  const kurus = toKurus(value);
  return kurus === null ? null : formatKurus(kurus);
}

// iyzico, sipariş geneli kupon/kampanya indirimini kalemlere oransal dağıtır
// ve kalem paidPrice'ı "89.98648649" gibi çok haneli gelebilir. Kalem bazlı
// iade TAVANI olarak kullanıldığından kuruşa AŞAĞI yuvarlanır: iade asla
// iyzico'nun o kalem için tahsil ettiğini aşamaz (aşarsa iyzico reddeder).
// Biçim geçersizse null.
export function floorMoneyToKurus(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const match = MONEY_PATTERN.exec(String(value).trim());
  if (!match?.[1]) return null;
  const fraction = (match[2] ?? "").slice(0, 2).padEnd(2, "0");
  return formatKurus(BigInt(match[1]) * 100n + BigInt(fraction));
}

// DB numeric kolonları zaten kesin değerdir; normalize edilemezse (beklenmez)
// ham string korunur - finansal olay yazımı bu yüzden asla iş akışını bozmaz.
export function exactMoney(value: string): string {
  return normalizeMoney(value) ?? value;
}

// Kalemin net tutarı = kalem toplamı - satıcı finansmanlı kampanya payı
// (order_items.campaign_discount) - platform finansmanlı indirim payı
// (order_items.platform_discount: kupon ya da platform kampanyası). Ödeme
// sepeti v2'de (bkz. orders/payment-basket.ts) iyzico'ya kalem bu tutarla
// gider; müşteri bu kalem için tam olarak bunu öder. Asla negatif değildir.
export function orderItemNetKurus(
  total: string,
  campaignDiscount: string | null | undefined,
  platformDiscount: string | null | undefined,
): bigint {
  const totalKurus = toKurus(total);
  if (totalKurus === null) throw new Error("Geçersiz kalem tutarı");
  const net = totalKurus - (toKurus(campaignDiscount ?? "0") ?? 0n) - (toKurus(platformDiscount ?? "0") ?? 0n);
  return net > 0n ? net : 0n;
}

export function orderItemNetAmount(
  total: string,
  campaignDiscount: string | null | undefined,
  platformDiscount: string | null | undefined,
): string {
  return formatKurus(orderItemNetKurus(total, campaignDiscount, platformDiscount));
}

// Satıcının satış değeri = kalem toplamı - satıcı finansmanlı kampanya payı.
// Hakediş brütü ve satıcı cezalarının (geç kargo %25, aldatıcı satış %100)
// tabanıdır. Kargo ücreti (platformun) ve kupon/platform kampanyası
// (platformun karşıladığı indirim) bu tutarı ETKİLEMEZ. Asla negatif değildir.
export function vendorSaleValue(total: string, vendorFundedCampaignDiscount: string | null | undefined): string {
  const totalKurus = toKurus(total) ?? 0n;
  const discountKurus = toKurus(vendorFundedCampaignDiscount ?? "0") ?? 0n;
  const base = totalKurus - discountKurus;
  return formatKurus(base > 0n ? base : 0n);
}

export type RefundAmountBasis = "paid_amount" | "item_total" | "item_net" | "legacy_item_total";

// bkz. muhasebe denetim raporu B4: kalem bazlı iade tutarı. iyzico'nun bu
// kalem için gerçekten tahsil ettiği paidPrice (order_items.paid_amount)
// biliniyorsa iade onu ASLA aşamaz: sipariş geneli kupon/kampanya varsa
// paid_amount < kalem toplamı olur ve paid_amount iade edilir.
// Ödeme sepeti v1 (eski siparişler): iyzico kargo ve indirimi kalemlere
// oransal yayıyordu; kargo payı yüzünden paid_amount > kalem toplamı ise
// MEVCUT davranış korunur (yalnız kalem toplamı). paid_amount yoksa kalem
// toplamına düşülür.
// Ödeme sepeti v2: kalem iyzico'ya net tutarıyla gider (kargo ayrı bir
// sepet kalemidir, bkz. order_shipping_charges); paid_amount = net tutar.
// netAmount yalnız v2 siparişlerde verilir: paid_amount okunamamışsa bile
// iade net tutarı aşmaz.
export function resolveRefundAmount(
  itemTotal: string,
  paidAmount: string | null | undefined,
  netAmount?: string | null,
): { amount: string; basis: RefundAmountBasis } {
  const totalKurus = toKurus(itemTotal);
  if (totalKurus === null) throw new Error("Geçersiz kalem tutarı");
  const netKurus = netAmount === null || netAmount === undefined ? null : toKurus(netAmount);
  const capKurus = netKurus !== null && netKurus < totalKurus ? netKurus : totalKurus;
  const paidKurus = toKurus(paidAmount);
  if (paidKurus === null) {
    return capKurus < totalKurus
      ? { amount: formatKurus(capKurus), basis: "item_net" }
      : { amount: formatKurus(totalKurus), basis: "legacy_item_total" };
  }
  if (paidKurus < totalKurus && paidKurus <= capKurus) return { amount: formatKurus(paidKurus), basis: "paid_amount" };
  if (capKurus < totalKurus) return { amount: formatKurus(capKurus), basis: "item_net" };
  return { amount: formatKurus(totalKurus), basis: "item_total" };
}

// Ödeme sepeti sürümüne göre kalemin iade tutarı (bkz. resolveRefundAmount).
// v1/eski siparişlerde net tutar verilmez: mevcut davranış korunur.
export function resolveItemRefundAmount(input: {
  total: string;
  paidAmount: string | null | undefined;
  campaignDiscount?: string | null;
  platformDiscount?: string | null;
  paymentBasketVersion?: number | null;
}): { amount: string; basis: RefundAmountBasis } {
  const netAmount = input.paymentBasketVersion === 2
    ? orderItemNetAmount(input.total, input.campaignDiscount, input.platformDiscount)
    : null;
  return resolveRefundAmount(input.total, input.paidAmount, netAmount);
}

// Kargo ücreti iadesi: siparişte o satıcı için alınan kargo ücreti, iyzico'nun
// kargo sepet kalemi için tahsil ettiği tutarla (paid_amount) sınırlıdır.
export function resolveShippingRefundAmount(amount: string, paidAmount: string | null | undefined): string {
  const amountKurus = toKurus(amount);
  if (amountKurus === null) throw new Error("Geçersiz kargo tutarı");
  const paidKurus = toKurus(paidAmount);
  return formatKurus(paidKurus !== null && paidKurus < amountKurus ? paidKurus : amountKurus);
}

// Float (JS number) para değerini tam kuruşa çevirir: 39.99 * 100 gibi
// ikili kayan nokta artığı en yakın kuruşa yuvarlanır. Yalnız zaten 2 haneli
// olduğu bilinen değerler (fiyat motorunun ara toplamları) için kullanılır.
export function numberToKurus(value: number): bigint {
  if (!Number.isFinite(value)) throw new Error("Geçersiz tutar");
  return BigInt(Math.round(value * 100));
}

export function kurusToNumber(kurus: bigint): number {
  return Number(kurus) / 100;
}

// Tutarın (kuruş) yüzdesi, tam kuruşa yarım kuruş YUKARI yuvarlanır. Yüzde en
// fazla 2 ondalıklıdır (kupon/kampanya değeri numeric(10,2)): 20.70 TL'nin
// %5'i = 1.035 -> 1.04 TL (float Math.round 1.03'e düşebiliyordu).
export function percentOfKurus(amountKurus: bigint, percent: number | string): bigint {
  const basisPoints = typeof percent === "string" ? toKurus(percent) : numberToKurus(percent);
  if (basisPoints === null || basisPoints < 0n) throw new Error("Geçersiz yüzde");
  if (amountKurus <= 0n) return 0n;
  return (amountKurus * basisPoints + 5000n) / 10000n;
}

// Toplamı (kuruş) ağırlıklara oransal dağıtır - en büyük kalan yöntemi: her
// pay floor(toplam * ağırlık / Σağırlık), kalan kuruşlar kesirli kısmı en
// büyük olanlara (eşitlikte önceki sıradakine) birer birer verilir. Payların
// toplamı kuruşu kuruşuna toplama eşittir; hiçbir pay negatif olmaz ve
// toplam <= Σağırlık iken hiçbir pay kendi ağırlığını aşmaz.
export function allocateKurusLargestRemainder(totalKurus: bigint, weights: bigint[]): bigint[] {
  if (totalKurus < 0n) throw new Error("Dağıtılacak tutar negatif olamaz");
  if (weights.some((weight) => weight < 0n)) throw new Error("Ağırlık negatif olamaz");
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0n);
  if (totalKurus === 0n) return weights.map(() => 0n);
  if (weightSum === 0n) throw new Error("Sıfır ağırlıkla tutar dağıtılamaz");
  const shares = weights.map((weight) => (totalKurus * weight) / weightSum);
  const remainders = weights.map((weight, index) => ({ index, remainder: (totalKurus * weight) % weightSum }));
  let left = totalKurus - shares.reduce((sum, share) => sum + share, 0n);
  remainders.sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index } of remainders) {
    if (left <= 0n) break;
    if (weights[index] === 0n) continue;
    shares[index] = shares[index]! + 1n;
    left -= 1n;
  }
  return shares;
}
