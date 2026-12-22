import { allocateKurusLargestRemainder, kurusToNumber, numberToKurus, percentOfKurus } from "../accounting/accounting-money";

export type CampaignType = "percent" | "free_shipping";
export type CampaignScope = "all" | "category" | "vendor" | "product";

export interface Campaign {
  id: number;
  type: CampaignType;
  scope: CampaignScope;
  scopeId: number | null;
  value: number;
  minOrderAmount: number | null;
  startsAt: Date | null;
  endsAt: Date | null;
  isActive: boolean;
  // Kampanya indirimini kim karşılar (bkz. campaigns.funded_by). Eski test/
  // çağıranlarda yoksa satıcı (mağazayla anlaşmalı kampanya) varsayılır.
  fundedBy?: "vendor" | "platform";
}

export interface CartItemForCampaign {
  productId: number;
  vendorId: number;
  categoryId: number;
  lineTotal: number;
}

export interface CampaignOutcome {
  discountAmount: number;
  appliedCampaignId: number | null;
  freeShippingVendorIds: number[];
  // Kazanan yüzde kampanyasının kalem bazlı payı (girdi sırasıyla hizalı;
  // kapsam dışı kalemlerde 0). Toplamı discountAmount'a kuruşu kuruşuna eşittir.
  itemDiscounts: number[];
  appliedCampaignFundedBy: "vendor" | "platform" | null;
}

// Kampanya indirimini uygun kalemlere satır tutarıyla orantılı dağıtır. Tam
// kuruşta en büyük kalan yöntemi kullanılır (bkz. accounting-money.ts
// allocateKurusLargestRemainder): paylar toplamı sipariş indirimine kuruşu
// kuruşuna eşittir, hiçbir pay negatif olmaz ve satır tutarını aşmaz. Tüm
// uygun kalemler aynı yüzdeyi aldığı için satır tutarıyla orantı yüzdeyle
// orantının aynısıdır (percent yalnız imza uyumu için durur).
export function allocateCampaignDiscount(lineTotals: number[], eligible: boolean[], _percent: number, total: number): number[] {
  const totalKurus = numberToKurus(total);
  const weights = lineTotals.map((line, index) => (eligible[index] ? numberToKurus(Math.max(0, line)) : 0n));
  const eligibleSum = weights.reduce((sum, weight) => sum + weight, 0n);
  if (totalKurus <= 0n || eligibleSum === 0n) return lineTotals.map(() => 0);
  const capped = totalKurus > eligibleSum ? eligibleSum : totalKurus;
  return allocateKurusLargestRemainder(capped, weights).map(kurusToNumber);
}

function matchesItem(campaign: Campaign, item: CartItemForCampaign): boolean {
  if (campaign.scope === "all") return true;
  if (campaign.scope === "category") return campaign.scopeId === item.categoryId;
  if (campaign.scope === "vendor") return campaign.scopeId === item.vendorId;
  return campaign.scopeId === item.productId;
}

function isLive(campaign: Campaign, now: Date): boolean {
  return campaign.isActive && (!campaign.startsAt || campaign.startsAt <= now) && (!campaign.endsAt || campaign.endsAt >= now);
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function minOrderBase(campaign: Campaign, items: CartItemForCampaign[], subtotal: number): number {
  if (campaign.scope !== "vendor") return subtotal;
  return roundMoney(items.filter((item) => item.vendorId === campaign.scopeId).reduce((sum, item) => sum + item.lineTotal, 0));
}

export function computeCampaigns(campaigns: Campaign[], items: CartItemForCampaign[], now = new Date()): CampaignOutcome {
  const subtotal = roundMoney(items.reduce((sum, item) => sum + item.lineTotal, 0));
  let discountAmount = 0;
  let appliedCampaignId: number | null = null;
  let itemDiscounts = items.map(() => 0);
  let appliedCampaignFundedBy: "vendor" | "platform" | null = null;
  const freeShippingVendorIds = new Set<number>();

  for (const campaign of campaigns) {
    if (!isLive(campaign, now)) continue;
    // Mağaza kampanyasının alt limiti yalnız o mağazanın sepetteki
    // ürünleriyle karşılanır; başka satıcıların ürünleri limiti doldurmaz.
    if (campaign.minOrderAmount !== null && minOrderBase(campaign, items, subtotal) < campaign.minOrderAmount) continue;

    const eligibleItems = items.filter((item) => matchesItem(campaign, item));
    if (eligibleItems.length === 0) continue;

    if (campaign.type === "free_shipping") {
      for (const item of eligibleItems) freeShippingVendorIds.add(item.vendorId);
      continue;
    }

    // Tam kuruşta, yarım kuruş yukarı yuvarlanır (float artığı yok).
    const eligibleKurus = eligibleItems.reduce((sum, item) => sum + numberToKurus(item.lineTotal), 0n);
    const candidate = kurusToNumber(percentOfKurus(eligibleKurus, campaign.value));
    if (candidate > discountAmount) {
      discountAmount = candidate;
      appliedCampaignId = campaign.id;
      appliedCampaignFundedBy = campaign.fundedBy ?? "vendor";
      itemDiscounts = allocateCampaignDiscount(
        items.map((item) => item.lineTotal),
        items.map((item) => matchesItem(campaign, item)),
        campaign.value,
        candidate,
      );
    }
  }

  return { discountAmount, appliedCampaignId, freeShippingVendorIds: [...freeShippingVendorIds], itemDiscounts, appliedCampaignFundedBy };
}

// Kupon ve kampanya birleşmez; büyük olan uygulanır. Eşitlikte girilen kupon
// tercih edilir - YALNIZ satıcı finansmanlı kampanya hariç: indirim müşteri
// için aynıyken platformun karşılayacağı kupon yerine satıcının zaten
// anlaştığı kampanya kullanılır (kupon da müşteride kalır).
export function pickBestDiscount(
  coupon: { discount: number; id: number | null; code: string | null },
  campaign: { discount: number; id: number | null; fundedBy?: "vendor" | "platform" | null },
) {
  const vendorFundedTie = campaign.fundedBy === "vendor"
    && campaign.id !== null
    && campaign.discount > 0
    && numberToKurus(campaign.discount) === numberToKurus(coupon.discount);
  if (coupon.discount >= campaign.discount && !vendorFundedTie) {
    return { discountAmount: coupon.discount, couponId: coupon.id, couponCode: coupon.code, campaignId: null };
  }
  return { discountAmount: campaign.discount, couponId: null, couponCode: null, campaignId: campaign.id };
}
