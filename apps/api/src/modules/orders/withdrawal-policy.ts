// bkz. İptal ve İade Politikası (docs/3-iptal-iade politikası.docx) §1-2 ve
// satın alma denetimi PF-10: ALICI, ürünün tesliminden itibaren 14 gün
// içinde cayma hakkını kullanabilir. Sağlık/hijyen gerekçesiyle cayma hakkı
// olmayan kategoriler (Kozmetik & Parfüm) bu süreye hiç girmez.
//
// Not: politika ayrıca İç Giyim & Mayo/Bikini ve Küpe & Hijyenik Takı için
// cayma hakkı tanımıyor; katalogda bu kalemler için ayrı bir kategori veya
// ürün bayrağı henüz yok (bkz. rapor). Kategori eklendiğinde slug'ı buraya
// eklemek yeterlidir.
export const WITHDRAWAL_PERIOD_DAYS = 14;
export const NON_WITHDRAWABLE_CATEGORY_SLUGS: readonly string[] = ["kozmetik"];

const DAY_MS = 24 * 60 * 60 * 1000;

export type WithdrawalIneligibleReason = "not_delivered" | "expired" | "exempt_category";

export interface WithdrawalEligibility {
  eligible: boolean;
  reason: WithdrawalIneligibleReason | null;
  // Son gün (teslim anı + 14 gün). Teslim zamanı bilinmeyen eski kalemlerde null.
  deadline: Date | null;
}

export interface WithdrawalInput {
  vendorStatus: string;
  deliveredAt: Date | string | null;
  categorySlug: string | null;
  parentCategorySlug: string | null;
  now?: Date;
}

export function isWithdrawalExemptCategory(categorySlug: string | null, parentCategorySlug: string | null): boolean {
  return [categorySlug, parentCategorySlug].some((slug) => slug !== null && NON_WITHDRAWABLE_CATEGORY_SLUGS.includes(slug));
}

export function withdrawalEligibility(input: WithdrawalInput): WithdrawalEligibility {
  if (isWithdrawalExemptCategory(input.categorySlug, input.parentCategorySlug)) {
    return { eligible: false, reason: "exempt_category", deadline: null };
  }
  if (input.vendorStatus !== "delivered") return { eligible: false, reason: "not_delivered", deadline: null };
  // 0077 öncesi teslim edilen kalemlerde delivered_at yoktur: teslim anı
  // kanıtlanamadığı için tüketici aleyhine yorumlanmaz (süre işletilmez).
  if (!input.deliveredAt) return { eligible: true, reason: null, deadline: null };
  const deliveredAt = input.deliveredAt instanceof Date ? input.deliveredAt : new Date(input.deliveredAt);
  const deadline = new Date(deliveredAt.getTime() + WITHDRAWAL_PERIOD_DAYS * DAY_MS);
  const now = input.now ?? new Date();
  if (now.getTime() > deadline.getTime()) return { eligible: false, reason: "expired", deadline };
  return { eligible: true, reason: null, deadline };
}

export const WITHDRAWAL_REASON_MESSAGE: Record<WithdrawalIneligibleReason, string> = {
  not_delivered: "İade talebi yalnızca teslim edilmiş ürünler için açılabilir",
  expired: `Cayma (iade) süresi teslimattan itibaren ${WITHDRAWAL_PERIOD_DAYS} gündür; bu ürün için süre doldu`,
  exempt_category: "Bu ürün kategorisinde sağlık ve hijyen gerekçesiyle cayma (iade) hakkı bulunmamaktadır",
};
