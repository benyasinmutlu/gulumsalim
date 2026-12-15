import type { Redis } from "ioredis";
import { findCategoryById, findProductsByIds, getCategoryIdWithDescendants, listActiveProducts } from "../catalog/catalog.repository";
import { findProductCategoryVendor } from "../analytics/events.repository";
import { getDiscoverFeed } from "../discovery/discovery.service";
import { getRecentlyViewedProductIds } from "../../lib/view-history";
import { getProducts } from "../catalog/catalog.service";
import { findPublicHomepageCollection, listActivePromoBanners } from "../content/content.repository";
import {
  computeBestSellingProductIds,
  findActiveSectionBySlug,
  findActiveSectionById,
  listActiveSections,
  listSectionBanners,
} from "./homepage-sections.repository";

interface SectionConfig {
  productIds?: number[];
  collectionId?: number;
  productSort?: "newest" | "price-asc" | "price-desc";
  limit?: number;
  vendorId?: number;
  // admin/homepage-sections.php'deki ürün "sabitleme"/"hariç tutma" ve
  // görsel özelleştirme alanlarının karşılığı - önceki denetimde bunların
  // hiç taşınmadığı, bölüm ayarlarının serbest metin JSON'a indirgendiği
  // tespit edildi.
  pinnedProductIds?: number[];
  excludedProductIds?: number[];
  subtitle?: string;
  titleColor?: string;
  // İkinci re-audit turunda eklenen görsel özelleştirme alanları (bkz.
  // admin/homepage-sections.php: title_font/anim_style/bg_style/
  // subtitle_color/bg_color/banner_layout/show_title) - hepsi mevcut
  // `config` JSONB'sinde tutulur, ayrı kolon gerekmez.
  titleFont?: "display" | "sans" | "italic";
  animStyle?: "fade-up" | "zoom-in" | "slide-left" | "fade";
  bgStyle?: "plain" | "alt";
  subtitleColor?: string;
  bgColor?: string;
  bannerLayout?: "grid" | "stack";
  showTitle?: boolean;
  // bkz. kullanıcı isteği: gerçek bitiş zamanına sayan geri sayımlı "Flaş
  // İndirimler" bölümü - algoType='flash_sale' olduğunda kullanılır (ISO
  // timestamp). Süresi geçmişse bölüm otomatik gizlenir (bkz.
  // resolveOneSection) - admin'in ayrıca deaktive etmesi gerekmez.
  endsAt?: string;
  // bkz. kullanıcı isteği (2026-08-02): "kategorileri admin panelinde
  // oluşturabilelim, gerektiğinde indirimli ürünleri de gösterebilsin" -
  // algoType='category' olduğunda kullanılır.
  categoryId?: number;
  saleOnly?: boolean;
}

type ResolvedBanners = Awaited<ReturnType<typeof listSectionBanners>>;
type ResolvedProducts = (Awaited<ReturnType<typeof findProductsByIds>>[number] | Awaited<ReturnType<typeof getProducts>>["items"][number])[];
type SectionRow = Awaited<ReturnType<typeof listActiveSections>>[number];

interface ResolvedSection {
  id: number;
  title: string;
  algoType: string;
  sortOrder: number;
  subtitle?: string;
  titleColor?: string;
  titleFont?: string;
  animStyle?: string;
  bgStyle?: string;
  subtitleColor?: string;
  bgColor?: string;
  bannerLayout?: string;
  showTitle?: boolean;
  seoSlug?: string | null;
  endsAt?: string;
  categorySlug?: string;
  saleOnly?: boolean;
  listHref?: string;
  products: ResolvedProducts;
  banners?: ResolvedBanners;
}

// Algoritmik bir sonuç listesine sabitlenen ürünleri başa ekler (mevcut
// listede varsa oradan çıkarıp başa taşır), hariç tutulanları filtreler.
// Manuel/öne çıkan bölümler zaten tamamen elle kürasyon olduğu için bu
// mantığın dışında tutulur.
async function applyPinningAndExclusion(products: ResolvedProducts, config: SectionConfig): Promise<ResolvedProducts> {
  let result = products;
  if (config.excludedProductIds?.length) {
    const excluded = new Set(config.excludedProductIds);
    result = result.filter((p) => !excluded.has(p.id));
  }
  if (config.pinnedProductIds?.length) {
    const pinnedRows = await findProductsByIds(config.pinnedProductIds);
    const pinnedIds = new Set(config.pinnedProductIds);
    result = [...pinnedRows, ...result.filter((p) => !pinnedIds.has(p.id))];
  }
  return result;
}

// Her algo_type için ürün/banner hesabı burada toplanır - yeni bir bölüm
// türü eklemek yeni bir route değil, yeni bir case gerektirir. `limitOverride`
// dedicated SEO sayfasının (resolveSectionBySlug) homepage satırındaki küçük
// limit yerine çok daha geniş bir liste istemesi için kullanılır.
async function resolveOneSection(
  section: SectionRow,
  redis: Redis,
  customerId: number | undefined,
  limitOverride?: number,
  offset = 0,
): Promise<ResolvedSection | null> {
  const config = (section.config ?? {}) as SectionConfig;
  const limit = limitOverride ?? Math.max(1, Math.min(20, Math.trunc(Number(config.limit) || 20)));
  const sort = config.productSort === "price-asc" || config.productSort === "price-desc" ? config.productSort : "newest";
  const adjusted = Boolean(config.pinnedProductIds?.length || config.excludedProductIds?.length);
  let listHref: string | undefined;
  let categorySlug: string | undefined;
  let products: ResolvedProducts = [];

  if (section.algoType === "promo_banners") {
    const curated = await listSectionBanners(section.id);
    const banners: ResolvedBanners =
      curated.length > 0
        ? curated
        : (await listActivePromoBanners()).map((b) => ({
            id: b.id,
            title: b.title,
            image: b.image,
            linkUrl: b.linkUrl,
            linkType: b.linkType,
            animStyle: b.animStyle,
            subtitle: b.subtitle,
            buttonText: b.buttonText,
            textColor: b.textColor,
            rotateSeconds: b.rotateSeconds,
            extraImages: b.extraImages,
            resolvedLink: b.resolvedLink,
          }));
    if (banners.length === 0) return null;
    return {
      id: section.id,
      title: section.title,
      algoType: section.algoType,
      sortOrder: section.sortOrder,
      subtitle: config.subtitle,
      titleColor: config.titleColor,
      titleFont: config.titleFont,
      animStyle: config.animStyle,
      bgStyle: config.bgStyle,
      subtitleColor: config.subtitleColor,
      bgColor: config.bgColor,
      bannerLayout: config.bannerLayout,
      showTitle: config.showTitle,
      seoSlug: section.seoSlug,
      products: [],
      banners,
    };
  }

  // bkz. kullanıcı isteği: "Flaş İndirimler" geri sayımı süresi dolunca
  // bölüm asılı/sahte bir geri sayım göstermesin - admin ayrıca deaktive
  // etmeyi unutsa bile süresi geçmiş bir flash_sale hiç render edilmez.
  if (section.algoType === "flash_sale" && config.endsAt && new Date(config.endsAt) <= new Date()) {
    return null;
  }

  switch (section.algoType) {
    case "manual":
    case "featured":
    case "flash_sale": {
      listHref = `/seckiler/${section.id}`;
      if (section.algoType === "manual" && Number.isSafeInteger(config.collectionId)) {
        const collection = await findPublicHomepageCollection(config.collectionId!);
        products = collection?.products ?? [];
      } else if (config.productIds?.length) {
        const rows = await findProductsByIds(config.productIds);
        const byId = new Map(rows.map((p) => [p.id, p]));
        products = config.productIds.map((id) => byId.get(id)).filter((p) => p !== undefined);
      }
      break;
    }
    case "new_arrivals": {
      const query = new URLSearchParams({ sort });
      if (config.saleOnly) query.set("saleOnly", "true");
      listHref = adjusted ? `/seckiler/${section.id}` : `/urunler?${query}`;
      products = (await getProducts({ sort, saleOnly: config.saleOnly, limit })).items;
      break;
    }
    case "best_sellers": {
      listHref = `/seckiler/${section.id}`;
      const ids = await computeBestSellingProductIds(limit, undefined, offset);
      products = await findProductsByIds(ids);
      break;
    }
    case "weekly_best": {
      listHref = `/seckiler/${section.id}`;
      const ids = await computeBestSellingProductIds(limit, 7, offset);
      products = await findProductsByIds(ids);
      break;
    }
    case "vendor_carousel": {
      if (config.vendorId) {
        products = await listActiveProducts({ vendorId: config.vendorId, limit });
      }
      break;
    }
    // bkz. kullanıcı isteği (2026-08-02): "kategorileri admin panelinde
    // oluşturabilelim, gerektiğinde kategorilerdeki indirimli ürünleri de
    // gösterebilsin" - saleOnly verilmezse kategorinin GENEL ürünleri
    // (indirimli olan varsa rozeti kendiliğinden çıkar, bkz. ProductCard).
    case "category": {
      if (config.categoryId) {
        categorySlug = (await findCategoryById(config.categoryId))?.slug;
        if (categorySlug) {
          const query = new URLSearchParams({ sort });
          if (config.saleOnly) query.set("saleOnly", "true");
          listHref = `/${categorySlug}?${query}`;
        }
        if (sort === "newest") {
          const categoryIds = await getCategoryIdWithDescendants(config.categoryId);
          products = await listActiveProducts({ categoryIds, saleOnly: config.saleOnly, limit });
        } else if (categorySlug) {
          products = (await getProducts({ category: categorySlug, sort, saleOnly: config.saleOnly, limit })).items;
        }
      }
      break;
    }
    // "Seçili Mağazanın Ürünleri" - vendor_carousel'den farkı, sabit bir
    // kaydırma şeridi değil o mağazanın tüm kataloğunun (limit'e kadar)
    // vitrin olarak gösterilmesi; genelde vendor_carousel'e göre çok daha
    // yüksek bir limit ile kurulur.
    case "vendor_products": {
      if (config.vendorId) {
        products = await listActiveProducts({ vendorId: config.vendorId, limit });
      }
      break;
    }
    case "recently_viewed": {
      if (customerId) {
        const ids = await getRecentlyViewedProductIds(redis, customerId, limit);
        const rows = await findProductsByIds(ids);
        const byId = new Map(rows.map((p) => [p.id, p]));
        products = ids.map((id) => byId.get(id)).filter((p) => p !== undefined);
      }
      break;
    }
    case "related_viewed": {
      if (customerId) {
        const viewedIds = await getRecentlyViewedProductIds(redis, customerId, 10);
        const lastViewed = viewedIds[0];
        if (lastViewed) {
          const info = await findProductCategoryVendor(lastViewed);
          if (info) {
            const rows = await listActiveProducts({ categoryIds: [info.categoryId], limit: limit + viewedIds.length });
            products = rows.filter((r) => !viewedIds.includes(r.id)).slice(0, limit);
          }
        }
      }
      break;
    }
    case "discover_personalized": {
      const feed = await getDiscoverFeed(customerId, limit);
      products = feed.items;
      break;
    }
    default:
      // trending (kullanılmayan eski değer) burada kasıtlı olarak
      // atlanır - hiçbir ürün grid'i üretmez.
      break;
  }

  // Sabitleme/hariç tutma yalnızca algoritmik bölümlere uygulanır - manuel/
  // öne çıkan bölümlerde zaten tüm liste elle kürasyon. Sabitlenen ürünler
  // algoritmik sonuçların üstüne eklendiği için toplam limit'i aşabilir -
  // sonuç tekrar limit'e kırpılır (sabitlenenler her zaman başta kaldığı
  // için asla düşürülmezler, limit'i aşmadıkları sürece).
  if (section.algoType !== "manual" && section.algoType !== "featured" && section.algoType !== "flash_sale") {
    products = await applyPinningAndExclusion(products, config);
    if (config.saleOnly) products = products.filter((product) => Number(product.compareAtPrice) > Number(product.basePrice));
  }
  if (section.algoType === "manual" && config.productSort) {
    products = [...products].sort((a, b) => sort === "newest"
      ? new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() || b.id - a.id
      : (Number(a.basePrice) - Number(b.basePrice)) * (sort === "price-asc" ? 1 : -1) || a.id - b.id);
  }
  products = [...new Map(products.map((product) => [product.id, product])).values()].slice(0, limit);
  if (products.length === 0) return null;

  return {
    id: section.id,
    title: section.title,
    algoType: section.algoType,
    sortOrder: section.sortOrder,
    subtitle: config.subtitle,
    titleColor: config.titleColor,
    titleFont: config.titleFont,
    animStyle: config.animStyle,
    bgStyle: config.bgStyle,
    subtitleColor: config.subtitleColor,
    bgColor: config.bgColor,
    bannerLayout: config.bannerLayout,
    showTitle: config.showTitle,
    seoSlug: section.seoSlug,
    endsAt: config.endsAt,
    categorySlug,
    listHref,
    saleOnly: config.saleOnly,
    products,
  };
}

export async function resolveHomepageSections(redis: Redis, customerId: number | undefined): Promise<ResolvedSection[]> {
  const sections = await listActiveSections();
  const resolved: ResolvedSection[] = [];
  for (const section of sections) {
    const one = await resolveOneSection(section, redis, customerId);
    if (one) resolved.push(one);
  }
  return resolved;
}

// [slug]/page.tsx zincirinin 3. adımı: bir bölümün kendi kök-seviye SEO
// sayfası - homepage satırındaki küçük limit yerine geniş bir liste
// (60'a kadar) döner.
export async function resolveSectionBySlug(
  redis: Redis,
  customerId: number | undefined,
  slug: string,
): Promise<ResolvedSection | null> {
  const section = await findActiveSectionBySlug(slug);
  if (!section) return null;
  return resolveOneSection(section, redis, customerId, 60);
}

// Herkese açık /seckiler/:id listesi anonim çağrılabildiği için derin bir
// sayfa (eskiden page <= 10.000) kürasyonlu/sıralı bölümlerde offset +
// sayfa + hariç tutulan kadar satırı tek istekte okutup tüm kataloğu
// taratabiliyordu. Sayfa sayısı ve tek istekte okunabilecek satır sayısı
// burada sabit bir tavanla sınırlanır (1. sayfanın davranışı değişmez).
export const SECTION_LISTING_MAX_PAGE = 50;
const SECTION_LISTING_PAGE_SIZE = 24;
const SECTION_LISTING_MAX_ROWS = SECTION_LISTING_MAX_PAGE * SECTION_LISTING_PAGE_SIZE + 1;

export async function resolveSectionListing(redis: Redis, id: number, page: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > SECTION_LISTING_MAX_PAGE) return null;
  const section = await findActiveSectionById(id);
  if (!section) return null;
  const ranked = section.algoType === "best_sellers" || section.algoType === "weekly_best";
  const curated = ["manual", "featured", "flash_sale"].includes(section.algoType);
  const pageSize = SECTION_LISTING_PAGE_SIZE;
  const config = (section.config ?? {}) as SectionConfig;
  const hasCuration = !!(config.pinnedProductIds?.length || config.excludedProductIds?.length);
  if (!ranked && !curated && !(section.algoType === "new_arrivals" && hasCuration)) return null;
  const offset = (page - 1) * pageSize;
  const requested = curated ? SECTION_LISTING_MAX_ROWS : hasCuration ? offset + pageSize + 1 + (config.excludedProductIds?.length ?? 0) : pageSize + 1;
  const resolved = await resolveOneSection(
    section, redis, undefined,
    Math.min(requested, SECTION_LISTING_MAX_ROWS),
    ranked && !hasCuration ? offset : 0,
  );
  if (!resolved) return null;
  const start = ranked && !hasCuration ? 0 : offset;
  const products = resolved.products.slice(start, start + pageSize);
  const hasNext = page < SECTION_LISTING_MAX_PAGE && resolved.products.length > start + pageSize;
  return { ...resolved, products, hasNext };
}

const PREVIEW_LIMIT = 4;

// homepage-preview-render.php'nin karşılığı - admin panelde henüz
// kaydedilmemiş form değerleriyle (algoType/config) canlı önizleme.
// sectionId verilirse (düzenleme modu) promo_banners'ın bölüme özel
// kürasyonu da yansıtılır; yeni/kaydedilmemiş bir bölüm için (sectionId
// yok) her zaman tüm onaylı bannerlara düşer.
export async function previewSectionConfig(
  redis: Redis,
  customerId: number | undefined,
  algoType: string,
  config: Record<string, unknown>,
  sectionId?: number,
): Promise<{ products: ResolvedProducts; banners?: ResolvedBanners }> {
  const fakeSection = {
    id: sectionId ?? 0,
    title: "",
    algoType,
    config,
    sortOrder: 0,
    isActive: true,
    seoSlug: null,
  } as SectionRow;
  const resolved = await resolveOneSection(fakeSection, redis, customerId, PREVIEW_LIMIT);
  return { products: resolved?.products ?? [], banners: resolved?.banners };
}
