import Link from "next/link";
import type { PublicVendorListItem, ProductListItem } from "@/lib/types";
import ProductCard from "@/components/product-card";
import HscrollArrows from "@/components/hscroll-arrows";

// bkz. mağaza UI denetimi VU-1: /vendors'taki avgRating Postgres NUMERIC'ten
// string gelir ("4.5000"); sayıya çevrilemeyen/0 değerler gösterilmez.
export function vendorAvgRating(value: PublicVendorListItem["avgRating"] | undefined): number | null {
  const n = value === null || value === undefined ? NaN : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// bkz. kullanıcı isteği: "mağazalar yeri keşfet sistemi şeklinde olsun
// mağazaların ürünleri listelensin mağazaya git şeklinde olsun mağazalardaki
// popüler ürünler gözüksün" - CategoryDealShelf ile aynı .deal-shelf görsel
// dili, başlık satırında bu sefer mağaza kimliği (logo + isim + puan) ve
// sağda ayrı bir "Mağazaya Git" bağlantısı var.
export default function VendorDiscoverShelf({
  vendor,
  products,
}: {
  vendor: PublicVendorListItem;
  products: ProductListItem[];
}) {
  const storeHref = `/${vendor.storeSlug}`;
  const rating = vendorAvgRating(vendor.avgRating);
  return (
    <div className="deal-shelf deal-shelf-vendor">
      <div className="deal-shelf-header">
        <Link href={storeHref} className="deal-shelf-title deal-shelf-vendor-title">
          <span className="deal-shelf-vendor-avatar">
            {vendor.logo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={vendor.logo} alt={vendor.storeName} loading="lazy" decoding="async" />
            ) : (
              vendor.storeName.charAt(0)
            )}
          </span>
          <span>
            {vendor.storeName}
            {vendor.isVerified && <i className="fas fa-circle-check deal-shelf-vendor-verified" title="Doğrulanmış Mağaza" />}
          </span>
          {rating !== null && (
            <span className="deal-shelf-vendor-rating">
              <i className="fas fa-star" /> {rating.toFixed(1)}
            </span>
          )}
        </Link>
        <Link href={storeHref} className="deal-shelf-vendor-cta">
          Mağazaya Git <i className="fas fa-arrow-right" />
        </Link>
      </div>
      {products.length > 0 ? (
        <HscrollArrows>
          <div className="deal-shelf-products product-grid hscroll shelf-landscape">
            {products.map((p) => (
              <ProductCard key={p.id} product={p} />
            ))}
          </div>
        </HscrollArrows>
      ) : (
        // bkz. mağaza UI denetimi VU-15: popüler ürünler alınamadığında mağaza
        // sayılan ikinci bir istek atılmıyor; raf yalnız mağaza bağlantısıyla kalır.
        <p className="deal-shelf-empty" style={{ fontSize: "0.85rem", color: "var(--color-text-light)", padding: "8px 0" }}>
          Ürünleri görmek için <Link href={storeHref}>mağazayı ziyaret edin</Link>.
        </p>
      )}
    </div>
  );
}
