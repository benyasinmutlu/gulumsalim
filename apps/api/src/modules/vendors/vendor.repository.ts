import { and, desc, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orderRefunds, products, vendorFeedSources, vendorFollowers, vendorReviews, vendors } from "../../db/schema/index";
import { outer } from "../../lib/sql-helpers";
import { reindexVendorProducts } from "../catalog/search-index.service";

// Herkese açık mağaza listesi/profili - sadece güvenli alanlar (passwordHash,
// cüzdan bakiyesi, banka bilgisi gibi hassas kolonlar hiç seçilmez).
export async function listActiveVendors() {
  return db
    .select({
      id: vendors.id,
      storeName: vendors.storeName,
      storeSlug: vendors.storeSlug,
      logo: vendors.logo,
      coverImage: vendors.coverImage,
      isVerified: vendors.isVerified,
      createdAt: vendors.createdAt,
      // Postgres COUNT(*) sürücü seviyesinde string döner (bigint hassasiyeti
      // için) - .mapWith(Number) olmadan tip number desin de değer aslında
      // string kalır (bkz. StatsStrip'teki toplama sırasında "00" hatası).
      productCount: sql<number>`(SELECT COUNT(*) FROM ${products} WHERE ${products.vendorId} = ${outer(vendors.id)} AND ${products.status} = 'active')`.mapWith(
        Number,
      ),
      followerCount: sql<number>`(SELECT COUNT(*) FROM ${vendorFollowers} WHERE ${vendorFollowers.vendorId} = ${outer(vendors.id)})`.mapWith(Number),
      // bkz. mağaza denetimi VU-1: AVG() NUMERIC döner, node-postgres bunu
      // string ("4.5000000000000000") verir - anasayfadaki
      // popular-vendors-section avgRating.toFixed() çağrısında SSR çöküyordu.
      // mapWith(Number) null için çalışmaz (Drizzle null'da decoder atlar),
      // yani değerlendirmesi olmayan mağaza null kalır.
      avgRating: sql<number | null>`(SELECT AVG(${vendorReviews.rating}) FROM ${vendorReviews} WHERE ${vendorReviews.vendorId} = ${outer(vendors.id)} AND ${vendorReviews.status} = 'approved')`.mapWith(Number),
    })
    .from(vendors)
    .where(eq(vendors.status, "active"))
    .orderBy(sql`(SELECT sum(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE oi.vendor_id = ${outer(vendors.id)} AND o.payment_status IN ('paid','refunded')
      AND oi.vendor_status NOT IN ('cancelled','refunded')
      AND NOT EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_item_id = oi.id AND r.status = 'refunded')) DESC NULLS LAST`,
      sql`(SELECT avg(rating) FROM vendor_reviews WHERE vendor_id = ${outer(vendors.id)}
          AND status = 'approved' HAVING count(*) >= 3) DESC NULLS LAST`,
      sql`(SELECT count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM order_refunds r WHERE r.order_item_id = oi.id AND r.source = 'vendor_cancel'
          AND r.status = 'refunded'))::numeric / count(*)
        FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE oi.vendor_id = ${outer(vendors.id)} AND o.payment_status IN ('paid','refunded')
        HAVING count(*) >= 3) ASC NULLS LAST`,
      sql`(SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY delivered_at - shipped_at)
        FROM shipments WHERE vendor_id = ${outer(vendors.id)} AND direction = 'outbound'
          AND delivered_at >= shipped_at HAVING count(*) >= 3) ASC NULLS LAST`,
      sql`(SELECT count(*) FROM products WHERE vendor_id = ${outer(vendors.id)} AND status = 'active') DESC`,
      desc(vendors.id));
}

// ownerVendorId: oturumdaki satıcı kendi mağazasına bakıyorsa (panel
// önizlemesi, "Mağazamı Gör") onay bekleyen/askıdaki mağaza da döner; başka
// herkes için yalnız aktif mağaza. Yasaklı/kapalı mağaza sahibine de açılmaz.
export async function findActiveVendorBySlugPublic(slug: string, ownerVendorId?: number) {
  const visible = ownerVendorId
    ? or(eq(vendors.status, "active"), and(eq(vendors.id, ownerVendorId), inArray(vendors.status, ["pending", "suspended"])))
    : eq(vendors.status, "active");
  const [row] = await db
    .select({
      id: vendors.id,
      status: vendors.status,
      storeName: vendors.storeName,
      storeSlug: vendors.storeSlug,
      logo: vendors.logo,
      storeLayout: vendors.storeLayout,
      isVerified: vendors.isVerified,
      vendorType: vendors.vendorType,
      about: vendors.about,
      coverImage: vendors.coverImage,
      city: vendors.city,
      whatsapp: vendors.whatsapp,
      instagram: vendors.instagram,
      facebook: vendors.facebook,
      twitter: vendors.twitter,
      youtube: vendors.youtube,
      tiktok: vendors.tiktok,
      website: vendors.website,
      seoTitle: vendors.seoTitle,
      seoDescription: vendors.seoDescription,
      createdAt: vendors.createdAt,
      productCount: sql<number>`(SELECT COUNT(*) FROM ${products} WHERE ${products.vendorId} = ${outer(vendors.id)} AND ${products.status} = 'active')`.mapWith(
        Number,
      ),
      followerCount: sql<number>`(SELECT COUNT(*) FROM ${vendorFollowers} WHERE ${vendorFollowers.vendorId} = ${outer(vendors.id)})`.mapWith(Number),
      // bkz. kullanıcı isteği (mockup): "Başarılı Satıcı %" - gerçek bir
      // formülle hesaplanır (uydurma bir sayı DEĞİL). Yüzde hesabı route
      // katmanında yapılır (bkz. public-vendors.routes.ts,
      // vendor-orders.stats.ts computeVendorSuccessRate) - burada sadece iki
      // ham sayaç. deliveredCount aynı zamanda "satış" sayısıdır.
      deliveredCount: sql<number>`(SELECT COUNT(*) FROM ${orderItems} WHERE ${orderItems.vendorId} = ${outer(vendors.id)} AND ${orderItems.vendorStatus} = 'delivered')`.mapWith(
        Number,
      ),
      // bkz. mağaza denetimi VB-7: para iadesi tamamlanınca kalem 'delivered'
      // değil 'refunded' olur (admin-refunds.repository.ts) - eski "teslim
      // edilmiş VE iadesi tamamlanmış" sayacı bu yüzden hep 0'dı. Artık
      // iadesi tamamlanmış kalemler doğrudan sayılır.
      refundedCount: sql<number>`(SELECT COUNT(*) FROM ${orderItems} WHERE ${orderItems.vendorId} = ${outer(vendors.id)} AND ${orderItems.vendorStatus} = 'refunded')`.mapWith(
        Number,
      ),
    })
    .from(vendors)
    .where(and(eq(vendors.storeSlug, slug), visible))
    .limit(1);
  return row ?? null;
}

// bkz. catalog.repository.ts incrementProductViewCount ile aynı desen -
// kullanıcı isteği (mockup): satıcı/admin panelinde mağaza ziyaretçi sayacı.
export async function incrementVendorViewCount(vendorId: number) {
  await db.update(vendors).set({ storeViewCount: sql`${vendors.storeViewCount} + 1` }).where(eq(vendors.id, vendorId));
}

// vendor/store.php (mağaza profili) formu için tüm düzenlenebilir alanlar -
// hassas olmayan tüm kolonlar. Şifre/bakiye ayrı fonksiyonlarla yönetiliyor.
export async function updateVendorProfile(
  vendorId: number,
  data: Partial<{
    storeName: string;
    fullName: string;
    phone: string;
    about: string;
    logo: string;
    coverImage: string;
    city: string;
    whatsapp: string;
    instagram: string;
    facebook: string;
    twitter: string;
    youtube: string;
    tiktok: string;
    website: string;
    seoTitle: string;
    seoDescription: string;
    bankName: string;
    bankIban: string;
    bankAccountHolder: string;
    bankAccountChangedAt: Date;
    taxId: string;
    taxOffice: string;
    legalAddress: string;
    legalCity: string;
    legalDistrict: string;
    shippingContactName: string;
    shippingContactPhone: string;
    shippingCity: string;
    shippingDistrict: string;
    shippingAddressLine: string;
    passwordHash: string;
  }>,
) {
  const [row] = await db.update(vendors).set(data).where(eq(vendors.id, vendorId)).returning();
  if (!row) throw new Error("Satıcı bulunamadı");
  return row;
}

// bkz. satın alma denetimi PF-14: auth.repository.ts findCustomerByEmail ile
// aynı kural - önce birebir eşleşme, yoksa harf büyüklüğüne duyarsız eşleşme
// (eski karışık harfli satırlar; birden fazlaysa en eskisi).
export async function findVendorByEmail(email: string) {
  const trimmed = email.trim();
  const [exact] = await db.select().from(vendors).where(eq(vendors.email, trimmed)).limit(1);
  if (exact) return exact;
  const [row] = await db
    .select()
    .from(vendors)
    .where(sql`lower(${vendors.email}) = ${trimmed.toLowerCase()}`)
    .orderBy(vendors.id)
    .limit(1);
  return row ?? null;
}

export async function findVendorBySlug(slug: string) {
  const [row] = await db.select().from(vendors).where(eq(vendors.storeSlug, slug)).limit(1);
  return row ?? null;
}

export async function findVendorById(id: number) {
  const [row] = await db.select().from(vendors).where(eq(vendors.id, id)).limit(1);
  return row ?? null;
}

// Yasaklı (banned) bir hesabın hiç onaylanıp onaylanmadığı: admin panelinde
// bekleyen başvuru "Yasakla" ile reddedilir ve ayrı bir "reddedildi" durumu
// yoktur. Onay izi: üyelik onayı bildirimi, admin denetim kaydındaki
// approve/activate, ya da satış geçmişi. Bireysel satıcı açılışta onaylıdır.
// Yalnız yasaklı hesabın giriş denemesinde (doğru şifreyle) okunur.
export async function wasVendorEverApproved(vendorId: number): Promise<boolean> {
  const [row] = await db
    .select({
      approved: sql<boolean>`(
        ${outer(vendors.vendorType)} = 'individual'
        OR EXISTS (SELECT 1 FROM "vendor_notifications" vn WHERE vn.vendor_id = ${outer(vendors.id)} AND vn.type = 'membership_approved')
        OR EXISTS (SELECT 1 FROM "admin_audit_log" al WHERE al.entity_type = 'vendor' AND al.entity_id = ${outer(vendors.id)} AND al.action IN ('approve', 'activate'))
        OR EXISTS (SELECT 1 FROM "order_items" oi WHERE oi.vendor_id = ${outer(vendors.id)})
      )`,
    })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1);
  return row?.approved === true;
}

export async function findVendorAccessStatus(id: number) {
  const [row] = await db
    .select({ status: vendors.status })
    .from(vendors)
    .where(eq(vendors.id, id))
    .limit(1);
  return row?.status ?? null;
}

export async function createVendor(data: {
  storeName: string;
  storeSlug: string;
  email: string;
  passwordHash: string;
  fullName: string;
  phone?: string;
  taxId?: string;
  legalAddress?: string;
  vendorConsentAt?: Date;
}) {
  const [row] = await db.insert(vendors).values(data).returning();
  if (!row) throw new Error("Satıcı oluşturulamadı");
  return row;
}

// bkz. vendor-auth.service.ts registerVendor - doğrulama e-postası
// gönderimi başarısız olursa az önce oluşturulan hesap geri alınır
// (bkz. auth.repository.ts deleteCustomer ile aynı gerekçe).
export async function deleteVendor(id: number) {
  await db.delete(vendors).where(eq(vendors.id, id));
}

// bkz. kullanıcı isteği: "bireysel olarak müşteri olarak kayıt olan
// kişilerde satış yapabilsin 2. el ürün letgo dolap gibi" - normal
// (kurumsal) başvurudan farklı olarak admin onayı BEKLEMEDEN "active"
// durumunda açılır (Dolap/Letgo'nun anında satıcı olma deneyimine en
// yakını, bkz. vendor-auth.service.ts becomeIndividualSeller), ve
// customerId ile açıldığı müşteri hesabına geri bağlanır.
export async function createIndividualVendor(data: {
  storeName: string;
  storeSlug: string;
  email: string;
  passwordHash: string;
  fullName: string;
  phone?: string;
  customerId: number;
  taxId?: string;
  legalAddress?: string;
  vendorConsentAt?: Date;
}) {
  const [row] = await db
    .insert(vendors)
    .values({ ...data, status: "active", vendorType: "individual" })
    .returning();
  if (!row) throw new Error("Bireysel satıcı hesabı oluşturulamadı");
  return row;
}

export async function findVendorByCustomerId(customerId: number) {
  const [row] = await db.select().from(vendors).where(eq(vendors.customerId, customerId)).limit(1);
  return row ?? null;
}

// "Şifremi Unuttum" akışı - bkz. auth.repository.ts customer eşdeğeri.
export async function setVendorResetToken(id: number, tokenHash: string, expiresAt: Date) {
  await db.update(vendors).set({ passwordResetTokenHash: tokenHash, passwordResetExpiresAt: expiresAt }).where(eq(vendors.id, id));
}

// Müşteri akışıyla aynı atomik tüketim: token iki paralel istekte yalnızca
// bir kez kullanılabilir ve şifre/token değişimi birbirinden ayrı kalmaz.
export async function consumeVendorResetToken(tokenHash: string, passwordHash: string) {
  const [row] = await db
    .update(vendors)
    .set({ passwordHash, passwordResetTokenHash: null, passwordResetExpiresAt: null })
    .where(and(eq(vendors.passwordResetTokenHash, tokenHash), gt(vendors.passwordResetExpiresAt, new Date())))
    .returning({ id: vendors.id });
  return row ?? null;
}

// E-posta doğrulama - passwordReset* alan çiftiyle birebir aynı desen.
export async function setVendorEmailVerificationToken(id: number, tokenHash: string, expiresAt: Date) {
  await db.update(vendors).set({ emailVerificationTokenHash: tokenHash, emailVerificationExpiresAt: expiresAt }).where(eq(vendors.id, id));
}

export async function findVendorByValidEmailVerificationToken(tokenHash: string) {
  const [row] = await db
    .select()
    .from(vendors)
    .where(and(eq(vendors.emailVerificationTokenHash, tokenHash), gt(vendors.emailVerificationExpiresAt, new Date())))
    .limit(1);
  return row ?? null;
}

export async function markVendorEmailVerified(id: number) {
  await db
    .update(vendors)
    .set({ emailVerifiedAt: new Date(), emailVerificationTokenHash: null, emailVerificationExpiresAt: null })
    .where(eq(vendors.id, id));
}

// bkz. kullanıcı isteği (2026-08-02): "satıcı üyelik iptali olacak" - bir
// müşteriye teslim edilmemiş/tamamlanmamış siparişi varken satıcı hesabını
// kapatamaz (müşteri mağdur olmasın diye) - admin_vendors.repository.ts'teki
// aynı ürün-say/sil deseninin sipariş karşılığı.
export async function countOpenOrderItemsForVendor(vendorId: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(orderItems)
    .where(and(eq(orderItems.vendorId, vendorId), sql`${orderItems.vendorStatus} IN ('pending', 'processing', 'shipped')`));
  return row?.count ?? 0;
}

// bkz. mağaza denetimi VB-1: hesap kapatılırken sonuçlanmamış iade talebi
// (müşteri parası henüz iade edilmemiş) kalmamalı - kapalı satıcı panele
// giremeyeceği için talep sonsuza kadar askıda kalırdı.
export async function countOpenRefundsForVendor(vendorId: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.vendorId, vendorId), sql`${orderRefunds.status} IN ('pending', 'approved', 'item_received', 'refunding')`));
  return row?.count ?? 0;
}

// Ürünü/ticari geçmişi olan (dolayısıyla admin_vendors.repository.ts deleteVendorIfNoBusinessHistory
// ile kalıcı silinemeyen) bir satıcının kendi isteğiyle hesabını kapatması -
// "banned" ile KARIŞTIRILMAMALI (cezai değil). Vergi/ticari kayıtlar (taxId,
// legalAddress, walletBalance geçmişi) KASITLI OLARAK dokunulmadan bırakılır -
// KVKK kişisel veri anonimleştirmesi, ticari/muhasebe saklama yükümlülüğünü
// geçersiz kılmaz. Tüm aktif ürünleri de pasife alınır ki mağaza kapandıktan
// sonra sitede görünmeye devam etmesin.
//
// bkz. mağaza denetimi VB-10 / VB-16: kapanan mağazanın feed kaynakları da
// aynı transaction'da duraklatılır (kapanmış bir satıcı adına feed
// çekilip taslak/stok yazılmasın); commit sonrası arama indeksindeki
// ürünlerin `visible` alanı yeniden hesaplanır (admin-vendors.service.ts
// applyVendorAction ile aynı reindex).
export async function closeVendorAccount(vendorId: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.update(vendors).set({ status: "closed" }).where(eq(vendors.id, vendorId));
    await tx.update(products).set({ status: "inactive" }).where(and(eq(products.vendorId, vendorId), eq(products.status, "active")));
    await tx
      .update(vendorFeedSources)
      .set({ status: "paused", leaseToken: null, leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(eq(vendorFeedSources.vendorId, vendorId), ne(vendorFeedSources.status, "paused")));
  });
  reindexVendorProducts(vendorId).catch((err) => {
    console.error("Kapanan satıcının ürünleri yeniden indekslenemedi", { vendorId, err });
  });
}
