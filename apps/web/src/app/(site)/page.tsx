import HomeProductShelf from "@/components/home-product-shelf";
import StorefrontProductImage from "@/components/storefront-product-image";
import Link from "next/link";
import { apiFetchJson } from "@/lib/api";
import type {
  CampaignVendor,
  Category,
  CustomerProfile,
  ProductListItem,
  PublicVendorListItem,
  ResolvedHomepageCollection,
  ResolvedHomepageSection,
} from "@/lib/types";
import PopularVendorsSection from "@/components/popular-vendors-section";
import CampaignVendorsSection from "@/components/campaign-vendors-section";
import CategoryShowcaseStrip, { type HeroCategoryShowcaseItem } from "@/components/hero-category-showcase";
import NewArrivalsRow from "@/components/new-arrivals-row";
import CountdownTimer from "@/components/countdown-timer";
import ProductCard from "@/components/product-card";
import ScrollReveal from "@/components/scroll-reveal";
import PromoBannerImage from "@/components/promo-banner-image";
import PromoBannerLink from "@/components/promo-banner-link";
import PromoBannerImpression from "@/components/promo-banner-impression";
import QuickLinksRow from "@/components/quick-links-row";
import DiscountTiers from "@/components/discount-tiers";
import SectionAnalyticsTracker from "@/components/section-analytics-tracker";

async function getCurrentCustomer(): Promise<CustomerProfile | null> {
  try {
    return await apiFetchJson<CustomerProfile>("/auth/me");
  } catch {
    return null;
  }
}

async function getSaleProducts(): Promise<ProductListItem[]> {
  try {
    const res = await apiFetchJson<{ items: ProductListItem[] }>("/products?saleOnly=true&limit=8");
    return res.items;
  } catch {
    return [];
  }
}

async function getSeasonTrendProducts(): Promise<ProductListItem[]> {
  try {
    const res = await apiFetchJson<{ items: ProductListItem[] }>("/products?sort=popular&limit=16");
    return res.items;
  } catch {
    return [];
  }
}

async function getCategories(): Promise<Category[]> {
  try {
    return await apiFetchJson<Category[]>("/categories");
  } catch {
    return [];
  }
}

const FEATURED_CATEGORY_SLUGS = ["elbise", "giyim", "cantalar", "aksesuar"];

async function getCategoryShowcase(): Promise<HeroCategoryShowcaseItem[]> {
  const categories = await getCategories();
  const bySlug = new Map(categories.map((c) => [c.slug, c]));
  const picked = FEATURED_CATEGORY_SLUGS.map((slug) => bySlug.get(slug)).filter((c): c is Category => !!c);
  if (picked.length === 0) return [];
  const resolved = await Promise.all(
    picked.map(async (c): Promise<HeroCategoryShowcaseItem | null> => {
      if (c.image) return { id: c.id, name: c.name, slug: c.slug, image: c.image };
      try {
        const res = await apiFetchJson<{ items: ProductListItem[] }>(
          `/products?category=${encodeURIComponent(c.slug)}&limit=1`,
        );
        const image = res.items[0]?.primaryImageUrl;
        return image ? { id: c.id, name: c.name, slug: c.slug, image } : null;
      } catch {
        return null;
      }
    }),
  );
  return resolved.filter((c): c is HeroCategoryShowcaseItem => c !== null);
}

async function getNewestProducts(): Promise<ProductListItem[]> {
  try {
    const res = await apiFetchJson<{ items: ProductListItem[] }>("/products?sort=newest&limit=4");
    return res.items;
  } catch {
    return [];
  }
}

interface DiscoverFeed {
  items: ProductListItem[];
  strategy: "personalized" | "cold_start" | "unavailable";
}

async function getDiscoverFeed(): Promise<DiscoverFeed> {
  try {
    return await apiFetchJson<DiscoverFeed>("/discover");
  } catch {
    return { items: [], strategy: "unavailable" };
  }
}

async function getHomepageSections(): Promise<ResolvedHomepageSection[]> {
  try {
    return await apiFetchJson<ResolvedHomepageSection[]>("/homepage-sections");
  } catch {
    return [];
  }
}

async function getHomepageCollections(): Promise<ResolvedHomepageCollection[]> {
  try {
    return await apiFetchJson<ResolvedHomepageCollection[]>("/homepage-collections");
  } catch {
    return [];
  }
}

// Her bölüm türü, "Tümünü Gör" ile kendi temasına uygun filtrelenmiş ürün
// listesine gitsin diye - hepsi aynı genel /urunler'e gitmiyor.
function sectionHref(algoType: string): string {
  switch (algoType) {
    case "new_arrivals":
      return "/urunler?sort=newest";
    case "best_sellers":
    case "weekly_best":
    case "featured":
      return "/urunler?sort=popular";
    default:
      return "/urunler";
  }
}

const TITLE_FONT_CLASS: Record<string, string> = {
  sans: "sec-font-sans",
  italic: "sec-font-italic",
};

function ProductRow({
  title,
  subtitle,
  titleColor,
  titleFont,
  subtitleColor,
  bgStyle,
  bgColor,
  ctaHref,
  products,
  endsAt,
  shelf,
}: {
  title: string;
  subtitle?: string | null;
  titleColor?: string | null;
  titleFont?: string;
  subtitleColor?: string;
  bgStyle?: string;
  bgColor?: string;
  ctaHref?: string | null;
  products: ProductListItem[];
  endsAt?: string;
  shelf?: boolean;
}) {
  if (products.length === 0) return null;
  const shelfProducts = shelf ? [...new Map(products.map((p) => [p.id, p])).values()].slice(0, 20) : products;
  // bkz. kullanıcı isteği (2026-08-02): "sana özel, bu haftanın en iyileri,
  // en yeni ürünler, çok satanlar, son baktıklarınız bunlarda aynı olsun" -
  // kategori vitrini için kurulan .deal-shelf görsel dili (başlık dikdörtgenin
  // üstünde sol tarafta, altında ürün şeridi, sonunda "Tümünü Gör" kartı)
  // artık TÜM algoritmik anasayfa satırlarında ortak (bkz. category-deal-
  // shelf.tsx aynı deseni /kampanyalar sayfasında kullanır).
  return (
    <section className={`products-section${bgStyle === "alt" ? " section-bg-alt" : ""}`} style={{ background: bgColor ?? undefined }}>
      <div className="container-hero">
        <div className="deal-shelf">
          <div className="deal-shelf-header">
            <div>
              <span className={`deal-shelf-title ${TITLE_FONT_CLASS[titleFont ?? ""] ?? ""}`} style={{ color: titleColor ?? undefined }}>
                {title}
              </span>
              {subtitle && (
                <p className="section-subtitle" style={{ color: subtitleColor ?? undefined }}>
                  {subtitle}
                </p>
              )}
            </div>
            <div className="home-shelf-actions">
              {endsAt && <CountdownTimer endsAt={endsAt} />}
              {ctaHref && <Link href={ctaHref} className="new-arrivals-cta">Tümünü Gör <span aria-hidden="true">↗</span></Link>}
            </div>
          </div>
          {shelf && ctaHref ? (
            <HomeProductShelf title={title}>
              {shelfProducts.map((p) => <ProductCard key={p.id} product={p} home />)}
              <Link href={ctaHref} className="home-shelf-more" aria-label={`${title} · Tümünü Gör`}>
                <span aria-hidden="true">↗</span> Tümünü Gör
              </Link>
            </HomeProductShelf>
          ) : (
            <div className="product-grid home-product-grid">
              {products.map((p) => <ProductCard key={p.id} product={p} home />)}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function HomepageCampaigns({ sections }: { sections: ResolvedHomepageSection[] }) {
  const entries = sections.flatMap((section) => (section.banners ?? []).map((banner, index) => ({ section, banner, index })));
  if (!entries.length) return null;
  return (
    <section className="container-hero home-campaigns" aria-label="Kampanya seçkileri">
      <div className="home-campaign-grid" data-columns={Math.min(entries.length, 3)}>
        {entries.map(({ section, banner, index }) => {
          const card = (
            <PromoBannerImpression bannerId={banner.id}>
              <PromoBannerLink bannerId={banner.id} href={banner.resolvedLink ?? "/urunler"} className="home-campaign-card">
                <div className="home-campaign-media">
                  <PromoBannerImage images={[banner.image, ...(banner.extraImages ?? [])]} rotateSeconds={banner.rotateSeconds} alt="" />
                </div>
                <div className="home-campaign-copy">
                  <h2>{banner.title}</h2>
                  {banner.subtitle && <p>{banner.subtitle}</p>}
                  {banner.buttonText && <span className="btn btn-sm btn-primary">{banner.buttonText}</span>}
                </div>
              </PromoBannerLink>
            </PromoBannerImpression>
          );
          return (
            <ScrollReveal key={`${section.id}-${banner.id}`} anim={banner.animStyle ?? section.animStyle}>
              {index === 0 ? <SectionAnalyticsTracker sectionId={section.id}>{card}</SectionAnalyticsTracker> : card}
            </ScrollReveal>
          );
        })}
      </div>
    </section>
  );
}

async function getVendors(): Promise<PublicVendorListItem[]> {
  try {
    return await apiFetchJson<PublicVendorListItem[]>("/vendors");
  } catch {
    return [];
  }
}

async function getCampaignVendors(): Promise<CampaignVendor[]> {
  try {
    return await apiFetchJson<CampaignVendor[]>("/campaigns/vendors");
  } catch {
    return [];
  }
}

export default async function Home() {
  const [
    discover,
    sections,
    saleProducts,
    seasonTrendCandidates,
    homepageCollections,
    customer,
    vendors,
    campaignVendors,
    categoryShowcase,
    newestProducts,
  ] = await Promise.all([
    getDiscoverFeed(),
    getHomepageSections(),
    getSaleProducts(),
    getSeasonTrendProducts(),
    getHomepageCollections(),
    getCurrentCustomer(),
    getVendors(),
    getCampaignVendors(),
    getCategoryShowcase(),
    getNewestProducts(),
  ]);
  const saleProductIds = new Set(saleProducts.map((product) => product.id));
  const nonSaleTrendProducts = seasonTrendCandidates.filter((product) => !saleProductIds.has(product.id));
  const seasonTrendProducts = (nonSaleTrendProducts.length >= 4 ? nonSaleTrendProducts : seasonTrendCandidates).slice(0, 8);
  const campaignSections = sections.filter((section) => section.algoType === "promo_banners")
    .sort((a, b) => a.sortOrder - b.sortOrder);

  type LayoutItem =
    | { kind: "section"; sortOrder: number; section: ResolvedHomepageSection }
    | { kind: "collection"; sortOrder: number; collection: ResolvedHomepageCollection };

  const layoutItems: LayoutItem[] = [
    ...sections.filter((section) => section.algoType !== "promo_banners").map((s): LayoutItem => ({ kind: "section", sortOrder: s.sortOrder, section: s })),
    ...homepageCollections.map((c): LayoutItem => ({ kind: "collection", sortOrder: c.sortOrder, collection: c })),
  ].sort((a, b) => a.sortOrder - b.sortOrder);

  return (
    <main className="main-content premium-home">
      <h1 className="home-page-name">Gülüm Şalım</h1>
      <HomepageCampaigns sections={campaignSections} />
      {categoryShowcase.length > 0 && (
        <section className="home-category-edit" aria-labelledby="home-category-edit-title">
          <div className="container-hero home-category-edit-heading">
            <h2 id="home-category-edit-title">Kategoriler</h2>
          </div>
          <CategoryShowcaseStrip categories={categoryShowcase} />
        </section>
      )}

      <NewArrivalsRow products={newestProducts} />

      {homepageCollections.length > 0 && (
        <section className="container-hero home-collections" aria-labelledby="home-collection-title">
          <div className="new-arrivals-header">
            <h2 id="home-collection-title" className="section-title">Koleksiyonlar</h2>
            <Link href="/koleksiyonlar" className="new-arrivals-cta">Tüm Koleksiyonları Gör</Link>
          </div>
          <ul className="collection-directory">
            {homepageCollections.map((collection) => (
              <li key={collection.id}>
                <Link href={collection.href} className="collection-card">
                  <div className="collection-card-media">
                    <StorefrontProductImage src={collection.coverImage ?? "/category-images/category-elbiseler.jpg"} alt="" loading="lazy" />
                  </div>
                  <div className="collection-card-copy"><h3>{collection.title}</h3></div>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="container-hero home-discovery-strip" aria-labelledby="home-discovery-title">
        <h2 id="home-discovery-title">Hızlı Keşif</h2>
        <QuickLinksRow />
      </section>

      {!sections.some((section) => section.algoType === "new_arrivals" && section.saleOnly) && <ScrollReveal anim="fade-up">
        <ProductRow title="İndirimli Ürünler" subtitle="Fiyatı düşen ürünlerden güncel seçkiler" ctaHref="/urunler?saleOnly=true" products={saleProducts} />
      </ScrollReveal>}

      {saleProducts.length > 0 && (
        <ScrollReveal anim="fade-up">
          <DiscountTiers />
        </ScrollReveal>
      )}

      <ScrollReveal anim="fade-up">
        <ProductRow title="Sezon Trendleri" subtitle="Bu sezon en çok ilgi gören parçalar" ctaHref="/urunler?sort=popular" products={seasonTrendProducts} />
      </ScrollReveal>

      <ScrollReveal anim="fade-up">
        <ProductRow
          title={
            customer && discover.strategy === "personalized"
              ? `${customer.fullName.split(" ")[0]}, Sana Özel`
              : discover.strategy === "personalized"
                ? "Senin İçin"
                : "Beğenebileceğin Ürünler"
          }
          subtitle={discover.strategy === "personalized" ? "Gezinme ve beğenilerine göre senin için seçildi" : undefined}
          bgStyle="alt"
          ctaHref="/sana-ozel"
          products={discover.items}
        />
      </ScrollReveal>

      {layoutItems.map((item) =>
        item.kind === "section" ? (
          <ScrollReveal key={`s-${item.section.id}`} anim={item.section.animStyle}>
            <SectionAnalyticsTracker sectionId={item.section.id}>
              <ProductRow
                title={item.section.title}
                subtitle={item.section.subtitle}
                titleColor={item.section.titleColor}
                titleFont={item.section.titleFont}
                subtitleColor={item.section.subtitleColor}
                bgStyle={item.section.bgStyle}
                bgColor={item.section.bgColor}
                ctaHref={
                  item.section.listHref ?? (item.section.seoSlug
                    ? `/${item.section.seoSlug}`
                    : item.section.algoType === "category" && item.section.categorySlug
                      ? `/${item.section.categorySlug}${item.section.saleOnly ? "?saleOnly=true" : ""}`
                      : sectionHref(item.section.algoType))
                }
                shelf
                products={item.section.products}
                endsAt={item.section.algoType === "flash_sale" ? item.section.endsAt : undefined}
              />
            </SectionAnalyticsTracker>
          </ScrollReveal>
        ) : (
          <ProductRow
            key={`c-${item.collection.id}`}
            title={item.collection.title}
            subtitle={item.collection.subtitle}
            titleColor={item.collection.textColor}
            shelf
            ctaHref={item.collection.href}
            products={item.collection.products}
          />
        ),
      )}

      {(campaignVendors.length > 0 || vendors.length > 0) && (
        <section className="home-store-discovery" aria-label="Mağaza keşfi">
          {campaignVendors.length > 0 && <ScrollReveal anim="fade-up"><CampaignVendorsSection vendors={campaignVendors} /></ScrollReveal>}
          {vendors.length > 0 && <ScrollReveal anim="fade-up"><PopularVendorsSection vendors={vendors} /></ScrollReveal>}
        </section>
      )}
    </main>
  );
}

