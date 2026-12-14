import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { vendors } from "../../db/schema/index";
import { fetchSocialProofByIds } from "../catalog/catalog.repository";
import { searchPopularProductsByVendors } from "../catalog/catalog.search";

// bkz. mağaza UI denetimi VU-15: /magazalar sayfası (12 mağaza/sayfa) her
// mağaza rafı için ayrı bir arama isteği atıyordu. Bu uç, sayfadaki tüm
// mağazaların popüler ürünlerini tek istekte döner.
export const MAX_SHELF_VENDORS = 12;
export const MAX_SHELF_PRODUCTS = 12;

export const vendorShelvesQuerySchema = z.object({
  slugs: z
    .string()
    .max(MAX_SHELF_VENDORS * 81)
    .transform((value) => [...new Set(value.split(",").map((slug) => slug.trim()).filter(Boolean))])
    .pipe(z.array(z.string().max(80)).min(1).max(MAX_SHELF_VENDORS)),
  limit: z.coerce.number().int().min(1).max(MAX_SHELF_PRODUCTS).default(8),
});

// Yalnız aktif mağazalar; ürünler arama dokümanındaki `visible` (ürün VE
// mağaza aktif) filtresiyle gelir - GET /products?vendor=&sort=popular ile
// aynı kural. Sonuç slug -> ürün listesi; bulunamayan/aktif olmayan mağaza
// anahtarı yanıtta yer almaz (web rafı yalnız mağaza bağlantısıyla gösterir).
export async function getVendorShelves(slugs: string[], limit: number) {
  const rows = await db
    .select({ id: vendors.id, storeSlug: vendors.storeSlug })
    .from(vendors)
    .where(and(inArray(vendors.storeSlug, slugs), eq(vendors.status, "active")));
  const byVendor = await searchPopularProductsByVendors(
    rows.map((row) => row.id),
    limit,
  );
  const counts = await fetchSocialProofByIds([...byVendor.values()].flat().map((item) => item.id));

  const shelves: Record<string, (ReturnType<typeof enrich>)[]> = {};
  function enrich(item: NonNullable<ReturnType<typeof byVendor.get>>[number]) {
    const count = counts.get(item.id);
    return {
      ...item,
      viewCount: count?.viewCount ?? 0,
      favoriteCount: count?.favoriteCount ?? 0,
      purchaseCount: count?.purchaseCount ?? 0,
    };
  }
  for (const row of rows) shelves[row.storeSlug] = (byVendor.get(row.id) ?? []).map(enrich);
  return shelves;
}
