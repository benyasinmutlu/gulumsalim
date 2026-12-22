import { and, desc, eq, gt, gte, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../db/client";
import { accountingOutbox, campaigns, categories, coupons, customers, orderItems, orderShippingCharges, orders, productImages, productVariants, products, shipments, vendors } from "../../db/schema/index";
import { withdrawalEligibility } from "./withdrawal-policy";
import { isCustomerCancellable } from "./customer-cancel.repository";
import { autoDeliveryDueAt, deliveryModeOf, isCustomerDeliveryConfirmable, isPttTrackedShipment } from "./delivery-rules";
import { env } from "../../config/env";
import { findRewardCouponForOrder, issueRewardCouponTx } from "./reward-coupon";
import { enqueueStockSyncTx, enqueueVariantStockSyncTx } from "../integrations/inventory-sync.service";
import { syncProductToIndex } from "../catalog/search-index.service";
import { reserveCouponUse, releaseCouponUse } from "./coupon.repository";
import { sortStockReservations, withTransactionRetry } from "./order-concurrency";
import { CouponUsageLimitError } from "./coupon.service";
import { createShipmentsForOrder } from "./shipment.repository";
import { orderPaidEvent } from "../accounting/accounting-events";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";
import { commissionRateSnapshot } from "../vendors/commission";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// bkz. ürün listeleme denetimi PL-7: bireysel satıcının tek parça ürünü
// rezervasyonla otomatik "inactive" olduğunda (ya da stok geri yüklenip
// yeniden "active" olduğunda) Meilisearch dokümanı güncellenmiyordu; satılan
// ürün aramada/önerilerde görünmeye devam edip 404'e götürüyordu. Senkron
// transaction COMMIT edildikten SONRA, ateşle-unut çalışır (dokümanı DB'nin
// o anki hâlinden üretir); hata yalnız loglanır, sipariş akışını bozmaz.
export function syncProductsToIndexAfterCommit(
  productIds: Iterable<number>,
  log: (err: unknown, productId: number) => void = (err, productId) =>
    console.warn("Ürün arama indeksi güncellenemedi", { productId, err }),
) {
  for (const productId of new Set(productIds)) {
    void syncProductToIndex(productId).catch((err) => log(err, productId));
  }
}

// bkz. satıcı denetimi VB-9: kalem geçişleri (satıcı hazırlama/kargo/teslim/
// iptal, admin iptali) sipariş satırını kilitleyerek başlar. Aynı siparişin
// iki kalemi eşzamanlı geçerse ikisi de diğerini eski durumda görüp
// recomputeOrderStatus ile yanlış genel durum yazıyordu (write skew); kilit
// bu transaction'ları sıraya sokar. Kilit sırası markOrderPaid ile aynıdır
// (önce orders, sonra order_items).
export async function lockOrderRow(tx: Tx, orderId: number) {
  const [row] = await tx
    .select({ id: orders.id, paymentStatus: orders.paymentStatus })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
    .for("update");
  return row ?? null;
}

export async function lockOrderRowForItem(tx: Tx, orderItemId: number) {
  const [item] = await tx
    .select({ orderId: orderItems.orderId })
    .from(orderItems)
    .where(eq(orderItems.id, orderItemId))
    .limit(1);
  if (!item) return null;
  return lockOrderRow(tx, item.orderId);
}

export class InsufficientStockError extends Error {
  constructor(public productId: number) {
    super("Yetersiz stok");
  }
}

// gulumsalim.com'daki sipariş oluşturma anında stok düşürme davranışının
// karşılığı - eski sistemde eksikti (bkz. re-audit), aşırı satışı önlemek
// için WHERE stock >= quantity koşuluyla tek sorguda hem kontrol hem
// düşürme yapılır; 0 satır dönerse stok yetersiz demektir ve transaction
// rollback olur.
//
// bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
// zorunlu olarak girilmeli bireysel satıcıların ise sattığı ürünün stoğu 1
// olacak sadece satılınca kaldırılacak websitesinden" - varyantsız kalemler
// (variantId null) artık ürün seviyesinde tutulan stoktan (products.stock)
// düşürülür. Bireysel satıcıda stok 0'a inince ürün otomatik "inactive"
// olur (siteden kalkar); kurumsal satıcıda sadece "Tükendi" gösterilir,
// ürün aktif kalır (satıcı yeniden stok girip devam edebilir).
// Dönüş: stoğu düşürülen bireysel satıcı ürünleri (otomatik pasife düşmüş
// olabilirler) - bkz. syncProductsToIndexAfterCommit (PL-7).
async function decrementOrderItemStock(tx: Tx, items: CreateOrderItemInput[]): Promise<number[]> {
  const individualProductIds: number[] = [];
  for (const item of sortStockReservations(items)) {
    if (item.variantId) {
      const updated = await tx
        .update(productVariants)
        .set({ stock: sql`${productVariants.stock} - ${item.quantity}` })
        .where(
          and(
            eq(productVariants.id, item.variantId),
            eq(productVariants.productId, item.productId),
            gte(productVariants.stock, item.quantity),
          ),
        )
        .returning({ id: productVariants.id, stock: productVariants.stock });
      if (updated.length === 0) throw new InsufficientStockError(item.productId);
      // Varyant kanal senkronu (Trendyol/İkas beden-renk ilanları). Sipariş
      // akışını bloklamaz; kaçanı reconcile toparlar.
      await enqueueVariantStockSyncTx(tx, item.variantId, updated[0]!.stock);
      continue;
    }

    const [vendorRow] = await tx
      .select({ vendorType: vendors.vendorType })
      .from(products)
      .innerJoin(vendors, eq(vendors.id, products.vendorId))
      .where(eq(products.id, item.productId))
      .limit(1);

    const updated = await tx
      .update(products)
      .set({
        stock: sql`${products.stock} - ${item.quantity}`,
        ...(vendorRow?.vendorType === "individual"
          ? { status: sql`CASE WHEN ${products.stock} - ${item.quantity} <= 0 THEN 'inactive' ELSE ${products.status} END` }
          : {}),
      })
      .where(and(eq(products.id, item.productId), gte(products.stock, item.quantity)))
      .returning({ id: products.id, stock: products.stock });
    if (updated.length === 0) throw new InsufficientStockError(item.productId);
    if (vendorRow?.vendorType === "individual") individualProductIds.push(item.productId);

    // Kanal senkronu: bu ürünün aktif kanal listing'lerine yeni merkez stoğunu
    // outbox üzerinden it (İkas/Trendyol vb.). Sipariş akışını ASLA bloklamaz -
    // hata olsa da yutulur; kaçan senkronu reconcile job toparlar.
    // (Varyant satışında varyant-bazlı senkron ayrı ele alınacak - şimdilik
    // varyantsız ürünlerin merkez stoğu senkronlanır.)
    await enqueueStockSyncTx(tx, item.productId, updated[0]!.stock);
  }
  return individualProductIds;
}

// Bireysel satıcının tek parça ürünü satılınca otomatik "inactive" olduğu
// için (bkz. decrementOrderItemStock), stok geri yüklenirken (ödeme
// başarısız/iptal - satış gerçekleşmedi demektir) ürün de "active"e geri
// döndürülür. Sadece bireysel satıcı ürünlerine uygulanır - kurumsal
// satıcının ürünü zaten stok yüzünden hiç "inactive" olmuyordu, bu yüzden
// kendi başka bir sebeple pasife aldığı bir ürünü burada yanlışlıkla aktife
// çekmiş olmuyoruz.
//
// bkz. güvenlik denetimi M2: bireysel üründe de "inactive" her zaman stok
// bitişi demek değil - sipariş ödemesi beklerken admin ürünü "Pasife Al" ile
// yayından kaldırmış ya da satıcı kendisi durdurmuş olabilir; eskiden
// başarısız ödeme bu kararı sessizce geri alıyordu. Durum kolonu sebebi
// tutmadığından (migration yok) ürün YALNIZCA otomatik stok bitişiyle
// pasife düştüğü kanıtlanabiliyorsa yeniden aktif edilir: stok 0'da ve
// ürün satırı, stoğu rezerve eden siparişten (reservedAt) sonra hiç
// düzenlenmemiş (decrementOrderItemStock updatedAt'e dokunmaz; admin durum
// değişikliği ve satıcı düzenlemesi dokunur). Aksi halde stok geri gelir
// ama ürün pasif kalır - satıcı kendi durdurduğu ürünü elle açabilir.
export function stockRestoreStatusSql(reservedAt: Date) {
  return sql`CASE WHEN ${products.status} = 'inactive' AND ${products.stock} <= 0 AND ${products.updatedAt} <= ${reservedAt} THEN 'active' ELSE ${products.status} END`;
}

// Dönüş: bireysel satıcı ürünüyse productId (yeniden "active" olmuş
// olabilir; çağıran commit sonrası arama indeksini günceller, bkz. PL-7).
async function restoreProductStock(tx: Tx, productId: number, quantity: number, reservedAt: Date): Promise<number | null> {
  const [vendorRow] = await tx
    .select({ vendorType: vendors.vendorType })
    .from(products)
    .innerJoin(vendors, eq(vendors.id, products.vendorId))
    .where(eq(products.id, productId))
    .limit(1);
  const [updated] = await tx
    .update(products)
    .set({
      stock: sql`${products.stock} + ${quantity}`,
      ...(vendorRow?.vendorType === "individual" ? { status: stockRestoreStatusSql(reservedAt) } : {}),
    })
    .where(eq(products.id, productId))
    .returning({ stock: products.stock });
  if (updated) await enqueueStockSyncTx(tx, productId, updated.stock);
  return vendorRow?.vendorType === "individual" ? productId : null;
}

// Ödeme başarısız olduğunda (bkz. checkout.service markOrderPaymentFailed)
// veya admin bir siparişi iptal ettiğinde (bkz. admin-orders.repository
// updateOrderStatus) düşürülen stoğun geri yüklenmesi için ortak fonksiyon.
// Dönüş: arama indeksi commit sonrası güncellenecek ürünler (PL-7).
export async function restoreOrderItemStock(tx: Tx, orderId: number): Promise<number[]> {
  const items = await tx
    .select({ variantId: orderItems.variantId, productId: orderItems.productId, quantity: orderItems.quantity, reservedAt: orders.createdAt })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(eq(orderItems.orderId, orderId));
  const reindex: number[] = [];
  for (const item of sortStockReservations(items)) {
    if (item.variantId) {
      const [updated] = await tx
        .update(productVariants)
        .set({ stock: sql`${productVariants.stock} + ${item.quantity}` })
        .where(eq(productVariants.id, item.variantId))
        .returning({ stock: productVariants.stock });
      if (updated) {
        await enqueueVariantStockSyncTx(tx, item.variantId, updated.stock);
        reindex.push(item.productId);
      }
      continue;
    }
    const productId = await restoreProductStock(tx, item.productId, item.quantity, item.reservedAt);
    if (productId !== null) reindex.push(productId);
  }
  return reindex;
}

// restoreOrderItemStock TÜM siparişin stoğunu geri yükler (ödeme
// başarısızlığı gibi sipariş-geneli senaryolar için) - satıcının TEK BİR
// kalemi iptal ettiği durumda (bkz. vendor-orders.repository.ts
// updateVendorOrderItemStatus) sadece o kalemin stoğu geri yüklenmeli,
// aynı siparişteki diğer (iptal edilmeyen) kalemler etkilenmemeli.
// Dönüş: arama indeksi commit sonrası güncellenecek ürünler (PL-7).
export async function restoreOrderItemStockSingle(tx: Tx, orderItemId: number): Promise<number[]> {
  const [item] = await tx
    .select({ variantId: orderItems.variantId, productId: orderItems.productId, quantity: orderItems.quantity, reservedAt: orders.createdAt })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(eq(orderItems.id, orderItemId))
    .limit(1);
  if (!item) return [];
  if (item.variantId) {
    const [updated] = await tx
      .update(productVariants)
      .set({ stock: sql`${productVariants.stock} + ${item.quantity}` })
      .where(eq(productVariants.id, item.variantId))
      .returning({ stock: productVariants.stock });
    if (updated) await enqueueVariantStockSyncTx(tx, item.variantId, updated.stock);
    return updated ? [item.productId] : [];
  }
  const productId = await restoreProductStock(tx, item.productId, item.quantity, item.reservedAt);
  return productId !== null ? [productId] : [];
}

export async function fetchProductsForCheckout(productIds: number[]) {
  if (productIds.length === 0) return [];
  return db
    .select({
      id: products.id,
      vendorId: products.vendorId,
      categoryId: products.categoryId,
      status: products.status,
      vendorStatus: vendors.status,
      freeShipping: products.freeShipping,
      storeName: vendors.storeName,
    })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(inArray(products.id, productIds));
}

interface CreateOrderItemInput {
  packageUnits?: number;
  vendorId: number;
  productId: number;
  paymentItemRef: string;
  variantId?: number;
  productNameSnapshot: string;
  // bkz. satın alma denetimi PF-12: satın alma anındaki beden/renk etiketi.
  variantLabel?: string;
  unitPrice: string;
  quantity: number;
  total: string;
  // Satıcı finansmanlı kampanya payı (bkz. order_items.campaign_discount).
  campaignDiscount?: string;
  // Platform finansmanlı indirim payı (bkz. order_items.platform_discount).
  platformDiscount?: string;
}

// Ödeme sepeti v2: siparişte kargo ücreti alınan her satıcı (bkz.
// order_shipping_charges, payment-basket.ts).
export interface CreateOrderShippingChargeInput {
  vendorId: number;
  amount: string;
  paymentItemRef: string;
}

interface CreateOrderInput {
  customerId: number;
  orderNumber: string;
  subtotal: string;
  shippingFee: string;
  couponId?: number;
  campaignId?: number;
  discountAmount?: string;
  total: string;
  billingAddress?: unknown;
  shippingAddress: unknown;
  orderNote?: string;
  items: CreateOrderItemInput[];
  contractSnapshot?: string;
  // bkz. PF-8: alıcıya verilen (bireysel satıcı kimliği maskeli) kopya.
  contractBuyerCopy?: string;
  contractAcceptedAt?: Date;
  // bkz. satın alma denetimi PF-8: sözleşme kabulünün delili.
  contractAcceptedIp?: string;
  contractAcceptedUserAgent?: string;
  checkoutIdempotencyKey?: string;
  checkoutRequestHash?: string;
  // Verilmezse 1 (eski sepet biçimi; doğrudan sipariş oluşturan testler/araçlar).
  paymentBasketVersion?: number;
  shippingCharges?: CreateOrderShippingChargeInput[];
}

// Mesafeli Satış Sözleşmesi'nin satıcı bloklarını doldurmak için - hem
// checkout önizlemesi hem gerçek sipariş anında sepetteki (tekilleştirilmiş)
// vendorId'ler için çağrılır (bkz. contract-template.ts).
export async function fetchVendorsForCheckout(vendorIds: number[]) {
  if (vendorIds.length === 0) return [];
  return db
    .select({
      id: vendors.id,
      storeName: vendors.storeName,
      fullName: vendors.fullName,
      vendorType: vendors.vendorType,
      taxId: vendors.taxId,
      legalAddress: vendors.legalAddress,
      // bkz. satın alma denetimi PF-2: önizlemede bireysel satıcının ev
      // adresi yerine yalnız il/ilçe gösterilir.
      city: vendors.city,
      shippingCity: vendors.shippingCity,
      shippingDistrict: vendors.shippingDistrict,
    })
    .from(vendors)
    .where(inArray(vendors.id, vendorIds));
}

// Kalemlerin komisyon oranı sipariş transaction'ı içinde, satın alma anındaki
// satıcıya özel oran ve ürünün (ya da üst) kategorisine göre çözülüp
// order_items.commission_rate'e dondurulur (bkz. commission.ts,
// vendor-orders.service.ts markDeliveredAndCreditEarning). Teslimdeki
// eski "bugünkü kategori" araması yalnız 0090 öncesi kalemler içindir.
async function resolveOrderItemCommissionRatesTx(tx: Tx, items: CreateOrderItemInput[]): Promise<string[]> {
  if (items.length === 0) return [];
  const parentCategories = alias(categories, "parent_categories");
  const vendorIds = [...new Set(items.map((item) => item.vendorId))];
  const productIds = [...new Set(items.map((item) => item.productId))];
  const vendorRows = await tx
    .select({ id: vendors.id, commissionRate: vendors.commissionRate })
    .from(vendors)
    .where(inArray(vendors.id, vendorIds));
  const productRows = await tx
    .select({ id: products.id, categorySlug: categories.slug, parentCategorySlug: parentCategories.slug })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .leftJoin(parentCategories, eq(parentCategories.id, categories.parentId))
    .where(inArray(products.id, productIds));
  const vendorOverride = new Map(vendorRows.map((row) => [row.id, row.commissionRate]));
  const productCategory = new Map(productRows.map((row) => [row.id, row]));
  return items.map((item) => commissionRateSnapshot({
    vendorOverride: vendorOverride.get(item.vendorId),
    categorySlug: productCategory.get(item.productId)?.categorySlug,
    parentCategorySlug: productCategory.get(item.productId)?.parentCategorySlug,
  }));
}

// Sipariş + kalemleri tek transaction'da yazılır: ya hepsi ya hiçbiri -
// yarım kalmış bir sipariş (kalemsiz veya kısmi kalemli) asla oluşamaz.
async function createOrderOnce(data: CreateOrderInput) {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .insert(orders)
      .values({
        customerId: data.customerId,
        orderNumber: data.orderNumber,
        subtotal: data.subtotal,
        shippingFee: data.shippingFee,
        couponId: data.couponId,
        campaignId: data.campaignId,
        discountAmount: data.discountAmount ?? "0.00",
        total: data.total,
        billingAddress: data.billingAddress,
        shippingAddress: data.shippingAddress,
        orderNote: data.orderNote,
        contractSnapshot: data.contractSnapshot,
        contractBuyerCopy: data.contractBuyerCopy,
        contractAcceptedAt: data.contractAcceptedAt,
        contractAcceptedIp: data.contractAcceptedIp,
        contractAcceptedUserAgent: data.contractAcceptedUserAgent,
        checkoutIdempotencyKey: data.checkoutIdempotencyKey,
        checkoutRequestHash: data.checkoutRequestHash,
        paymentBasketVersion: data.paymentBasketVersion ?? 1,
      })
      .returning();
    if (!order) throw new Error("Sipariş oluşturulamadı");

    const commissionRates = await resolveOrderItemCommissionRatesTx(tx, data.items);
    const insertedItems = await tx
      .insert(orderItems)
      .values(data.items.map((item, index) => ({ ...item, orderId: order.id, commissionRate: commissionRates[index] })))
      .returning();

    const shippingCharges = data.shippingCharges ?? [];
    if (shippingCharges.length > 0) {
      await tx.insert(orderShippingCharges).values(shippingCharges.map((charge) => ({
        orderId: order.id,
        vendorId: charge.vendorId,
        amount: charge.amount,
        paymentItemRef: charge.paymentItemRef,
      })));
    }

    const individualProductIds = await decrementOrderItemStock(tx, data.items);

    if (data.couponId && !(await reserveCouponUse(tx, data.couponId, data.customerId))) {
      throw new CouponUsageLimitError();
    }

    return { order, items: insertedItems, individualProductIds };
  });
}

export async function createOrder(data: CreateOrderInput) {
  const created = await withTransactionRetry(() => createOrderOnce(data));
  // bkz. PL-7: rezervasyonla pasife düşen bireysel ürün aramadan çıksın.
  syncProductsToIndexAfterCommit([...created.individualProductIds, ...data.items.map((item) => item.productId)]);
  return { order: created.order, items: created.items };
}

export async function setOrderCheckoutPaymentData(orderId: number, paymentRef: string, checkoutFormContent: string) {
  await db
    .update(orders)
    .set({ paymentRef, checkoutFormContent })
    .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, "pending")));
}

export async function findOrderByCheckoutIdempotencyKey(key: string) {
  const [row] = await db
    .select({
      id: orders.id,
      customerId: orders.customerId,
      orderNumber: orders.orderNumber,
      paymentStatus: orders.paymentStatus,
      checkoutRequestHash: orders.checkoutRequestHash,
      paymentRef: orders.paymentRef,
      checkoutFormContent: orders.checkoutFormContent,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .where(eq(orders.checkoutIdempotencyKey, key))
    .limit(1);
  return row ?? null;
}

// bkz. satın alma denetimi PF-3: aynı müşterinin/oturumun açık (ödemesi
// sonuçlanmamış) siparişlerinin kalemleri. Sepet, kendi rezervasyonu
// yüzünden geçici olarak "tükenmiş/pasif" görünen satırı session'dan
// SİLMEZ; sipariş kapanınca (stok geri gelince) satır yeniden satın
// alınabilir hâle gelir.
export async function findOwnPendingOrderLines(subject: { customerId?: number; orderNumbers?: string[] }) {
  const conditions = [];
  if (subject.customerId) conditions.push(eq(orders.customerId, subject.customerId));
  if (subject.orderNumbers && subject.orderNumbers.length > 0) conditions.push(inArray(orders.orderNumber, subject.orderNumbers));
  if (conditions.length === 0) return [];
  return db
    .select({ productId: orderItems.productId, variantId: orderItems.variantId })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(eq(orders.paymentStatus, "pending"), or(...conditions)));
}

// bkz. satın alma denetimi PF-3: "Bekleyen bir ödemeniz var - devam et".
// Yalnız iyzico formu hâlâ geçerli olabilecek (CHECKOUT_FORM_RESUME_WINDOW_MS)
// ve formu kaydedilmiş en yeni açık sipariş döner.
export async function findResumablePendingOrder(
  subject: { customerId?: number; orderNumbers?: string[] },
  createdAfter: Date,
  orderNumber?: string,
) {
  const conditions = [];
  if (subject.customerId) conditions.push(eq(orders.customerId, subject.customerId));
  if (subject.orderNumbers && subject.orderNumbers.length > 0) conditions.push(inArray(orders.orderNumber, subject.orderNumbers));
  if (conditions.length === 0) return null;
  const [row] = await db
    .select({
      orderNumber: orders.orderNumber,
      total: orders.total,
      createdAt: orders.createdAt,
      paymentRef: orders.paymentRef,
      checkoutFormContent: orders.checkoutFormContent,
    })
    .from(orders)
    .where(and(
      eq(orders.paymentStatus, "pending"),
      isNotNull(orders.checkoutFormContent),
      gt(orders.createdAt, createdAfter),
      or(...conditions),
      ...(orderNumber ? [eq(orders.orderNumber, orderNumber)] : []),
    ))
    .orderBy(desc(orders.createdAt))
    .limit(1);
  return row ?? null;
}

// bkz. kullanıcı isteği: "ürünü hazırlama kargolama iptal ve iade işlemleri
// satıcıda olmalı" - admin artık orders.status'u elle değiştirmiyor
// (bkz. admin-orders.repository.ts), her satıcının kendi order_items.
// vendorStatus geçişinden (vendor-orders.service.ts) sonra bu fonksiyon
// çağrılıp genel sipariş durumu satıcı durumlarının BİLEŞKESİNDEN
// (en az ilerlemiş olana göre) yeniden hesaplanır. İptal edilen kalemler
// bileşkeden hariç tutulur - tek kalemi iptal edilen bir siparişin geri
// kalanı hâlâ normal ilerleyebilmeli.
export async function recomputeOrderStatus(tx: Tx, orderId: number) {
  const items = await tx.select({ vendorStatus: orderItems.vendorStatus }).from(orderItems).where(eq(orderItems.orderId, orderId));
  const relevant = items.filter((i) => i.vendorStatus !== "cancelled" && i.vendorStatus !== "refunded");

  let nextStatus: "processing" | "shipped" | "delivered" | "cancelled";
  if (relevant.length === 0) {
    nextStatus = "cancelled";
  } else if (relevant.every((i) => i.vendorStatus === "delivered")) {
    nextStatus = "delivered";
  } else if (relevant.every((i) => i.vendorStatus === "shipped" || i.vendorStatus === "delivered")) {
    nextStatus = "shipped";
  } else {
    nextStatus = "processing";
  }

  await tx.update(orders).set({ status: nextStatus }).where(eq(orders.id, orderId));
}

export async function findOrderByPaymentRef(paymentRef: string) {
  const [row] = await db.select().from(orders).where(eq(orders.paymentRef, paymentRef)).limit(1);
  return row ?? null;
}

export async function findStalePendingOrders(olderThanMs: number, limit = 100) {
  const cutoff = new Date(Date.now() - olderThanMs);
  return db
    .select({ id: orders.id, orderNumber: orders.orderNumber, paymentRef: orders.paymentRef, createdAt: orders.createdAt })
    .from(orders)
    .where(and(eq(orders.paymentStatus, "pending"), lt(orders.createdAt, cutoff)))
    .orderBy(orders.createdAt)
    .limit(limit);
}

// bkz. satın alma denetimi PF-1 takibi (payment-postmortem.service.ts):
// son `windowMs` içinde açılıp "failed" kapanmış, iyzico formu oluşmuş
// (paymentRef dolu) ve henüz "payment.orphaned" kaydı olmayan siparişler.
// Kapanma ya callback'teki kesin FAILURE ile ya da PAYMENT_ABANDON_MS
// kuralıyla olur; ikisi de siparişin açılışından en geç birkaç saat sonradır,
// bu yüzden pencere created_at üzerinden ölçülür (ayrı failed_at kolonu yok).
export async function findRecentlyFailedOrdersForPaymentCheck(
  { minAgeMs, windowMs, limit }: { minAgeMs: number; windowMs: number; limit: number },
  now = Date.now(),
) {
  return db
    .select()
    .from(orders)
    .where(and(
      eq(orders.paymentStatus, "failed"),
      isNotNull(orders.paymentRef),
      lt(orders.createdAt, new Date(now - minAgeMs)),
      gt(orders.createdAt, new Date(now - windowMs)),
      sql`NOT EXISTS (SELECT 1 FROM ${accountingOutbox} WHERE ${accountingOutbox.orderId} = ${orders.id} AND ${accountingOutbox.eventType} = 'payment.orphaned')`,
    ))
    .orderBy(orders.createdAt)
    .limit(Math.max(1, Math.min(Math.trunc(limit), 500)));
}

// bkz. checkout-capacity.ts (güvenlik denetimi H2) - ödemesi henüz
// sonuçlanmamış (stoğu rezerve tutan) sipariş sayıları.
export async function countPendingOrdersForCustomer(customerId: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(orders)
    .where(and(eq(orders.customerId, customerId), eq(orders.paymentStatus, "pending")));
  return Number(row?.count ?? 0);
}

export async function countPendingOrdersByNumber(orderNumbers: string[]): Promise<number> {
  if (orderNumbers.length === 0) return 0;
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(orders)
    .where(and(inArray(orders.orderNumber, orderNumbers), eq(orders.paymentStatus, "pending")));
  return Number(row?.count ?? 0);
}

// Koşullu geçiş: yalnız 'pending' -> 'paid'. RETURNING ile kaç satırın
// gerçekten geçtiğini döndürür. Bu, eşzamanlı/tekrarlı callback'lerde
// (TOCTOU) satın alma event'lerinin ve satıcı bildirimlerinin YALNIZCA BİR
// KEZ üretilmesini garanti eder (bkz. checkout.service handlePaymentCallback).
export async function markOrderPaid(
  orderId: number,
  paymentId: string | undefined,
  paymentItems: Array<{ orderItemId: number; paymentTransactionId: string; paidPrice?: string }>,
  // Ödeme sepeti v2'nin kargo kalemleri (bkz. order-security.ts
  // verifyPaymentBasketTransactions); v1 siparişlerde boş.
  shippingItems: Array<{ shippingChargeId: number; paymentTransactionId: string; paidPrice?: string }> = [],
): Promise<boolean> {
  const indexedIds = await db.transaction(async (tx) => {
    const paidAt = new Date();
    const transitioned = await tx
      .update(orders)
      .set({ status: "processing", paymentStatus: "paid", paymentTransactionId: paymentId, paidAt })
      .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, "pending")))
      .returning({
        id: orders.id,
        shippingAddress: orders.shippingAddress,
        orderNumber: orders.orderNumber,
        customerId: orders.customerId,
        paymentProvider: orders.paymentProvider,
        subtotal: orders.subtotal,
        discountAmount: orders.discountAmount,
        shippingFee: orders.shippingFee,
        total: orders.total,
        couponId: orders.couponId,
        campaignId: orders.campaignId,
      });
    if (transitioned.length !== 1) return null;
    for (const item of paymentItems) {
      const updated = await tx
        .update(orderItems)
        // paidAmount: iyzico'nun bu kalem için tahsil ettiği tutar (bkz.
        // order-security.ts verifyPaymentItemTransactions); iade tavanı.
        .set({ paymentTransactionId: item.paymentTransactionId, paidAmount: item.paidPrice ?? null })
        .where(and(eq(orderItems.id, item.orderItemId), eq(orderItems.orderId, orderId)))
        .returning({ id: orderItems.id });
      if (updated.length !== 1) throw new Error("Ödeme kalemi eşleştirilemedi");
    }
    for (const charge of shippingItems) {
      const updated = await tx
        .update(orderShippingCharges)
        // Kargo kaleminin işlem kimliği ve tahsil edilen tutarı: kargo iadesi
        // (satıcının son kalemi iptal/iade olunca) bu kimlikle yapılır.
        .set({ paymentTransactionId: charge.paymentTransactionId, paidAmount: charge.paidPrice ?? null })
        .where(and(eq(orderShippingCharges.id, charge.shippingChargeId), eq(orderShippingCharges.orderId, orderId)))
        .returning({ id: orderShippingCharges.id });
      if (updated.length !== 1) throw new Error("Kargo ödeme kalemi eşleştirilemedi");
    }
    // bkz. kargo/PTT denetim raporu Faz 2 (2026-09-10): Shipment SADECE
    // burada, ödeme GERÇEKTEN onaylandıktan sonra oluşturulur - checkout'u
    // yarıda bırakan/ödemesi başarısız olan denemeler için asla oluşmaz
    // (bkz. shipment.repository.ts createShipmentsForOrder yorumu).
    const paidOrder = transitioned[0]!;
    const recipient = paidOrder.shippingAddress as {
      fullName: string; phone: string; city: string; district: string; addressLine: string; zipCode?: string;
    };
    await createShipmentsForOrder(tx, orderId, recipient);

    // Owner kuralı: üye müşteri her ödenmiş alışverişten sonra bir sonraki
    // alışverişine özel %5 kupon kazanır (savepoint içinde; hata ödemeyi bozmaz).
    await issueRewardCouponTx(tx, orderId, paidOrder.customerId);

    // bkz. muhasebe denetim raporu §8.5: tahsilat olayı pending->paid geçişiyle
    // AYNI transaction'da outbox'a yazılır - ödeme kaydı varsa olay da vardır.
    // Tekrarlı callback'te koşullu geçiş zaten false döndüğü için buraya hiç
    // gelinmez; anahtar ayrıca ON CONFLICT DO NOTHING ile korunur.
    const paidItems = await tx
      .select({
        id: orderItems.id,
        vendorId: orderItems.vendorId,
        productId: orderItems.productId,
        variantId: orderItems.variantId,
        quantity: orderItems.quantity,
        unitPrice: orderItems.unitPrice,
        total: orderItems.total,
        paidAmount: orderItems.paidAmount,
        paymentTransactionId: orderItems.paymentTransactionId,
      })
      .from(orderItems)
      .where(eq(orderItems.orderId, orderId));
    const paidShippingCharges = await tx
      .select({
        id: orderShippingCharges.id,
        vendorId: orderShippingCharges.vendorId,
        amount: orderShippingCharges.amount,
        paidAmount: orderShippingCharges.paidAmount,
        paymentTransactionId: orderShippingCharges.paymentTransactionId,
      })
      .from(orderShippingCharges)
      .where(eq(orderShippingCharges.orderId, orderId));
    await enqueueAccountingEventTx(tx, orderPaidEvent({
      orderId,
      orderNumber: paidOrder.orderNumber,
      customerId: paidOrder.customerId,
      paidAt,
      paymentProvider: paidOrder.paymentProvider,
      paymentId,
      subtotal: paidOrder.subtotal,
      discountAmount: paidOrder.discountAmount,
      shippingFee: paidOrder.shippingFee,
      total: paidOrder.total,
      couponId: paidOrder.couponId,
      campaignId: paidOrder.campaignId,
      items: paidItems,
      shippingCharges: paidShippingCharges,
    }));
    return paidItems.map((item) => item.productId);
  });
  if (indexedIds === null) return false;
  syncProductsToIndexAfterCommit(indexedIds);
  return true;
}

export async function findOrderItemsForPayment(orderId: number) {
  return db
    .select({ id: orderItems.id, productId: orderItems.productId, paymentItemRef: orderItems.paymentItemRef })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId));
}

// Ödeme sepeti v2'nin kargo kalemleri (v1 siparişlerde hiç satır yoktur).
export async function findShippingChargesForPayment(orderId: number) {
  return db
    .select({ id: orderShippingCharges.id, vendorId: orderShippingCharges.vendorId, paymentItemRef: orderShippingCharges.paymentItemRef })
    .from(orderShippingCharges)
    .where(eq(orderShippingCharges.orderId, orderId));
}

// İdempotent: webhook/callback aynı token için birden fazla kez tetiklense
// bile stok yalnızca bir kez geri yüklenir (zaten "failed" olan bir
// siparişte hiçbir şey yapılmaz).
export async function markOrderPaymentFailed(orderId: number) {
  const outcome = await db.transaction(async (tx) => {
    const transitioned = await tx
      .update(orders)
      .set({ paymentStatus: "failed", status: "cancelled" })
      .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, "pending")))
      .returning({ id: orders.id, couponId: orders.couponId });
    // Yalnız 'pending' -> 'failed'. Zaten 'paid' bir sipariş asla failed
    // yapılmaz (ve stoğu ikinci kez geri yüklenmez); zaten 'failed' ise no-op.
    if (transitioned.length !== 1) return { changed: false, reindex: [] as number[] };
    await tx.update(orderItems).set({ vendorStatus: "cancelled", cancelledAt: new Date() }).where(eq(orderItems.orderId, orderId));
    const reindex = await restoreOrderItemStock(tx, orderId);
    if (transitioned[0]!.couponId) await releaseCouponUse(tx, transitioned[0]!.couponId);
    return { changed: true, reindex };
  });
  // bkz. PL-7: yeniden satışa açılan bireysel ürün aramaya geri dönsün.
  syncProductsToIndexAfterCommit(outcome.reindex);
  return outcome.changed;
}

// Satın alma event'lerini (bkz. checkout.service.ts handlePaymentCallback)
// yayınlamak için sipariş kalemlerini kategori bilgisiyle birlikte döner.
export async function findOrderItemsWithProductInfo(orderId: number) {
  return db
    .select({
      productId: orderItems.productId,
      variantId: orderItems.variantId,
      vendorId: orderItems.vendorId,
      categoryId: products.categoryId,
      quantity: orderItems.quantity,
      packageUnits: orderItems.packageUnits,
    })
    .from(orderItems)
    .innerJoin(products, eq(orderItems.productId, products.id))
    .where(eq(orderItems.orderId, orderId));
}

// Sipariş detay ekranı (hesabim/siparisler/[orderNumber]) için kalemleri de
// döner - admin-orders.repository.ts findOrderDetail ile aynı şekil.
// bkz. satın alma denetimi PF-12: beden/renk satın alma anında
// order_items.variant_label'a yazılır (0078). O kolondan önceki kalemlerde
// null'dır; o zaman order_items.variant_id üzerinden canlı varyant
// satırına düşülür (COALESCE(snapshot, canlı etiket)).
export function variantLabelOf(size: string | null, color: string | null): string | null {
  const label = [size, color].filter((part): part is string => typeof part === "string" && part.trim().length > 0).join(" / ");
  return label || null;
}

export function resolveOrderItemVariantLabel(snapshot: string | null, size: string | null, color: string | null): string | null {
  if (typeof snapshot === "string" && snapshot.trim().length > 0) return snapshot;
  return variantLabelOf(size, color);
}

export async function findOrderItemsForDetail(orderId: number) {
  const rows = await db
    .select({
      id: orderItems.id,
      variantId: orderItems.variantId,
      variantLabelSnapshot: orderItems.variantLabel,
      variantSize: productVariants.size,
      variantColor: productVariants.color,
      productNameSnapshot: orderItems.productNameSnapshot,
      unitPrice: orderItems.unitPrice,
      quantity: orderItems.quantity,
      packageUnits: orderItems.packageUnits,
      total: orderItems.total,
      vendorStatus: orderItems.vendorStatus,
      vendorStoreName: vendors.storeName,
      productId: products.id,
      productSlug: products.slug,
      // bkz. kullanıcı isteği: "ürünlerin resimleri de olsun" (sipariş
      // onayı e-postası) - ürünün birincil görseli, yoksa e-postada nötr
      // bir ikon kutusuna düşülür (bkz. lib/mailer.ts emailProductRow).
      productImage: productImages.url,
      // bkz. kullanıcı isteği: "satıcı takip kodunu sisteme girecek hem
      // müşteri hem de admin görebilecek" - müşteri sipariş detayında
      // görebilmeli.
      trackingCarrier: orderItems.trackingCarrier,
      trackingNumber: orderItems.trackingNumber,
      shippedAt: orderItems.shippedAt,
      deliveredAt: orderItems.deliveredAt,
      categorySlug: categories.slug,
      parentCategorySlug: detailParentCategories.slug,
      // bkz. PF-9: PTT ön kabulü oluşmuş kalem müşteri tarafından iptal edilemez.
      shipmentProviderStatus: shipments.providerStatus,
      // Owner kararı (2026-12-15): PTT ile takip edilen kalemi PTT, diğerlerini
      // müşteri ("Teslim aldım") ya da N günlük otomatik onay teslim eder.
      shipmentProvider: shipments.provider,
      // PTT paketine girmemiş kalem PTT beklemez (bkz. delivery-rules.ts).
      inPttPackage: orderItems.inPttPackage,
    })
    .from(orderItems)
    .innerJoin(vendors, eq(orderItems.vendorId, vendors.id))
    .innerJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
    .leftJoin(productImages, and(eq(productImages.productId, products.id), eq(productImages.isPrimary, true)))
    .leftJoin(categories, eq(products.categoryId, categories.id))
    .leftJoin(detailParentCategories, eq(categories.parentId, detailParentCategories.id))
    .leftJoin(shipments, eq(shipments.id, orderItems.shipmentId))
    .where(eq(orderItems.orderId, orderId));
  const now = new Date();
  return rows.map(({ variantLabelSnapshot, variantSize, variantColor, categorySlug, parentCategorySlug, ...row }) => {
    // bkz. PF-10: müşteri sipariş detayında cayma (iade) hakkı ve son günü.
    const withdrawal = withdrawalEligibility({
      vendorStatus: row.vendorStatus,
      deliveredAt: row.deliveredAt,
      categorySlug,
      parentCategorySlug,
      now,
    });
    return {
      ...row,
      variantLabel: resolveOrderItemVariantLabel(variantLabelSnapshot, variantSize, variantColor),
      withdrawal: { eligible: withdrawal.eligible, reason: withdrawal.reason, deadline: withdrawal.deadline?.toISOString() ?? null },
    };
  });
}

const detailParentCategories = alias(categories, "detail_parent_categories");

type OrderRow = typeof orders.$inferSelect;

// bkz. satın alma denetimi PF-6: sipariş detayında indirim satırının
// etiketi (kupon kodu veya kampanya adı) - siparişte saklanan couponId/
// campaignId'den okunur, tutar orders.discount_amount'tur.
async function discountLabelFor(row: Pick<OrderRow, "couponId" | "campaignId" | "discountAmount">): Promise<string | null> {
  if (Number(row.discountAmount) <= 0) return null;
  if (row.couponId) {
    const [coupon] = await db.select({ code: coupons.code }).from(coupons).where(eq(coupons.id, row.couponId)).limit(1);
    return coupon ? `Kupon (${coupon.code})` : "Kupon indirimi";
  }
  if (row.campaignId) {
    const [campaign] = await db.select({ name: campaigns.name }).from(campaigns).where(eq(campaigns.id, row.campaignId)).limit(1);
    return campaign ? `Kampanya (${campaign.name})` : "Kampanya indirimi";
  }
  return "İndirim";
}

// bkz. güvenlik denetimi L2 / satın alma denetimi PF-2, PF-11: müşteriye ve
// erişim bağlantısı sahibine dönen sipariş, tüm `orders` satırı yerine açık
// bir alan listesidir. paymentRef, iyzico form içeriği, idempotency
// anahtarı/özeti ve sözleşme snapshot'ı (satıcı TCKN/adresi içerir) dönmez.
async function toCustomerOrderView(row: OrderRow) {
  const [detailItems, discountLabel] = await Promise.all([findOrderItemsForDetail(row.id), discountLabelFor(row)]);
  const items = detailItems.map(({ shipmentProviderStatus, shipmentProvider, inPttPackage, ...item }) => ({
    ...item,
    // bkz. PF-9: kargoya verilmeden önce müşteri iptali.
    customerCancellable: isCustomerCancellable({
      paymentStatus: row.paymentStatus,
      vendorStatus: item.vendorStatus,
      shipmentProviderStatus,
    }),
    // Owner kararı (2026-12-15): "Teslim aldım" onayı ve otomatik teslim tarihi.
    // PTT ön kaydı kabul edilmeden başka kargoyla gönderilen kalem diğer
    // kargolar gibi teslim edilir (bkz. delivery-rules.ts isPttTrackedShipment).
    deliveryMode: deliveryModeOf(shipmentProvider, shipmentProviderStatus, item.trackingCarrier, inPttPackage),
    deliveryConfirmable: isCustomerDeliveryConfirmable({
      paymentStatus: row.paymentStatus,
      vendorStatus: item.vendorStatus,
      shipmentProvider,
      shipmentProviderStatus,
      trackingCarrier: item.trackingCarrier,
      inPttPackage,
    }),
    autoDeliveryAt: row.paymentStatus === "paid"
      ? autoDeliveryDueAt({
        vendorStatus: item.vendorStatus,
        shippedAt: item.shippedAt,
        pttTracked: isPttTrackedShipment(shipmentProvider, shipmentProviderStatus, item.trackingCarrier, inPttPackage),
        days: env.DELIVERY_AUTO_CONFIRM_DAYS,
      })?.toISOString() ?? null
      : null,
  }));
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    paymentStatus: row.paymentStatus,
    paymentProvider: row.paymentProvider,
    subtotal: row.subtotal,
    discountAmount: row.discountAmount,
    discountLabel,
    shippingFee: row.shippingFee,
    total: row.total,
    shippingAddress: row.shippingAddress,
    orderNote: row.orderNote,
    createdAt: row.createdAt,
    paidAt: row.paidAt,
    contractAcceptedAt: row.contractAcceptedAt,
    // Owner kuralı: bu siparişin kazandırdığı %5 ödül kuponu (yalnız üyeler).
    rewardCoupon: row.paymentStatus === "paid" ? await findRewardCouponForOrder(row.id) : null,
    items,
  };
}

export async function findOrderByNumber(orderNumber: string, customerId: number) {
  const [row] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.orderNumber, orderNumber), eq(orders.customerId, customerId)))
    .limit(1);
  if (!row) return null;
  return toCustomerOrderView(row);
}

// Misafir sipariş onay ekranı (siparis-sonucu) için - oturum açmamış bir
// ziyaretçinin hesabı olmadığından customerId ile eşleştirme yapılamaz.
// Sipariş numarası (`GS${timestamp}${random}`) tahmin edilemeyecek kadar
// rastgele olduğu için tek başına yeterli bir erişim anahtarı sayılır -
// eski sitenin order-success.php'sindeki aynı varsayım.
export async function findOrderByNumberAndEmail(orderNumber: string, email: string) {
  const [row] = await db
    .select({ order: orders })
    .from(orders)
    .innerJoin(customers, eq(orders.customerId, customers.id))
    .where(and(eq(orders.orderNumber, orderNumber), sql`lower(${customers.email}) = ${email.trim().toLowerCase()}`))
    .limit(1);
  if (!row) return null;
  return toCustomerOrderView(row.order);
}

// Route bu sorguyu yalniz order-access-token dogrulandiktan sonra cagirir.
// Repository katmani HTTP query/token bilgisi bilmedigi icin yetki kontrolu
// checkout.routes.ts'de, veri getirme burada tutulur.
export async function findOrderByNumberForSignedAccess(orderNumber: string) {
  const [row] = await db.select().from(orders).where(eq(orders.orderNumber, orderNumber)).limit(1);
  if (!row) return null;
  return toCustomerOrderView(row);
}

// gulumsalim.com'daki account.php'nin sipariş geçmişi listesinin karşılığı
// - müşteri başına sipariş sayısı sınırlı olduğundan (binlerce değil) keyset
// pagination yerine basit bir DESC liste yeterli.
const ORDER_PREVIEW_IMAGE_LIMIT = 4;

export async function findOrdersByCustomer(customerId: number) {
  const rows = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      total: orders.total,
      createdAt: orders.createdAt,
      itemCount: sql<number>`COUNT(${orderItems.id})`.mapWith(Number),
    })
    .from(orders)
    .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(eq(orders.customerId, customerId))
    .groupBy(orders.id)
    .orderBy(desc(orders.createdAt));

  if (rows.length === 0) return [];

  // bkz. kullanıcı isteği: "hesabım sayfasındaki tasarım ... siparişler
  // çok kötü" - liste ekranında her sipariş kartında birkaç ürün küçük
  // resmi gösterilir. GROUP BY'lı özet sorgusuna image eklemek karmaşık
  // bir array_agg alt sorgusu gerektireceğinden, görselleri AYRI (ama tek)
  // bir sorguyla çekip JS tarafında sipariş başına ilk birkaçına indirgemek
  // daha basit ve doğruluğu kolay denetlenebilir.
  const orderIds = rows.map((r) => r.id);
  const imageRows = await db
    .select({ orderId: orderItems.orderId, url: productImages.url })
    .from(orderItems)
    .innerJoin(productImages, and(eq(productImages.productId, orderItems.productId), eq(productImages.isPrimary, true)))
    .where(inArray(orderItems.orderId, orderIds));

  const imagesByOrder = new Map<number, string[]>();
  for (const { orderId, url } of imageRows) {
    const list = imagesByOrder.get(orderId) ?? [];
    if (list.length < ORDER_PREVIEW_IMAGE_LIMIT && !list.includes(url)) list.push(url);
    imagesByOrder.set(orderId, list);
  }

  return rows.map((r) => ({ ...r, previewImages: imagesByOrder.get(r.id) ?? [] }));
}
