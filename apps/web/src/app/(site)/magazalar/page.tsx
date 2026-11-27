import type { Metadata } from "next";
import Link from "next/link";
import { apiFetchJson, publicFetchJson } from "@/lib/api";
import { SITE_ORIGIN } from "@/lib/env";
import type { ProductListItem, PublicVendorListItem } from "@/lib/types";
import StoresFilterBar from "./stores-filter-bar";
import VendorDiscoverShelf, { vendorAvgRating } from "@/components/vendor-discover-shelf";

interface Props {
  searchParams: Promise<{ s?: string; sort?: string; verified?: string; sayfa?: string }>;
}

// bkz. mağaza UI denetimi VU-15: sayfadaki tüm mağazaların rafları tek bir
// toplu istekle (GET /vendor-shelves, en fazla 12 mağaza) gelir.
const VENDORS_PER_PAGE = 12;

function parsePage(value: string | undefined): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 1 ? n : 1;
}

// bkz. mağaza UI denetimi VU-13: kök layout'un canonical'ı (anasayfa) miras
// alınıyordu; Google /magazalar'ı anasayfanın kopyası sayıyordu.
export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const page = parsePage((await searchParams).sayfa);
  const canonical = page > 1 ? `${SITE_ORIGIN}/magazalar?sayfa=${page}` : `${SITE_ORIGIN}/magazalar`;
  const title = "Mağazalar | Gülüm Şalım";
  const description = "Gülüm Şalım'daki tüm satıcı mağazalarını keşfedin, favori butiklerinizi takip edin.";
  return {
    title,
    description,
    alternates: { canonical },
    openGraph: { title, description, type: "website", url: canonical },
  };
}

async function getVendors(): Promise<PublicVendorListItem[]> {
  try {
    return await apiFetchJson<PublicVendorListItem[]>("/vendors");
  } catch {
    return [];
  }
}

const SHELF_PRODUCT_LIMIT = 8;

// bkz. kullanıcı isteği: "mağazalardaki popüler ürünler gözüksün" - her
// mağazanın puan bazlı popüler ürünleri (GET /products?vendor=&sort=popular ile
// aynı Meilisearch sıralaması, bkz. catalog.search.ts).
// bkz. mağaza UI denetimi VU-15: eskiden mağaza başına ayrı bir arama isteği
// atılıyor, arama boş/başarısız dönünce de ziyaret sayacını artıran
// GET /vendors/:slug'a düşülüyordu. Artık sayfadaki mağazaların rafları tek
// istekte gelir, kişisel olmadığı için çerez taşınmaz; ürün alınamayan mağazanın
// rafı yalnız mağaza bağlantısıyla gösterilir.
async function getShelfProducts(storeSlugs: string[]): Promise<Record<string, ProductListItem[]>> {
  if (storeSlugs.length === 0) return {};
  try {
    const res = await publicFetchJson<{ shelves: Record<string, ProductListItem[]> }>(
      `/vendor-shelves?slugs=${encodeURIComponent(storeSlugs.join(","))}&limit=${SHELF_PRODUCT_LIMIT}`,
    );
    return res.shelves;
  } catch {
    return {};
  }
}

function sortVendors(vendors: PublicVendorListItem[], sort: string): PublicVendorListItem[] {
  const sorted = [...vendors];
  switch (sort) {
    case "rating":
      return sorted.sort((a, b) => (vendorAvgRating(b.avgRating) ?? 0) - (vendorAvgRating(a.avgRating) ?? 0));
    case "products":
      return sorted.sort((a, b) => b.productCount - a.productCount);
    case "followers":
      return sorted.sort((a, b) => b.followerCount - a.followerCount);
    case "name":
      return sorted.sort((a, b) => a.storeName.localeCompare(b.storeName, "tr"));
    default:
      return sorted.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }
}

// bkz. kullanıcı isteği: "/magazalar burayı düzenle ve tasarımı iyileştir
// hataları ve eksiklikleri çöz tamamen" - eski halinde: kapak görseli
// hiç çekilip gösterilmiyordu (sadece logo), sıralama/filtre yoktu, takipçi
// sayısı hiç görünmüyordu, kaç mağaza bulunduğu belli değildi.
// bkz. kullanıcı isteği (2026-08-02): "mağazalar yeri keşfet sistemi
// şeklinde olsun mağazaların ürünleri listelensin mağazaya git şeklinde
// olsun mağazalardaki popüler ürünler gözüksün" - düz mağaza kartı ızgarası
// yerine, her mağaza için popüler ürünlerini gösteren bir raf (bkz.
// VendorDiscoverShelf, CategoryDealShelf ile aynı .deal-shelf görsel dili).
export default async function StoresPage({ searchParams }: Props) {
  const { s, sort = "newest", verified, sayfa } = await searchParams;
  const allVendors = await getVendors();
  let vendors = s ? allVendors.filter((v) => v.storeName.toLocaleLowerCase("tr-TR").includes(s.toLocaleLowerCase("tr-TR"))) : allVendors;
  if (verified === "1") vendors = vendors.filter((v) => v.isVerified);
  vendors = sortVendors(vendors, sort).filter((v) => v.productCount > 0);

  const pageCount = Math.max(1, Math.ceil(vendors.length / VENDORS_PER_PAGE));
  const page = Math.min(parsePage(sayfa), pageCount);
  const pageVendors = vendors.slice((page - 1) * VENDORS_PER_PAGE, page * VENDORS_PER_PAGE);
  const shelfProducts = await getShelfProducts(pageVendors.map((v) => v.storeSlug));
  const shelves = pageVendors.map((v) => ({ vendor: v, products: shelfProducts[v.storeSlug] ?? [] }));
  const pageHref = (target: number) => {
    const params = new URLSearchParams();
    if (s) params.set("s", s);
    if (sort !== "newest") params.set("sort", sort);
    if (verified === "1") params.set("verified", "1");
    if (target > 1) params.set("sayfa", String(target));
    const query = params.toString();
    return query ? `/magazalar?${query}` : "/magazalar";
  };

  return (
    <main className="main-content">
      <div className="breadcrumb-bar">
        <div className="container-hero">
          <div className="breadcrumb">
            <Link href="/">Ana Sayfa</Link> <span className="sep">{">"}</span> <span className="current">Mağazalar</span>
          </div>
        </div>
      </div>

      {/* bkz. hesabım karşılama bandından farklı bir kompozisyon: burada
          bant sadece bilgilendirici değil, arama/sıralama/filtre KENDİSİ
          bandın içinde yaşıyor - mağaza keşfi öncelikle bir arama eylemi. */}
      <section className="store-discover-hero">
        <div className="container-hero">
          <span className="hero-tag">Keşfet</span>
          <h1 className="store-discover-title">Mağazalar</h1>
          <p className="store-discover-sub">
            Gülüm Şalım&apos;daki tüm satıcı mağazalarını keşfedin, favori butiklerinizi takip edin.
          </p>
          <div className="store-discover-controls">
            <form className="store-discover-search" method="GET" action="/magazalar">
              <input type="text" name="s" defaultValue={s ?? ""} placeholder="Mağaza ara..." />
              <button type="submit" aria-label="Ara">
                <i className="fas fa-search" />
              </button>
            </form>
            <StoresFilterBar s={s} sort={sort} verified={verified} />
          </div>
        </div>
      </section>

      <div className="container-hero">
        <div className="stores-result-count">{vendors.length} mağaza bulundu</div>
        {shelves.length === 0 ? (
          <div className="empty-state">
            <i className="fas fa-store-slash" aria-hidden />
            <p>Bu aramaya uygun mağaza bulunamadı.</p>
          </div>
        ) : (
          <div>
            {shelves.map(({ vendor, products }) => (
              <VendorDiscoverShelf key={vendor.id} vendor={vendor} products={products} />
            ))}
          </div>
        )}
        {pageCount > 1 && (
          <div className="product-pagination">
            <div>
              {page > 1 && (
                <Link href={pageHref(page - 1)} className="btn btn-secondary">
                  <i className="fas fa-arrow-left" /> Önceki Sayfa
                </Link>
              )}
            </div>
            <div>
              {page < pageCount && (
                <Link href={pageHref(page + 1)} className="btn btn-secondary">
                  Sonraki Sayfa <i className="fas fa-arrow-right" />
                </Link>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
