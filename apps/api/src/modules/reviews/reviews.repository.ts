import { and, avg, count, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { outer } from "../../lib/sql-helpers";
import { maskPersonName } from "../../lib/name-case";
import { createNotification } from "../notifications/notifications.repository";
import { customers, orderItems, orders, productImages, productReviews, products, vendors } from "../../db/schema/index";

// Sadece TESLİM EDİLMİŞ ve daha önce yorumlanmamış bir sipariş kalemi
// için değerlendirme yapılabilir - gulumsalim.com'daki "doğrulanmış satın
// alma" kuralının aynısı. Aynı sipariş kalemine ikinci kez yorum
// yapılamaz (LEFT JOIN + IS NULL ile kontrol edilir).
export async function findReviewableOrderItem(customerId: number, productId: number) {
  const [row] = await db
    .select({ id: orderItems.id })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .leftJoin(productReviews, eq(productReviews.orderItemId, orderItems.id))
    .where(
      and(
        eq(orders.customerId, customerId),
        eq(orderItems.productId, productId),
        eq(orderItems.vendorStatus, "delivered"),
        isNull(productReviews.id),
      ),
    )
    .limit(1);
  return row ?? null;
}

// bkz. kullanıcı isteği: "müşterinin aldığı ürünlere yıldız ve yorum
// yapmaya itelim" - hesabım/siparişlerim sayfasında, teslim alınmış ama
// henüz yorumlanmamış sipariş kalemlerini listeleyip müşteriyi
// değerlendirmeye yönlendirmek için kullanılır.
export async function listPendingReviewItems(customerId: number) {
  return db
    .select({
      orderItemId: orderItems.id,
      orderNumber: orders.orderNumber,
      productId: products.id,
      productName: products.name,
      productSlug: products.slug,
      imageUrl: sql<string | null>`(SELECT ${productImages.url} FROM ${productImages} WHERE ${productImages.productId} = ${outer(products.id)} ORDER BY ${productImages.isPrimary} DESC, ${productImages.sortOrder} ASC LIMIT 1)`,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(productReviews, eq(productReviews.orderItemId, orderItems.id))
    .where(and(eq(orders.customerId, customerId), eq(orderItems.vendorStatus, "delivered"), isNull(productReviews.id)))
    .orderBy(desc(orders.createdAt));
}

export async function insertReview(data: {
  productId: number;
  customerId: number;
  orderItemId: number;
  rating: number;
  comment?: string;
  photoWebp?: string;
}) {
  const [row] = await db.insert(productReviews).values(data).returning();
  if (!row) throw new Error("Değerlendirme kaydedilemedi");
  // bkz. mağaza denetimi VU-23: satıcı bildirimi artık gönderimde değil,
  // admin onayında gider (notifyVendorOfApprovedReview) - gelen kutusu
  // yalnız onaylı değerlendirmeleri listelediği için bildirim boşa çıkıyordu.
  const {photoWebp, ...review} = row;
  return {...review, hasPhoto:!!photoWebp};
}

export async function notifyVendorOfApprovedReview(productId: number) {
  const [product] = await db.select({ vendorId: products.vendorId, name: products.name }).from(products).where(eq(products.id, productId)).limit(1);
  if (product) {
    await createNotification(product.vendorId, "new_review", "Yeni Ürün Değerlendirmesi", `"${product.name}" için yeni bir değerlendirme yayınlandı.`, "/satici/panel/degerlendirmeler");
  }
}

// bkz. mağaza denetimi VB-11: herkese açık listede müşterinin tam adı yerine
// "Ayşe Y." (mağaza değerlendirmeleriyle aynı maskeleme).
export async function listApprovedReviews(productId: number) {
  const rows = await db
    .select({
      id: productReviews.id,
      rating: productReviews.rating,
      comment: productReviews.comment,
      hasPhoto: sql<boolean>`${productReviews.photoWebp} IS NOT NULL`,
      createdAt: productReviews.createdAt,
      customerName: customers.fullName,
      vendorReply: productReviews.vendorReply,
    })
    .from(productReviews)
    .innerJoin(customers, eq(productReviews.customerId, customers.id))
    .where(and(eq(productReviews.productId, productId), eq(productReviews.status, "approved")))
    .orderBy(desc(productReviews.createdAt));
  return rows.map((row) => ({ ...row, customerName: maskPersonName(row.customerName) }));
}

export async function getReviewSummary(productId: number) {
  const [row] = await db
    .select({ average: avg(productReviews.rating), total: count(productReviews.id) })
    .from(productReviews)
    .where(and(eq(productReviews.productId, productId), eq(productReviews.status, "approved")));
  return { average: row?.average ? Number(row.average) : null, total: row?.total ?? 0 };
}

// gulumsalim.com'daki hesabım/değerlendirmelerim sayfasının karşılığı -
// müşterinin kendi yazdığı tüm değerlendirmeler, onay durumu ne olursa olsun.
export async function listReviewsByCustomer(customerId: number) {
  return db
    .select({
      id: productReviews.id,
      rating: productReviews.rating,
      comment: productReviews.comment,
      hasPhoto: sql<boolean>`${productReviews.photoWebp} IS NOT NULL`,
      status: productReviews.status,
      createdAt: productReviews.createdAt,
      productId: productReviews.productId,
      productName: products.name,
      productSlug: products.slug,
    })
    .from(productReviews)
    .innerJoin(products, eq(productReviews.productId, products.id))
    .where(eq(productReviews.customerId, customerId))
    .orderBy(desc(productReviews.createdAt));
}

// reviews.php'deki Tümü/Onay Bekleyen/Yayında filtresinin ve ürün linki/satıcı
// yanıtı gösteriminin karşılığı - listPendingReviews sadece bekleyenleri
// döndürüyordu, admin panelinde tam liste + filtre yoktu.
export async function listAllReviews(status?: "pending" | "approved" | "rejected") {
  const base = db
    .select({
      id: productReviews.id,
      productId: productReviews.productId,
      rating: productReviews.rating,
      comment: productReviews.comment,
      hasPhoto: sql<boolean>`${productReviews.photoWebp} IS NOT NULL`,
      vendorReply: productReviews.vendorReply,
      status: productReviews.status,
      createdAt: productReviews.createdAt,
      customerName: customers.fullName,
      productName: products.name,
      productSlug: products.slug,
      vendorStoreName: vendors.storeName,
    })
    .from(productReviews)
    .innerJoin(customers, eq(productReviews.customerId, customers.id))
    .innerJoin(products, eq(productReviews.productId, products.id))
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .orderBy(desc(productReviews.createdAt))
    .limit(200);

  if (status) return base.where(eq(productReviews.status, status));
  return base;
}

export async function countReviewsByStatus() {
  const rows = await db.select({ status: productReviews.status, count: sql<number>`COUNT(*)` }).from(productReviews).groupBy(productReviews.status);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.count)]));
}

export async function deleteReview(reviewId: number) {
  const [row] = await db
    .delete(productReviews)
    .where(eq(productReviews.id, reviewId))
    .returning({ id: productReviews.id, productId: productReviews.productId, status: productReviews.status });
  return row ?? null;
}

// `changed` yalnız durum gerçekten değiştiyse true - aynı işlemin tekrarı
// (çift tıklama) bildirim/indeks senkronunu yinelemesin.
export async function updateReviewStatus(reviewId: number, status: "approved" | "rejected" | "pending") {
  const [updated] = await db
    .update(productReviews)
    .set({ status })
    .where(and(eq(productReviews.id, reviewId), ne(productReviews.status, status)))
    .returning({ id: productReviews.id, productId: productReviews.productId });
  if (updated) return { ...updated, changed: true };
  const [existing] = await db
    .select({ id: productReviews.id, productId: productReviews.productId })
    .from(productReviews)
    .where(eq(productReviews.id, reviewId))
    .limit(1);
  return existing ? { ...existing, changed: false } : null;
}

// vendor/reviews.php'nin karşılığı - satıcının kendi ürünlerine gelen
// (onaylanmış) tüm değerlendirmeleri görüp yanıtlayabildiği gelen kutusu.
export async function listVendorReviews(vendorId: number) {
  return db
    .select({
      id: productReviews.id,
      productId: productReviews.productId,
      productName: products.name,
      rating: productReviews.rating,
      comment: productReviews.comment,
      hasPhoto: sql<boolean>`${productReviews.photoWebp} IS NOT NULL`,
      status: productReviews.status,
      vendorReply: productReviews.vendorReply,
      createdAt: productReviews.createdAt,
      customerName: customers.fullName,
    })
    .from(productReviews)
    .innerJoin(products, eq(productReviews.productId, products.id))
    .innerJoin(customers, eq(productReviews.customerId, customers.id))
    .where(and(eq(products.vendorId, vendorId), eq(productReviews.status, "approved")))
    .orderBy(desc(productReviews.createdAt));
}

export async function findReviewOwnedByVendor(vendorId: number, reviewId: number) {
  const [row] = await db
    .select({ id: productReviews.id })
    .from(productReviews)
    .innerJoin(products, eq(productReviews.productId, products.id))
    .where(and(eq(productReviews.id, reviewId), eq(products.vendorId, vendorId)))
    .limit(1);
  return row ?? null;
}

export async function replyToReview(reviewId: number, reply: string) {
  const [row] = await db
    .update(productReviews)
    .set({ vendorReply: reply })
    .where(eq(productReviews.id, reviewId))
    .returning({ id: productReviews.id });
  return row ?? null;
}

export async function reviewPhoto(id:number, moderation = false) {
  const [row] = await db.select({photo:productReviews.photoWebp}).from(productReviews)
    .innerJoin(products,eq(products.id,productReviews.productId))
    .innerJoin(vendors,eq(vendors.id,products.vendorId))
    .where(and(eq(productReviews.id,id),moderation ? undefined : and(
      eq(productReviews.status,"approved"),eq(products.status,"active"),eq(vendors.status,"active")
    )));
  return row?.photo ? Buffer.from(row.photo,"base64") : null;
}
export async function removeReviewPhoto(id:number) {
  const [row] = await db.update(productReviews).set({photoWebp:null})
    .where(eq(productReviews.id,id)).returning({productId:productReviews.productId});
  return row?.productId;
}
