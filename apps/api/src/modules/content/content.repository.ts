import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../../db/client";
import {
  categories,
  collections,
  homepageCollectionProducts,
  homepageCollections,
  pages,
  promoBannerClicks,
  promoBannerImages,
  promoBanners,
  settings,
  sliders,
  vendors,
} from "../../db/schema/index";
import { findProductsByIds } from "../catalog/catalog.repository";
import { normalizePublicLink } from "../../lib/public-url";

// Footer/site iletişim bilgisi gibi herkese açık ayarlar için: settings
// tablosundaki her şeyi değil, sadece istenen (izin verilen) anahtarları
// döner - ileride gizli/hassas bir ayar eklenirse yanlışlıkla dışarı sızmaz.
//
// bkz. olay (2026-09-11): settings.value jsonb sütunu, ama upsertSettings
// (admin-settings.repository.ts) HER ZAMAN düz string yazıyor. drizzle-orm'un
// PgJsonb.mapFromDriverValue'su, pg driver'ın ZATEN parse ettiği bir string
// değeri ("59.90" gibi) tekrar JSON.parse'a sokuyor - rakam GÖRÜNÜMLÜ
// string'ler ("59.90", "999999", "0" vb.) bu ikinci parse'ta sessizce
// number'a dönüşüyor (JSON.parse("59.90") === 59.9). Bu da aşağıdaki
// filterUnsafePublicSettings'in "yalnız string" kuralına takılıp o ayarın
// public API'den TAMAMEN kaybolmasına yol açıyordu (bkz. shipping_cost/
// free_shipping_limit - haftalarca hiç dönmemiş). Kayıt HER ZAMAN string
// olarak yazıldığı için (upsertSettings imzası) burada String() ile geri
// normalize etmek veri kaybı yaratmaz, sadece bu round-trip hatasını düzeltir.
export async function getPublicSettings(keys: string[]) {
  if (keys.length === 0) return {};
  const rows = await db.select().from(settings).where(inArray(settings.key, keys));
  return Object.fromEntries(rows.map((r) => [r.key, String(r.value)]));
}

export async function findPublicPageBySlug(slug: string) {
  const [row] = await db.select().from(pages).where(eq(pages.slug, slug)).limit(1);
  return row ?? null;
}

export async function listFooterPages() {
  return db
    .select({ slug: pages.slug, title: pages.title })
    .from(pages)
    .where(eq(pages.showInFooter, true))
    .orderBy(pages.sortOrder);
}

export async function listActiveSliders() {
  const rows = await db.select().from(sliders).where(eq(sliders.isActive, true)).orderBy(sliders.sortOrder);
  return rows.map((row) => ({ ...row, linkUrl: row.linkUrl ? normalizePublicLink(row.linkUrl) : null }));
}

// admin/promo-banners.php'deki "Ek Görseller (döngü için)" özelliğinin
// karşılığı - ana görsele ek olarak, varsa döngü görselleri de eklenir
// (bkz. components/promo-banner-image.tsx, rotateSeconds ile döner).
//
// bkz. mağaza denetimi VB-3: askıya alınan/yasaklanan/kapanan bir satıcının
// onaylı bannerları anasayfada 404 veren mağazaya bağlanmaya devam ediyordu -
// satıcı bannerları yalnız satıcı "active" iken listelenir.
export async function listActivePromoBanners() {
  const banners = await db
    .select()
    .from(promoBanners)
    .where(
      and(
        eq(promoBanners.isActive, true),
        eq(promoBanners.status, "approved"),
        or(
          isNull(promoBanners.vendorId),
          inArray(promoBanners.vendorId, db.select({ id: vendors.id }).from(vendors).where(eq(vendors.status, "active"))),
        ),
      ),
    )
    .orderBy(promoBanners.sortOrder);
  if (banners.length === 0) return [];

  const ids = banners.map((b) => b.id);
  const images = await db
    .select({ bannerId: promoBannerImages.bannerId, image: promoBannerImages.image })
    .from(promoBannerImages)
    .where(inArray(promoBannerImages.bannerId, ids))
    .orderBy(asc(promoBannerImages.sortOrder));
  const byBanner = new Map<number, string[]>();
  for (const img of images) {
    const list = byBanner.get(img.bannerId) ?? [];
    list.push(img.image);
    byBanner.set(img.bannerId, list);
  }
  const withExtras = banners.map((b) => ({ ...b, extraImages: byBanner.get(b.id) ?? [] }));
  return Promise.all(
    withExtras.map(async (b) => ({ ...b, resolvedLink: await resolveCollectionLink(b.linkType, b.linkUrl) })),
  );
}

// gulumsalim.com'daki tıklama takibinin karşılığı - bannera tıklanan/
// gösterilen her seferde (giriş yapmış/misafir ayrımı yapılmadan) tek satır
// eklenir, kimlik bilgisi tutulmaz (bkz. admin-content.repository.ts
// getPromoBannerStats, vendor-promo-banners.repository.ts getVendorBannerStats).
export async function recordPromoBannerEvent(bannerId: number, eventType: "view" | "click") {
  await db.insert(promoBannerClicks).values({ bannerId, eventType });
}

export async function resolveCollectionLink(linkType: string | null, linkValue: string | null): Promise<string | null> {
  if (!linkType) return null;
  // "Tüm Mağazalar" tek bir varlığa bağlı değil, linkValue gerektirmez -
  // bkz. kullanıcı isteği: banner/koleksiyon hedefi olarak mağaza listesinin
  // tamamı seçilebilsin.
  if (linkType === "all_vendors") return "/magazalar";
  if (!linkValue) return null;
  if (linkType === "url") return normalizePublicLink(linkValue);
  if (linkType === "category") {
    const [row] = await db.select({ slug: categories.slug }).from(categories).where(eq(categories.slug, linkValue)).limit(1);
    return row ? `/kategori/${row.slug}` : null;
  }
  if (linkType === "vendor") {
    const [row] = await db.select({ slug: vendors.storeSlug }).from(vendors).where(eq(vendors.storeSlug, linkValue)).limit(1);
    return row ? `/${row.slug}` : null;
  }
  // Satıcı koleksiyonları mağazaya özel oldugundan (bkz. catalog.ts
  // collections tablosu, uniq_collections_vendor_slug) tek bir slug yeterli
  // değil - linkValue "magazaSlug/koleksiyonSlug" biçiminde saklanır.
  if (linkType === "collection") {
    const [vendorSlug, collectionSlug] = linkValue.split("/");
    if (!vendorSlug || !collectionSlug) return null;
    const [row] = await db
      .select({ vendorSlug: vendors.storeSlug, collectionSlug: collections.slug })
      .from(collections)
      .innerJoin(vendors, eq(collections.vendorId, vendors.id))
      .where(and(eq(vendors.storeSlug, vendorSlug), eq(collections.slug, collectionSlug), eq(collections.isActive, true)))
      .limit(1);
    return row ? `/${row.vendorSlug}/koleksiyon/${row.collectionSlug}` : null;
  }
  return null;
}

type HomepageCollection = typeof homepageCollections.$inferSelect;

async function loadPublicHomepageCollections(rows: HomepageCollection[]) {
  if (rows.length === 0) return [];
  const memberships = await db
    .select({ collectionId: homepageCollectionProducts.homepageCollectionId, productId: homepageCollectionProducts.productId })
    .from(homepageCollectionProducts)
    .where(inArray(homepageCollectionProducts.homepageCollectionId, rows.map((row) => row.id)))
    .orderBy(asc(homepageCollectionProducts.sortOrder), asc(homepageCollectionProducts.id));
  const publicProducts = await findProductsByIds([...new Set(memberships.map((membership) => membership.productId))]);
  const productsById = new Map(publicProducts.map((product) => [product.id, product]));
  const productsByCollection = new Map<number, typeof publicProducts>();
  for (const membership of memberships) {
    const product = productsById.get(membership.productId);
    if (!product) continue;
    const items = productsByCollection.get(membership.collectionId) ?? [];
    items.push(product);
    productsByCollection.set(membership.collectionId, items);
  }

  return rows.map((row) => {
    const products = productsByCollection.get(row.id) ?? [];
    const slug = `secki-${row.id}`;
    return {
      id: row.id,
      slug,
      href: `/koleksiyonlar/${slug}`,
      title: row.title,
      subtitle: row.subtitle,
      textColor: row.textColor,
      coverImage: products.find((product) => product.primaryImageUrl)?.primaryImageUrl ?? null,
      products,
      sortOrder: row.sortOrder,
    };
  });
}

function activeHomepageCollectionRows() {
  return db.select().from(homepageCollections).where(eq(homepageCollections.isActive, true))
    .orderBy(asc(homepageCollections.sortOrder), asc(homepageCollections.id));
}

// The homepage shelf retains its configured CTA and suppresses empty shelves.
export async function listActiveHomepageCollections() {
  const rows = await activeHomepageCollectionRows();
  const visible = (await loadPublicHomepageCollections(rows)).filter((collection) => collection.products.length > 0);
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  return Promise.all(visible.map(async (collection) => {
    const row = rowsById.get(collection.id)!;
    return { ...collection, linkUrl: await resolveCollectionLink(row.linkType, row.linkValue) };
  }));
}

export async function findPublicHomepageCollection(id: number) {
  const rows = await db.select().from(homepageCollections)
    .where(and(eq(homepageCollections.id, id), eq(homepageCollections.isActive, true))).limit(1);
  return (await loadPublicHomepageCollections(rows))[0] ?? null;
}

export async function listPublicCollections() {
  const [homepage, store] = await Promise.all([
    activeHomepageCollectionRows().then(loadPublicHomepageCollections),
    db.select({
      id: collections.id,
      slug: collections.slug,
      title: collections.name,
      subtitle: collections.description,
      coverImage: collections.coverImage,
      vendorSlug: vendors.storeSlug,
      vendorName: vendors.storeName,
    }).from(collections)
      .innerJoin(vendors, eq(collections.vendorId, vendors.id))
      .where(and(eq(collections.isActive, true), eq(vendors.status, "active")))
      .orderBy(asc(collections.sortOrder), asc(collections.id)),
  ]);
  return [
    ...homepage.map(({ id, slug, href, title, subtitle, coverImage }) => ({ id, slug, href, title, subtitle, coverImage })),
    ...store.map(({ vendorSlug, ...collection }) => ({
      ...collection,
      href: `/${vendorSlug}/koleksiyon/${collection.slug}`,
    })),
  ];
}
