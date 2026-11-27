import { findSelectableCategoryIdByValue } from "../catalog/category-guard";
import type { CategoryResolver } from "./types";

// DB-destekli kategori resolver: bir serbest-metin değeri (slug / slugify / isim)
// alıp kategori id'sine çözer. normalize/category.ts'e ve enrichment
// pipeline'ına enjekte edilir. (Kaynak: bulk-import resolveCategoryId -
// paylaşılabilir olması için buraya alındı.)
// bkz. listeleme denetimi PL-8: yalnız AKTİF kategorilere çözer ve 0076
// öncesi eski slug/isimleri ("Elbiseler", "Ayakkabı & Çanta") hedeflerine
// eşler - önceden pasif kategoriye düşen ürünler vitrinde 404 veriyordu.
export const resolveCategoryValue: CategoryResolver = async (value: string): Promise<number | null> => {
  return findSelectableCategoryIdByValue(value);
};
