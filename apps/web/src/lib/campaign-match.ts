import type { ActiveCampaign } from "./types";

// bkz. satın alma denetimi PF-7: sunucu (campaign.service.ts) sepete TEK bir
// yüzde kampanyası uygular - sepete en yüksek indirim tutarını sağlayanı,
// yalnız kapsadığı ürünlere - ve kuponla kampanyadan avantajlı olanı seçer.
// Rozet "bu ürün kampanyada" der; indirimin sepette her durumda bu ürüne
// uygulanacağını vaat etmez. Kural metni rozetle birlikte gösterilir.
export const CAMPAIGN_STACKING_NOTE =
  "Kampanyalar ve kuponlar birleştirilmez: sepette en yüksek indirimi sağlayan tek kampanya veya kupon uygulanır.";

export function bestCampaignPercent(
  campaigns: ActiveCampaign[],
  product: { id: number; categorySlug: string; vendorSlug: string },
): number | null {
  return bestCampaignForProduct(campaigns, product)?.value ?? null;
}

export function bestCampaignForProduct(
  campaigns: ActiveCampaign[],
  product: { id: number; categorySlug: string; vendorSlug: string },
  now = new Date(),
): ActiveCampaign | null {
  let best: ActiveCampaign | null = null;
  for (const campaign of campaigns) {
    if (campaign.type !== "percent") continue;
    if (campaign.startsAt && new Date(campaign.startsAt) > now) continue;
    // Sunucudaki isLive ile aynı: bitiş anı dahil.
    if (campaign.endsAt && new Date(campaign.endsAt) < now) continue;
    const matches =
      campaign.scope === "all" ||
      (campaign.scope === "category" && campaign.scopeSlug === product.categorySlug) ||
      (campaign.scope === "vendor" && campaign.scopeSlug === product.vendorSlug) ||
      (campaign.scope === "product" && campaign.scopeId === product.id);
    if (matches && (!best || campaign.value > best.value)) best = campaign;
  }
  return best && best.value > 0 ? best : null;
}
