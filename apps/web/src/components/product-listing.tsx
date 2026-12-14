
import { apiFetchJson } from "@/lib/api";
import type { Category, ProductListResponse, PublicVendorListItem } from "@/lib/types";
import ProductListingGrid from "./product-listing-grid";
import ProductToolbar from "@/app/(site)/urunler/product-toolbar";
import { CategoryNavSync } from "@/components/category-nav-context";

export interface ProductListingParams {
  category?: string;
  cursor?: string;
  // bkz. kullanıcı isteği: "sonraki sayfaya geçtikten sonra önceki sayfaya
  // geçiş yok" - cursor tabanlı sayfalama (bkz. catalog.service.ts) doğası
  // gereği tek yönlü; ziyaret edilen cursor'lar bu param'da virgülle ayrılmış
  // bir yığın (stack) olarak URL'de taşınır. Sadece "önceki sayfa" linkinin
  // hedefini hesaplamak için istemci tarafında kullanılır, API'ye gönderilmez.
  pc?: string;
  search?: string;
  saleOnly?: string;
  secondHand?: string;
  minDiscountPercent?: string;
  size?: string;
  fitToMe?: string;
  color?: string;
  features?: string;
  brand?: string;
  vendor?: string;
  minRating?: string;
  minPrice?: string;
  maxPrice?: string;
  sort?: string;
  // bkz. denetim raporu madde 11: "Ürün Durumu, Satıcı tipi, Ücretsiz kargo".
  condition?: string;
  campaignId?: string;
  photoReviews?: string;
  freeShipping?: string;
  vendorType?: string;
}

async function getProducts(params: ProductListingParams): Promise<ProductListResponse & { failed?: boolean }> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value && key !== "pc") query.set(key, value);
  }
  try {
    query.set("includeTotal", "true");
    return await apiFetchJson<ProductListResponse>(`/products?${query.toString()}`);
  } catch {
    return { items: [], nextCursor: null, failed: true };
  }
}

async function getCategories(): Promise<Category[]> {
  try {
    return await apiFetchJson<Category[]>("/categories");
  } catch {
    return [];
  }
}

async function getVendors(): Promise<PublicVendorListItem[]> {
  try {
    return await apiFetchJson<PublicVendorListItem[]>("/vendors");
  } catch {
    return [];
  }
}

// bkz. denetim raporu madde 11: "Marka" filtresi - sabit bir liste değil,
// mevcut kategori/fiyat/vb. filtrelere göre GERÇEKTEN sonuç döndürecek
// marka/renk değerleri (bkz. catalog.search.ts getProductFacets).
interface ListingFacets {
  vendorIds?: number[];
  priceRange?: { min: number; max: number };
  counts?: Record<string, Record<string, number>>;
  brands: string[];
  colors: string[];
  sizes?: string[];
  features?: { key: string; values: string[] }[];
  filterOrder?: string[];
  conditions?: string[];
  hasDiscounts?: boolean;
  hasPhotos?:boolean;
  hasRatings?: boolean;
}
async function getFacets(params: ProductListingParams): Promise<ListingFacets> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value && key !== "brand" && key !== "color" && key !== "sort" && key !== "cursor" && key !== "pc") query.set(key, value);
  }
  try {
    return await apiFetchJson<ListingFacets>(`/products/facets?${query.toString()}`);
  } catch {
    return { brands: [], colors: [] };
  }
}

interface Props {
  params: ProductListingParams;
  heading?: string;
  basePath?: string;
  lockedCategorySlug?: string;
  beforeToolbar?: React.ReactNode;
  themeClass?: string;
}

// gulumsalim.com'daki products.php'nin ürün listesi gövdesi - /urunler ve
// kategori/bölüm için temiz URL'ler kullanan sayfalar (/aksesuar,
// /sana-ozel gibi) arasında ortak. `basePath`, "sonraki sayfa" linkinin
// hangi temiz URL'e query ekleyerek devam edeceğini belirler.
export default async function ProductListing({
  params,
  heading: headingOverride,
  basePath = "/urunler",
  lockedCategorySlug,
  beforeToolbar,
  themeClass,
}: Props) {
  const [{ items, nextCursor, total, failed }, categories, vendors, facets, campaigns] = await Promise.all([
    getProducts(params),
    getCategories(),
    getVendors(),
    getFacets(params),
    apiFetchJson<{id:number; name:string}[]>("/campaigns").catch(() => []),
  ]);

  const matchedCategory = params.category ? categories.find((c) => c.slug === params.category) : undefined;
  const heading =
    headingOverride ??
    (params.search
      ? `"${params.search}" için sonuçlar`
      : params.saleOnly
        ? "İndirimli Ürünler"
        : params.secondHand
          ? "2. El Ürünleri"
          : (matchedCategory?.name ?? (params.sort === "newest" ? "Yeni Gelenler" : "Tüm Ürünler")));

  const resultCategorySlugs = new Set(items.map((p) => p.categorySlug));
  const resultCategories = categories.filter((c) => resultCategorySlugs.has(c.slug));

  return (
    <main className={themeClass ? `main-content catalog-edit ${themeClass}` : "main-content catalog-edit"}>
      <CategoryNavSync categories={resultCategories} />
      <div className="container-hero products-page">
        {beforeToolbar}

        <div className="products-layout">
          <ProductToolbar
            categories={categories}
            vendors={vendors.filter(v => !facets.vendorIds || facets.vendorIds.includes(v.id) || params.vendor?.split(",").includes(v.storeSlug))}
            campaigns={campaigns}
            counts={facets.counts}
            priceRange={facets.priceRange}
            brands={facets.brands}
            colors={facets.colors}
            sizes={facets.sizes}
            featureOptions={facets.features}
            filterOrder={facets.filterOrder}
            conditions={facets.conditions}
            hasDiscounts={facets.hasDiscounts}
            hasPhotos={facets.hasPhotos}
            hasRatings={facets.hasRatings}
            initial={params}
            basePath={basePath}
            lockedCategorySlug={lockedCategorySlug}
            heading={heading}
            resultCount={failed ? -1 : total ?? items.length}
          >

            {failed ? <p role="alert">Ürünler yüklenemedi. <a href={basePath + "?" + new URLSearchParams(Object.entries(params).filter(([,v]) => !!v) as [string,string][])}>Tekrar Dene</a></p> : <ProductListingGrid key={JSON.stringify(params)} params={params} initialItems={items} initialCursor={nextCursor} />}
          </ProductToolbar>
        </div>
      </div>
    </main>
  );
}
