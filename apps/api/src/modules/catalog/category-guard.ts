import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { categories } from "../../db/schema/index";
import { slugify } from "../../lib/slugify";

// bkz. listeleme denetimi PL-8: migration 0076 eski eş anlamlı kategorileri
// kanonik ağaca taşıyıp pasif bıraktı. Bu tablo apps/web/src/lib/
// category-redirects.ts ile BİREBİR AYNIDIR (web eski URL'leri yönlendirir, API
// eski tablo/feed değerlerini hedef kategoriye çözer) - birini değiştirirseniz
// diğerini de güncelleyin.
export const LEGACY_CATEGORY_SLUG_TARGETS: Readonly<Record<string, string>> = {
  "ayakkabi-canta": "cantalar",
  elbiseler: "elbise",
  bluzlar: "ust-giyim",
  pantolonlar: "alt-giyim",
  etekler: "alt-giyim",
  ceketler: "dis-giyim",
  aksesuarlar: "aksesuar",
};

export function resolveLegacyCategorySlug(slug: string): string | null {
  return LEGACY_CATEGORY_SLUG_TARGETS[slug] ?? null;
}

// Serbest metinden (slug, isim, "Elbiseler", "Ayakkabı & Çanta") denenecek
// slug adayları: kendisi, slugify hali ve bunların 0076 hedefleri.
export function categorySlugCandidates(value: string): string[] {
  const raw = value.trim();
  if (!raw) return [];
  const slugified = slugify(raw);
  const candidates = [raw, slugified];
  for (const candidate of [raw, slugified]) {
    const target = resolveLegacyCategorySlug(candidate);
    if (target) candidates.push(target);
  }
  return [...new Set(candidates.filter(Boolean))];
}

export type CategorySelectionProblem = "missing" | "inactive";

export function categorySelectionProblem(row: { isActive: boolean } | null | undefined): CategorySelectionProblem | null {
  if (!row) return "missing";
  if (!row.isActive) return "inactive";
  return null;
}

export class CategoryNotSelectableError extends Error {
  constructor(public readonly reason: CategorySelectionProblem) {
    super(
      reason === "missing"
        ? "Seçilen kategori bulunamadı; lütfen listeden bir kategori seçin."
        : "Seçilen kategori artık kullanılmıyor; lütfen güncel bir kategori seçin.",
    );
  }
}

// Satıcının ürün/feed kaynağı için seçebileceği kategori: var VE aktif.
// (Yaprak/üst kategori kuralı kasıtlı olarak eklenmedi.) Eksik id önceden
// FK hatasıyla 500, pasif id ise vitrinde 404 veren ürün demekti.
export async function assertSelectableCategory(categoryId: number): Promise<void> {
  const [row] = await db.select({ isActive: categories.isActive }).from(categories).where(eq(categories.id, categoryId)).limit(1);
  const problem = categorySelectionProblem(row);
  if (problem) throw new CategoryNotSelectableError(problem);
}

// Toplu yükleme, AI zenginleştirme ve öneri uçlarının ortak çözücüsü: yalnız
// AKTİF kategorilere çözer; eski (0076 öncesi) slug/isimler hedeflerine gider.
export async function findSelectableCategoryIdByValue(value: string): Promise<number | null> {
  const v = value.trim();
  if (!v) return null;
  for (const slug of categorySlugCandidates(v)) {
    const [row] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(and(eq(categories.slug, slug), eq(categories.isActive, true)))
      .limit(1);
    if (row) return row.id;
  }
  const [byName] = await db
    .select({ id: categories.id })
    .from(categories)
    .where(and(sql`lower(${categories.name}) = ${v.toLowerCase()}`, eq(categories.isActive, true)))
    .limit(1);
  return byName?.id ?? null;
}
