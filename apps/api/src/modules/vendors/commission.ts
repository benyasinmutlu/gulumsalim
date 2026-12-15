// Platform komisyonu (platformun cebinde kalan pay), kategoriye göre:
// Aksesuar %30, Kozmetik %20, diğer her şey %10 (Çantalar ve Ayakkabılar
// dahil - kullanıcı kararı 2026-11-30). Kural, ürünün kategorisi VEYA üst
// kategorisi bu slug'lardan biriyse uygulanır (alt kategoriler de kapsanır).
// Admin bir satıcıya özel oran (vendors.commissionRate) atadıysa o kazanır.
// Oran sipariş anında çözülüp order_items.commission_rate'e dondurulur,
// teslimde kazanç bu oranla oluşur ve vendor_earnings.commission_rate'e
// yazılır; sonradan kategori/oran değişse de geçmiş yeniden hesaplanmaz.
export const DEFAULT_COMMISSION_RATE = 10;

export const CATEGORY_COMMISSION_RULES: ReadonlyArray<{ slug: string; label: string; rate: number }> = [
  { slug: "aksesuar", label: "Aksesuar", rate: 30 },
  { slug: "kozmetik", label: "Kozmetik", rate: 20 },
];

// Panellerde gösterilen oran tablosu (kurallar + "diğer").
export function commissionTable(): Array<{ slug: string | null; label: string; rate: number }> {
  return [
    ...CATEGORY_COMMISSION_RULES.map(({ slug, label, rate }) => ({ slug, label, rate })),
    { slug: null, label: "Diğer tüm kategoriler", rate: DEFAULT_COMMISSION_RATE },
  ];
}

export interface CommissionInput {
  vendorOverride: string | number | null | undefined;
  categorySlug: string | null | undefined;
  parentCategorySlug: string | null | undefined;
}

export type CommissionSource = "vendor_override" | "category" | "default";

export function resolveCommissionRate(input: CommissionInput): { rate: number; source: CommissionSource } {
  if (input.vendorOverride !== null && input.vendorOverride !== undefined && input.vendorOverride !== "") {
    const override = Number(input.vendorOverride);
    if (Number.isFinite(override) && override >= 0 && override <= 100) return { rate: override, source: "vendor_override" };
  }
  for (const rule of CATEGORY_COMMISSION_RULES) {
    if (input.categorySlug === rule.slug || input.parentCategorySlug === rule.slug) {
      return { rate: rule.rate, source: "category" };
    }
  }
  return { rate: DEFAULT_COMMISSION_RATE, source: "default" };
}

// Sipariş anında order_items.commission_rate'e yazılan donmuş oran (numeric(5,2)).
export function commissionRateSnapshot(input: CommissionInput): string {
  return resolveCommissionRate(input).rate.toFixed(2);
}

// Kalemde donmuş oran (yoksa ya da geçersizse - elle bozulmuş veri - null).
export function frozenCommissionRate(snapshot: string | null | undefined): number | null {
  if (snapshot === null || snapshot === undefined || snapshot === "") return null;
  const frozen = Number(snapshot);
  return Number.isFinite(frozen) && frozen >= 0 && frozen <= 100 ? frozen : null;
}

// Teslimde kullanılacak oran: kalemde donmuş oran varsa o, yoksa (0090 öncesi
// kalem) bugünkü kurallara göre çözülen oran; lookup yalnız gerektiğinde çağrılır.
export async function commissionRateForDelivery(
  snapshot: string | null | undefined,
  lookup: () => Promise<CommissionInput>,
): Promise<number> {
  return frozenCommissionRate(snapshot) ?? resolveCommissionRate(await lookup()).rate;
}
