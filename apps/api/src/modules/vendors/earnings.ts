import { DEFAULT_COMMISSION_RATE } from "./commission";
import { formatKurus,toKurus } from "../accounting/accounting-money";

export function calculateEarning(total: string, commissionRatePercent: number | null) {
  const rate=toKurus(commissionRatePercent??DEFAULT_COMMISSION_RATE);
  const gross=toKurus(total);
  if(rate===null || gross===null || rate>10000n)throw new Error("Geçersiz komisyon veya tutar");
  const commission=(gross*rate+5000n)/10000n;
  return {grossAmount:formatKurus(gross),commissionAmount:formatKurus(commission),netAmount:formatKurus(gross-commission)};
}

// Hakediş brütü = kalem toplamı - satıcı finansmanlı kampanya payı (>= 0).
export function earningGrossBase(total: string, vendorFundedCampaignDiscount: string | null | undefined): string {
  const totalKurus = toKurus(total) ?? 0n;
  const discountKurus = toKurus(vendorFundedCampaignDiscount ?? "0") ?? 0n;
  const base = totalKurus - discountKurus;
  return formatKurus(base > 0n ? base : 0n);
}

