import Link from "next/link";
import HeroSlider, { type HeroSlide } from "@/components/hero-slider";
import HeroMobileCarousel from "@/components/hero-mobile-carousel";
import ProductCard from "@/components/product-card";
import SectionHeading from "@/components/storefront/section-heading";
import type { ProductListItem } from "@/lib/types";
import styles from "@/components/storefront/storefront.module.css";

// GEÇİCİ önizleme (API'siz) - STOREFRONT ("ana dashboard") premium tasarımı.
// Onaylanınca gerçek (site)/page.tsx'e (veya /kesfet'e) bağlanır.

const NAMES = ["Çiçekli Yazlık Elbise", "Saten V-Yaka Gömlek", "Palazzo Pantolon", "Triko Hırka", "İpek Eşarp", "Dantel Bluz", "Blazer Ceket", "Midi Etek"];
const PHOTOS = ["elbiseler", "bluzlar", "pantolonlar", "ceketler", "aksesuarlar", "ust-giyim", "dis-giyim", "etekler"];
const photo = (name: string) => `/category-images/category-${name}.jpg`;

function mock(i: number): ProductListItem {
  const price = 259.9 + i * 45;
  const onSale = i % 2 === 0;
  const image = i === 7 ? null : photo(PHOTOS[i]!);
  return {
    id: i + 1,
    name: NAMES[i % NAMES.length]!,
    slug: `urun-${i + 1}`,
    basePrice: price.toFixed(2),
    compareAtPrice: onSale ? (price * 1.4).toFixed(2) : null,
    createdAt: new Date(Date.now() - i * 3600_000).toISOString(),
    vendorStoreName: ["Moda Butik", "Ela Concept", "Nar Çiçeği", "Beyaz Zambak"][i % 4]!,
    vendorSlug: "magaza",
    categorySlug: "elbise",
    primaryImageUrl: image,
    imageUrls: image ? [image, photo(PHOTOS[(i + 1) % PHOTOS.length]!)] : [],
    avgRating: i % 2 === 0 ? 4.6 : null,
    reviewCount: i * 4,
    viewCount: 120 + i * 20,
    favoriteCount: 6 + i * 3,
    purchaseCount: i % 3 === 0 ? 18 + i : 0,
    cartCount: 0,
    isSecondHand: i === 4,
  };
}
const products = Array.from({ length: 8 }, (_, i) => mock(i));

const slides: HeroSlide[] = products.slice(0, 3).map((product, i) => ({
  id: product.id,
  kind: "product",
  image: product.primaryImageUrl ?? "",
  title: product.name,
  subtitle: `${Number(product.basePrice).toLocaleString("tr-TR")} ₺`,
  linkUrl: null,
  buttonText: null,
  textColor: null,
  textPosition: null,
  sortOrder: i,
  isActive: true,
}));

const CATEGORIES = [
  { name: "Elbise", seed: "elbiseler" },
  { name: "Bluz & Gömlek", seed: "bluzlar" },
  { name: "Alt Giyim", seed: "pantolonlar" },
  { name: "Dış Giyim", seed: "ceketler" },
  { name: "Aksesuar", seed: "aksesuarlar" },
];

export default function StorefrontPreview() {
  return (
    <div className={styles.page}>
      <section className="container-hero preview-showcase" aria-label="Öne çıkan ürünler">
        <div className="hero-desktop-only"><HeroSlider slides={slides} /></div>
        <div className="hero-mobile-grid">
          <h1 className="deal-shelf-title">Öne Çıkanlar</h1>
          <HeroMobileCarousel products={products} preview />
        </div>
      </section>

      {/* ===== TRUST BAND ===== */}
      <section className={styles.section} style={{ paddingBottom: 0 }}>
        <div className="container">
          <div className={styles.trust}>
            {[
              { icon: "fa-shipping-fast", t: "Hızlı & Güvenilir Kargo", s: "Siparişlerin özenle yola çıkar" },
              { icon: "fa-undo", t: "14 Gün Koşulsuz İade", s: "Beğenmezsen kolayca iade et" },
              { icon: "fa-lock", t: "Güvenli Ödeme", s: "256-bit SSL ile korunur" },
              { icon: "fa-headset", t: "Yanındayız", s: "Her adımda destek" },
            ].map((it) => (
              <div key={it.t} className={styles.trustItem}>
                <span className={styles.trustIcon}>
                  <i className={`fas ${it.icon}`} />
                </span>
                <div>
                  <b>{it.t}</b>
                  <small>{it.s}</small>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <div id="preview-products" />
      {/* ===== SENİN İÇİN (kişiselleştirme / discovery) ===== */}
      <section className={styles.section}>
        <div className="container">
          <SectionHeading eyebrow="Senin için" title="Sana özel seçtik" subtitle="Zevkine ve son gezdiklerine göre." ctaHref="/sana-ozel" />
          <div className={styles.gridWrap}>
            {products.slice(0, 4).map((p) => (
              <ProductCard key={p.id} product={p} preview />
            ))}
          </div>
        </div>
      </section>

      {/* ===== KATEGORİ BENTO ===== */}
      <section className={`${styles.section} ${styles.sectionAlt}`}>
        <div className="container">
          <SectionHeading eyebrow="Koleksiyonlar" title="Kategorilere göre keşfet" ctaHref="/urunler" />
          <div className={styles.bento}>
            {CATEGORIES.map((c) => (
              <Link key={c.name} href="/urunler" className={styles.bentoTile}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={photo(c.seed)} alt="" />
                <div className={styles.bentoOverlay} />
                <div className={styles.bentoLabel}>
                  <b>{c.name}</b>
                  <span>
                    Keşfet <i className="fas fa-arrow-right" />
                  </span>
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* ===== İNDİRİMLİ ÜRÜNLER ===== */}
      <section className={styles.section}>
        <div className="container">
          <SectionHeading eyebrow="Fırsatlar" title="İndirimli ürünler" ctaHref="/urunler?saleOnly=true" />
          <div className={styles.gridWrap}>
            {products.slice(4, 8).map((p) => (
              <ProductCard key={p.id} product={p} preview />
            ))}
          </div>
        </div>
      </section>

      {/* ===== JOIN BAND ===== */}
      <section className={styles.section}>
        <div className="container">
          <div className={`${styles.band} ${styles.grain}`}>
            <div className={styles.bandEyebrow}>Ücretsiz Üyelik</div>
            <h2 className={styles.bandTitle}>Ayrıcalıklar seni bekliyor</h2>
            <p className={styles.bandLede}>
              Üye ol; favorilerini kaydet, siparişini adım adım takip et, mağazaları takip et — öneriler sana göre şekillensin.
            </p>
            <Link href="/kayit" className={styles.bandBtn}>
              Ücretsiz Üye Ol <i className="fas fa-arrow-right" />
            </Link>
          </div>
        </div>
      </section>
    </div>
  );
}
