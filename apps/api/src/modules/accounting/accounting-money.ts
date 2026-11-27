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

export type RefundAmountBasis = "paid_amount" | "item_total" | "legacy_item_total";

// bkz. muhasebe denetim raporu B4: kalem bazlı iade tutarı. iyzico'nun bu
// kalem için gerçekten tahsil ettiği paidPrice (order_items.paid_amount)
// biliniyorsa iade onu ASLA aşamaz: sipariş geneli kupon/kampanya varsa
// paid_amount < kalem toplamı olur ve paid_amount iade edilir. Kargo payı
// yüzünden paid_amount > kalem toplamı ise MEVCUT davranış korunur (yalnız
// kalem toplamı; kargo bedelinin iadesi ayrı bir iş/hukuk kararı - runbook
// açık sorular). paid_amount yoksa (eski siparişler) kalem toplamına düşülür.
export function resolveRefundAmount(
  itemTotal: string,
  paidAmount: string | null | undefined,
): { amount: string; basis: RefundAmountBasis } {
  const totalKurus = toKurus(itemTotal);
  if (totalKurus === null) throw new Error("Geçersiz kalem tutarı");
  const paidKurus = toKurus(paidAmount);
  if (paidKurus === null) return { amount: formatKurus(totalKurus), basis: "legacy_item_total" };
  if (paidKurus < totalKurus) return { amount: formatKurus(paidKurus), basis: "paid_amount" };
  return { amount: formatKurus(totalKurus), basis: "item_total" };
}
