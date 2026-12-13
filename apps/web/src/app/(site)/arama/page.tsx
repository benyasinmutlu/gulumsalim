import Link from "next/link";
import type { Metadata } from "next";
import { apiFetchJson } from "@/lib/api";
import type { SearchMatches } from "@/lib/types";
import ProductListing, { type ProductListingParams } from "@/components/product-listing";

async function getMatches(q: string): Promise<SearchMatches> {
  try {
    return await apiFetchJson<SearchMatches>(`/search-matches?q=${encodeURIComponent(q)}`);
  } catch {
    return { categories: [], vendors: [] };
  }
}

// bkz. listeleme denetimi PL-3: kategori sayfası gibi TÜM sorgu parametreleri
// (cursor, sort, fiyat/beden/marka filtreleri) okunur - önceden yalnız
// search+category okunduğu için "Sonraki Sayfa" hep 1. sayfayı, filtre ve
// sıralama değişiklikleri de aynı sonucu gösteriyordu.
interface Props {
  searchParams: Promise<ProductListingParams>;
}

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const { search } = await searchParams;
  const q = (typeof search === "string" ? search : "").trim();
  if (!q) return { title: "Arama | Gülüm Şalım" };
  return { title: `"${q}" Arama Sonuçları | Gülüm Şalım` };
}

// gulumsalim.com'daki search.php'nin karşılığı - arama kutusundan Enter'a
// basınca gelinen sayfa: ürün sonuçlarının üstünde eşleşen mağaza ve
// kategori özeti, altında da /urunler ile aynı filtre/sayfalama deneyimi.
export default async function SearchPage({ searchParams }: Props) {
  const query = await searchParams;
  const q = (typeof query.search === "string" ? query.search : "").trim();

  if (!q) {
    return (
      <main className="main-content">
        <div className="container-hero products-page">
          <span className="hero-tag products-page-eyebrow">Arama</span>
          <h1 className="products-page-title">Ne arıyorsunuz?</h1>
          <div className="empty-state">
            <i className="fas fa-magnifying-glass" aria-hidden />
            <p>Ürün, mağaza veya kategori aramak için yukarıdaki arama kutusunu kullanın.</p>
            {/* bkz. mobil denetim: "yukarıdaki arama kutusunu kullanın" metni
                mobilde yanıltıcı - header'da sabit bir kutu yok, sadece arama
                sayfasını açan bir büyüteç ikonu var. Bu sayfayı kendi
                başına yeterli kılan, JS gerektirmeyen (native GET form) bir
                arama kutusu - sadece mobilde görünür, masaüstü değişmiyor. */}
            <form action="/arama" method="GET" className="search-empty-form">
              <input type="search" name="search" aria-label="Ürün, mağaza veya kategori ara" placeholder="Ürün, mağaza veya kategori ara..." className="form-control" autoFocus />
              <button type="submit" className="btn btn-primary" aria-label="Ara">
                <i className="fas fa-magnifying-glass" />
              </button>
            </form>
          </div>
        </div>
      </main>
    );
  }

  const matches = await getMatches(q);
  const hasMatches = matches.categories.length > 0 || matches.vendors.length > 0;

  return (
    <ProductListing
      params={{ ...query, search: q, category: query.category || undefined }}
      basePath="/arama"
      heading={`"${q}" için arama sonuçları`}
      beforeToolbar={
        hasMatches ? (
          <div className="search-matches">
            {matches.vendors.length > 0 && (
              <div className="search-match-group">
                <h3 className="search-match-group-title">Mağazalar ({matches.vendors.length})</h3>
                <div className="search-match-chips">
                  {matches.vendors.map((v) => (
                    <Link key={v.id} href={`/${v.storeSlug}`} className="search-match-vendor-chip">
                      <span className="search-match-vendor-avatar">
                        {v.logo ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={v.logo} alt="" />
                        ) : (
                          <i className="fas fa-store" />
                        )}
                      </span>
                      <span>{v.storeName}</span>
                    </Link>
                  ))}
                </div>
              </div>
            )}
            {matches.categories.length > 0 && (
              <div className="search-match-group">
                <h3 className="search-match-group-title">Kategoriler</h3>
                <div className="search-match-chips">
                  {matches.categories.map((c) => (
                    <Link key={c.id} href={`/${c.slug}`} className="btn btn-secondary btn-sm">
                      {c.name}
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : undefined
      }
    />
  );
}
