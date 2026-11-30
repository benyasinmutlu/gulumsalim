import { and, asc, count, desc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import {
  categories,
  customers,
  homepageSectionBanners,
  homepageSections,
  orderItems,
  orders,
  pages,
  products,
  promoBannerImages,
  promoBanners,
  vendors,
} from "../../db/schema/index";
import { resolveCollectionLink } from "../content/content.repository";
import { commissionTable, DEFAULT_COMMISSION_RATE } from "../vendors/commission";

// bkz. denetim raporu madde 4: "Yüzlerce satıcı/binlerce ürün/milyonlarca
// müşteri" gibi anasayfa/satıcı-kayıt metinleri sabit kodluydu, gerçek
// platform büyüklüğüyle uyuşmuyordu. Herkese açık, önbelleksiz gerçek
// sayaçlar - admin-dashboard.repository.ts'teki getDashboardStats ile aynı
// COUNT deseni, sadece public'e (kimlik doğrulama olmadan) açık alt küme.
export async function getPublicSiteStats() {
  const [[vendorRow], [productRow], [customerRow]] = await Promise.all([
    db.select({ count: count() }).from(vendors).where(eq(vendors.status, "active")),
    db.select({ count: count() }).from(products).where(eq(products.status, "active")),
    db.select({ count: count() }).from(customers),
  ]);
  return {
    activeVendors: vendorRow?.count ?? 0,
    activeProducts: productRow?.count ?? 0,
    customers: customerRow?.count ?? 0,
    // bkz. denetim raporu madde 15: "Komisyon oranı" satıcı kayıt sayfasında
    // hiç gösterilmiyordu - platform varsayılan oranı (satıcıya özel bir
    // oran atanmışsa o, kayıt öncesi bilinemeyeceği için varsayılan gösterilir).
    defaultCommissionRate: DEFAULT_COMMISSION_RATE,
    // Kategoriye göre komisyon tablosu (bkz. vendors/commission.ts).
    commissionTable: commissionTable(),
  };
}

export async function listActiveSections() {
  return db
    .select()
    .from(homepageSections)
    .where(eq(homepageSections.isActive, true))
    .orderBy(homepageSections.sortOrder);
}

export async function listAllSections() {
  return db.select().from(homepageSections).orderBy(homepageSections.sortOrder);
}

export async function findSectionById(id: number) {
  const [row] = await db.select().from(homepageSections).where(eq(homepageSections.id, id)).limit(1);
  return row ?? null;
}

// homepage-sections.php'deki seo_slug tekillik kontrolünün karşılığı - kök
// seviyedeki tüm slug kaynakları (sayfalar/mağazalar/kategoriler/diğer
// bölümler) AYNI ad alanını paylaşır, çakışma olursa admin'e net bir hata
// döner (rastgele bir sonek eklemek yerine - admin URL'i bilerek seçiyor).
//
// bkz. mağaza denetimi VB-2: artık satıcı kaydı, kategori ve CMS sayfası
// oluşturma/güncelleme de bu kontrolü kullanıyor - kaydın KENDİSİ (aynı
// bölüm/kategori/sayfa/mağaza) çakışma sayılmasın diye `exclude` ile hariç
// tutulabilir. Eski çağrılar için ikinci parametre hâlâ düz bir bölüm id'si
// olabilir.
export interface SeoSlugExclusion {
  sectionId?: number;
  categoryId?: number;
  pageId?: number;
  vendorId?: number;
}

export async function isSeoSlugTaken(slug: string, exclude?: number | SeoSlugExclusion): Promise<boolean> {
  const exclusion: SeoSlugExclusion = typeof exclude === "number" ? { sectionId: exclude } : (exclude ?? {});
  const [[pageRow], [vendorRow], [catRow], [sectionRow]] = await Promise.all([
    db
      .select({ id: pages.id })
      .from(pages)
      .where(exclusion.pageId ? and(eq(pages.slug, slug), ne(pages.id, exclusion.pageId)) : eq(pages.slug, slug))
      .limit(1),
    db
      .select({ id: vendors.id })
      .from(vendors)
      .where(
        exclusion.vendorId
          ? and(eq(vendors.storeSlug, slug), ne(vendors.id, exclusion.vendorId))
          : eq(vendors.storeSlug, slug),
      )
      .limit(1),
    db
      .select({ id: categories.id })
      .from(categories)
      .where(
        exclusion.categoryId
          ? and(eq(categories.slug, slug), ne(categories.id, exclusion.categoryId))
          : eq(categories.slug, slug),
      )
      .limit(1),
    db
      .select({ id: homepageSections.id })
      .from(homepageSections)
      .where(
        exclusion.sectionId
          ? and(eq(homepageSections.seoSlug, slug), ne(homepageSections.id, exclusion.sectionId))
          : eq(homepageSections.seoSlug, slug),
      )
      .limit(1),
  ]);
  return Boolean(pageRow || vendorRow || catRow || sectionRow);
}

// [slug]/page.tsx zincirinin 3. adımı için - sayfa/mağaza eşleşmediğinde
// kök seviyede bu slug'a sahip aktif bir bölüm var mı diye bakılır.
export async function findActiveSectionBySlug(slug: string) {
  const [row] = await db
    .select()
    .from(homepageSections)
    .where(and(eq(homepageSections.seoSlug, slug), eq(homepageSections.isActive, true)))
    .limit(1);
  return row ?? null;
}

// Bölüme özel seçilmiş bannerlar (varsa) - homepage-sections.php'deki
// "Kampanya Bannerları" bölümüne özel banner seçimi. Boş dönerse çağıran
// taraf (resolveHomepageSections) tüm onaylı+aktif bannerlara düşer.
//
// bkz. mağaza denetimi VB-3: bölüme bağlanmış bir satıcı bannerı sonradan
// düzenlenince (status='pending'), pasife alınınca, reddedilince ya da
// satıcısı askıya alınınca/kapanınca da anasayfada onaysız içerikle
// yayınlanmaya devam ediyordu. Herkese açık liste artık listActivePromoBanners
// ile AYNI filtreyi (onaylı + aktif + satıcısı yoksa ya da aktifse) uygular;
// yalnız admin'in bölüm düzenleme ekranı `includeUnpublished` ile bağlı tüm
// bannerları (kaldırabilmek için) görür.
export async function listSectionBanners(sectionId: number, options: { includeUnpublished?: boolean } = {}) {
  const conditions = [eq(homepageSectionBanners.sectionId, sectionId)];
  if (!options.includeUnpublished) {
    conditions.push(
      eq(promoBanners.status, "approved"),
      eq(promoBanners.isActive, true),
      or(isNull(promoBanners.vendorId), eq(vendors.status, "active"))!,
    );
  }
  const rows = await db
    .select({
      id: promoBanners.id,
      title: promoBanners.title,
      image: promoBanners.image,
      linkUrl: promoBanners.linkUrl,
      linkType: promoBanners.linkType,
      animStyle: promoBanners.animStyle,
      subtitle: promoBanners.subtitle,
      buttonText: promoBanners.buttonText,
      textColor: promoBanners.textColor,
      rotateSeconds: promoBanners.rotateSeconds,
    })
    .from(homepageSectionBanners)
    .innerJoin(promoBanners, eq(homepageSectionBanners.bannerId, promoBanners.id))
    .leftJoin(vendors, eq(promoBanners.vendorId, vendors.id))
    .where(and(...conditions))
    .orderBy(asc(homepageSectionBanners.sortOrder));
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.id);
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
  return Promise.all(
    rows.map(async (r) => ({
      ...r,
      extraImages: byBanner.get(r.id) ?? [],
      resolvedLink: await resolveCollectionLink(r.linkType, r.linkUrl),
    })),
  );
}

export async function addSectionBanner(sectionId: number, bannerId: number) {
  const [maxRow] = await db
    .select({ max: sql<number>`COALESCE(MAX(${homepageSectionBanners.sortOrder}), 0)` })
    .from(homepageSectionBanners)
    .where(eq(homepageSectionBanners.sectionId, sectionId));
  const nextOrder = (maxRow?.max ?? 0) + 1;
  await db
    .insert(homepageSectionBanners)
    .values({ sectionId, bannerId, sortOrder: nextOrder })
    .onConflictDoNothing({ target: [homepageSectionBanners.sectionId, homepageSectionBanners.bannerId] });
}

export async function removeSectionBanner(sectionId: number, bannerId: number) {
  await db
    .delete(homepageSectionBanners)
    .where(and(eq(homepageSectionBanners.sectionId, sectionId), eq(homepageSectionBanners.bannerId, bannerId)));
}

export async function reorderSectionBanners(sectionId: number, bannerIds: number[]) {
  await db.transaction(async (tx) => {
    for (let i = 0; i < bannerIds.length; i++) {
      await tx
        .update(homepageSectionBanners)
        .set({ sortOrder: i })
        .where(and(eq(homepageSectionBanners.sectionId, sectionId), eq(homepageSectionBanners.bannerId, bannerIds[i]!)));
    }
  });
}

export async function insertSection(data: {
  title: string;
  algoType: (typeof homepageSections.$inferInsert)["algoType"];
  config: Record<string, unknown>;
  sortOrder: number;
  seoSlug?: string;
}) {
  const [row] = await db.insert(homepageSections).values(data).returning();
  if (!row) throw new Error("Bölüm oluşturulamadı");
  return row;
}

export async function updateSection(
  id: number,
  data: Partial<{
    title: string;
    algoType: (typeof homepageSections.$inferInsert)["algoType"];
    config: Record<string, unknown>;
    sortOrder: number;
    isActive: boolean;
    seoSlug: string | null;
  }>,
) {
  const [row] = await db.update(homepageSections).set(data).where(eq(homepageSections.id, id)).returning();
  return row ?? null;
}

export async function deleteSection(id: number) {
  const result = await db.delete(homepageSections).where(eq(homepageSections.id, id)).returning({ id: homepageSections.id });
  return result.length > 0;
}

// "En çok satan" hesaplaması: order_items.quantity toplamı, sadece ödemesi
// tamamlanmış siparişlerden. weekly_best için orders.createdAt son 7 günle
// sınırlanır, best_sellers için sınırsız (tüm zamanlar).
export async function computeBestSellingProductIds(limit: number, sinceDays?: number): Promise<number[]> {
  const conditions = [eq(orders.paymentStatus, "paid")];
  if (sinceDays !== undefined) {
    const cutoff = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
    conditions.push(gte(orders.createdAt, cutoff));
  }

  const rows = await db
    .select({ productId: orderItems.productId, totalQty: sql<number>`SUM(${orderItems.quantity})`.as("total_qty") })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(and(...conditions))
    .groupBy(orderItems.productId)
    .orderBy(desc(sql`total_qty`))
    .limit(limit);

  return rows.map((r) => r.productId);
}

// products tablosuna doğrudan erişim gereken (basit) yardımcılar - diğer
// modüllerin repository'lerini gereksiz yere çapraz import etmemek için
// burada tutuluyor.
export async function findNewArrivalProductIds(limit: number): Promise<number[]> {
  const rows = await db
    .select({ id: products.id })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(and(eq(products.status, "active"), eq(vendors.status, "active")))
    .orderBy(desc(products.createdAt))
    .limit(limit);
  return rows.map((r) => r.id);
}
