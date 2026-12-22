import { getShippingConfig, shippingProvider } from "../../lib/shipping";
import { allocateKurusLargestRemainder, kurusToNumber, numberToKurus, toKurus } from "../accounting/accounting-money";
import { listActiveCampaigns } from "./campaign.repository";
import { computeCampaigns, pickBestDiscount } from "./campaign.service";
import {
  CouponExpiredError,
  CouponMinOrderError,
  CouponNotFoundError,
  CouponMembersOnlyError,
  CouponUsageLimitError,
  validateAndComputeDiscount,
} from "./coupon.service";

export interface CheckoutProductInfo {
  vendorId: number;
  categoryId: number;
  freeShipping?: boolean;
  storeName?: string;
}

export interface ResolvedCheckoutTotals {
  subtotal: number;
  shippingFee: number;
  shippingBreakdown: Array<{ storeName: string; fee: string; free: boolean }>;
  freeShippingThreshold: number;
  discountAmount: number;
  total: number;
  couponId: number | null;
  couponCode: string | null;
  campaignId: number | null;
  // Session kuponu bu küme için geçersiz olduğundan uygulanmadı (PF-18).
  couponIgnored?: boolean;
  // Satıcı finansmanlı kampanya kazandıysa kalem bazlı indirim payı (girdi
  // sırasıyla hizalı); kupon ya da platform finansmanlı kampanyada hepsi 0.
  // order_items.campaign_discount'a yazılır ve hakediş brütünden düşülür.
  vendorFundedItemDiscounts?: number[];
  // Platform finansmanlı indirimin (kupon ya da platform kampanyası) kalem
  // payı (girdi sırasıyla hizalı, tam kuruş, toplamı discountAmount'a eşit).
  // order_items.platform_discount'a yazılır; hakedişi etkilemez. Ödeme
  // sepeti v2'de kalemin net tutarını belirler (bkz. payment-basket.ts).
  platformFundedItemDiscounts?: number[];
  // Satıcı başına kargo ücreti (shippingBreakdown ile aynı hesap, satıcı
  // kimliğiyle); ücret > 0 olan her satıcı için ayrı kargo sepet kalemi açılır.
  vendorShipping?: Array<{ vendorId: number; storeName?: string; fee: number }>;
}

// Kupon indirimi tüm kalemlere satır tutarıyla orantılı, tam kuruşta (en
// büyük kalan) dağıtılır; paylar toplamı indirime eşittir.
export function allocateCouponDiscount(lineTotals: string[], discountAmount: number): number[] {
  const weights = lineTotals.map((line) => toKurus(line) ?? numberToKurus(Number(line)));
  const discountKurus = numberToKurus(discountAmount);
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0n);
  if (discountKurus <= 0n || weightSum === 0n) return lineTotals.map(() => 0);
  return allocateKurusLargestRemainder(discountKurus > weightSum ? weightSum : discountKurus, weights).map(kurusToNumber);
}

// Sepet, ödeme özeti, sözleşme ve gerçek sipariş aynı fiyat motorunu kullanır.
// Böylece müşteriye gösterilen kampanya/kupon/kargo tutarı ile ödeme sağlayıcısına
// gönderilen tutar birbirinden ayrılamaz.
export async function resolveCheckoutTotals(
  items: { productId: number; lineTotal: string }[],
  productMap: Map<number, CheckoutProductInfo>,
  couponCode: string | undefined,
  customerId: number | undefined,
  // bkz. satın alma denetimi PF-18: seçili alt küme fiyatlanırken bu kümeye
  // uymayan kupon hata fırlatmaz, yalnız uygulanmaz (couponIgnored: true).
  options: { ignoreInvalidCoupon?: boolean } = {},
): Promise<ResolvedCheckoutTotals> {
  const { shippingFee: baseShippingFee, freeShippingThreshold } = await getShippingConfig();
  const subtotal = items.reduce((sum, item) => sum + Number(item.lineTotal), 0);
  const campaigns = computeCampaigns(
    await listActiveCampaigns(),
    items.map((item) => {
      const product = productMap.get(item.productId);
      return {
        productId: item.productId,
        vendorId: product?.vendorId ?? 0,
        categoryId: product?.categoryId ?? 0,
        lineTotal: Number(item.lineTotal),
      };
    }),
  );
  const freeShippingVendors = new Set(campaigns.freeShippingVendorIds);
  // bkz. kargo/PTT denetim raporu Faz 3 (2026-09-10): "checkout provider
  // üzerinden shipping hesaplayacak" - hesap motoru (ManualShippingProvider)
  // BİREBİR AYNI computeVendorShipping()'i çalıştırıyor, sadece arkasında
  // bir soyutlama var. Kampanya/serbest-kargo çözümlemesi (freeShippingVendors)
  // KASITLI OLARAK burada kalıyor - bu checkout'un sorumluluğu, provider'ın
  // değil (bkz. lib/shipping.ts ShippingProvider yorumu).
  const shipping = await shippingProvider.calculateQuote(
    items.map((item) => {
      const product = productMap.get(item.productId);
      return {
        vendorId: product?.vendorId ?? 0,
        storeName: product?.storeName,
        lineTotal: Number(item.lineTotal),
        freeShipping: product?.freeShipping === true || (product ? freeShippingVendors.has(product.vendorId) : false),
      };
    }),
    baseShippingFee,
    freeShippingThreshold,
  );

  let couponDiscount = 0;
  let couponId: number | null = null;
  let appliedCouponCode: string | null = null;
  let couponIgnored = false;
  if (couponCode) {
    try {
      const result = await validateAndComputeDiscount(couponCode, customerId, subtotal);
      couponDiscount = result.discountAmount;
      couponId = result.coupon.id;
      appliedCouponCode = result.coupon.code;
    } catch (err) {
      if (!options.ignoreInvalidCoupon || !isCouponValidationError(err)) throw err;
      couponIgnored = true;
    }
  }
  const best = pickBestDiscount(
    { discount: couponDiscount, id: couponId, code: appliedCouponCode },
    { discount: campaigns.discountAmount, id: campaigns.appliedCampaignId, fundedBy: campaigns.appliedCampaignFundedBy },
  );
  const total = Math.round((subtotal - best.discountAmount + shipping.total + Number.EPSILON) * 100) / 100;
  const campaignWon = best.campaignId !== null;
  const vendorFundedItemDiscounts = campaignWon && campaigns.appliedCampaignFundedBy === "vendor"
    ? campaigns.itemDiscounts
    : items.map(() => 0);
  const platformFundedItemDiscounts = campaignWon
    ? (campaigns.appliedCampaignFundedBy === "platform" ? campaigns.itemDiscounts : items.map(() => 0))
    : allocateCouponDiscount(items.map((item) => item.lineTotal), best.discountAmount);

  return {
    subtotal,
    shippingFee: shipping.total,
    shippingBreakdown: shipping.breakdown.map((row) => ({
      storeName: row.storeName ?? "Mağaza",
      fee: row.fee.toFixed(2),
      free: row.free,
    })),
    freeShippingThreshold,
    total,
    couponIgnored,
    vendorFundedItemDiscounts,
    platformFundedItemDiscounts,
    vendorShipping: shipping.breakdown.map((row) => ({ vendorId: row.vendorId, storeName: row.storeName, fee: row.fee })),
    ...best,
  };
}

function isCouponValidationError(err: unknown): boolean {
  return (
    err instanceof CouponNotFoundError
    || err instanceof CouponExpiredError
    || err instanceof CouponMinOrderError
    || err instanceof CouponUsageLimitError
    || err instanceof CouponMembersOnlyError
  );
}
