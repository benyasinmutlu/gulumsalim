import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { campaignScopeEnum, campaignTypeEnum, couponTypeEnum, orderRefundStatusEnum, orderStatusEnum, paymentStatusEnum, shipmentDirectionEnum, shipmentStatusEnum } from "./enums";
import { customers } from "./customers";
import { products, productVariants } from "./catalog";
import { vendorPayouts, vendors } from "./vendors";

// bkz. kullanıcı isteği: "kupon kodu... admin panelde kontrol edebilelim" -
// admin oluşturur/düzenler (bkz. admin-coupons.routes.ts), müşteri sepette/
// ödemede kodu girer (bkz. coupon.service.ts). Sahte/uydurma bir indirim
// yerine gerçek doğrulama (aktif mi, süresi mi, kullanım limiti mi) yapılır.
export const coupons = pgTable("coupons", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  code: text("code").notNull().unique(),
  type: couponTypeEnum("type").notNull(),
  // type='percent' ise 0-100 arası yüzde, type='fixed' ise TL tutarı.
  value: numeric("value", { precision: 10, scale: 2 }).notNull(),
  minOrderAmount: numeric("min_order_amount", { precision: 10, scale: 2 }),
  maxUsesTotal: integer("max_uses_total"),
  maxUsesPerCustomer: integer("max_uses_per_customer").notNull().default(1),
  usedCount: integer("used_count").notNull().default(0),
  startsAt: timestamp("starts_at", { withTimezone: true, precision: 3 }),
  endsAt: timestamp("ends_at", { withTimezone: true, precision: 3 }),
  isActive: boolean("is_active").notNull().default(true),
  // Anasayfadaki "İlk Alışverişine Özel İndirim" kartının hangi kuponu
  // göstereceğini admin seçer - birden fazla aktif kupon olabilir, kartta
  // hepsini listelemek yerine admin'in öne çıkardığı TEK kupon gösterilir.
  isFeatured: boolean("is_featured").notNull().default(false),
  // Kişiye özel kupon (ör. alışveriş sonrası %5 ödül kuponu): doluysa
  // yalnız bu müşteri kullanabilir. Admin kuponlarında null.
  customerId: bigint("customer_id", { mode: "number" }).references(() => customers.id),
  // Ödül kuponunu doğuran sipariş. UNIQUE: aynı sipariş için ikinci ödül
  // kuponu üretilemez (ödeme geçişi tekrarlansa bile). Kaynak sipariş
  // tamamen iptal/iade olursa kupon kullanılamaz.
  sourceOrderId: bigint("source_order_id", { mode: "number" }).references((): AnyPgColumn => orders.id),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  sourceOrderUnique: uniqueIndex("uniq_coupons_source_order").on(table.sourceOrderId),
  customerIdx: index("idx_coupons_customer").on(table.customerId),
  valueCheck: check("coupon_value_check", sql`(${table.type} = 'percent' AND ${table.value} > 0 AND ${table.value} <= 100) OR (${table.type} = 'fixed' AND ${table.value} > 0)`),
  minimumCheck: check("coupon_minimum_check", sql`${table.minOrderAmount} IS NULL OR ${table.minOrderAmount} > 0`),
  usageCheck: check("coupon_usage_check", sql`${table.maxUsesPerCustomer} > 0 AND ${table.usedCount} >= 0 AND (${table.maxUsesTotal} IS NULL OR (${table.maxUsesTotal} > 0 AND ${table.usedCount} <= ${table.maxUsesTotal}))`),
  dateCheck: check("coupon_date_check", sql`${table.startsAt} IS NULL OR ${table.endsAt} IS NULL OR ${table.endsAt} > ${table.startsAt}`),
}));

export const campaigns = pgTable("campaigns", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  name: text("name").notNull(),
  type: campaignTypeEnum("type").notNull(),
  scope: campaignScopeEnum("scope").notNull().default("all"),
  scopeId: bigint("scope_id", { mode: "number" }),
  value: numeric("value", { precision: 10, scale: 2 }).notNull().default("0.00"),
  minOrderAmount: numeric("min_order_amount", { precision: 10, scale: 2 }),
  startsAt: timestamp("starts_at", { withTimezone: true, precision: 3 }),
  endsAt: timestamp("ends_at", { withTimezone: true, precision: 3 }),
  isActive: boolean("is_active").notNull().default(true),
  // Kampanya indirimini kim karşılar: mağazayla anlaşmalı kampanyalarda
  // satıcı (varsayılan) - satıcının brüt hakedişi indirimli tutar olur;
  // platform kampanyasında indirim komisyon hesabını etkilemez.
  fundedBy: text("funded_by").notNull().default("vendor"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  activeIdx: index("idx_campaigns_active").on(table.isActive, table.endsAt),
  fundedByCheck: check("campaign_funded_by_check", sql`${table.fundedBy} IN ('vendor', 'platform')`),
  scopeTargetCheck: check("campaign_scope_target_check", sql`(${table.scope} = 'all' AND ${table.scopeId} IS NULL) OR (${table.scope} <> 'all' AND ${table.scopeId} IS NOT NULL)`),
  valueCheck: check("campaign_value_check", sql`(${table.type} = 'percent' AND ${table.value} > 0 AND ${table.value} <= 100) OR (${table.type} = 'free_shipping' AND ${table.value} = 0)`),
  dateCheck: check("campaign_date_check", sql`${table.startsAt} IS NULL OR ${table.endsAt} IS NULL OR ${table.endsAt} > ${table.startsAt}`),
  minimumCheck: check("campaign_minimum_check", sql`${table.minOrderAmount} IS NULL OR ${table.minOrderAmount} > 0`),
}));

export const orders = pgTable("orders", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  customerId: bigint("customer_id", { mode: "number" }).notNull().references(() => customers.id),
  orderNumber: text("order_number").notNull().unique(),
  status: orderStatusEnum("status").notNull().default("pending"),
  paymentStatus: paymentStatusEnum("payment_status").notNull().default("pending"),
  paymentProvider: text("payment_provider").notNull().default("iyzico"),
  paymentRef: text("payment_ref"),
  // Tarayıcının tek bir ödeme denemesi boyunca sabit tuttuğu anahtar. Ağ
  // yanıtı kaybolsa veya butona iki kez basılsa da ikinci sipariş/stok
  // rezervasyonu oluşmaz. Form içeriği de başarılı ilk cevabı tekrar
  // döndürebilmek için saklanır.
  checkoutIdempotencyKey: text("checkout_idempotency_key"),
  checkoutRequestHash: text("checkout_request_hash"),
  checkoutFormContent: text("checkout_form_content"),
  // iyzico'nun checkoutForm.retrieve yanitindaki paymentId - refund/iade
  // API'si (refundV2.create) bir odemeyi geri almak icin token'i degil bu
  // ID'yi ister (bkz. iyzico.client.ts refundPayment). Odeme basarili
  // oldugunda markOrderPaid ile birlikte yazilir.
  paymentTransactionId: text("payment_transaction_id"),
  subtotal: numeric("subtotal", { precision: 10, scale: 2 }).notNull(),
  shippingFee: numeric("shipping_fee", { precision: 10, scale: 2 }).notNull(),
  // Bu siparişte kullanılan kupon (varsa) - satıcı/admin denetimi için
  // sipariş üzerinde kalıcı bir kayıt. discountAmount, kuponun o anki
  // subtotal'a göre HESAPLANMIŞ TL karşılığı (kupon sonradan silinse/
  // değişse bile bu sipariş için sabit kalır - product_name_snapshot ile
  // aynı "donmuş kopya" mantığı).
  couponId: bigint("coupon_id", { mode: "number" }).references(() => coupons.id),
  campaignId: bigint("campaign_id", { mode: "number" }).references(() => campaigns.id),
  discountAmount: numeric("discount_amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
  total: numeric("total", { precision: 10, scale: 2 }).notNull(),
  billingAddress: jsonb("billing_address"),
  shippingAddress: jsonb("shipping_address").notNull(),
  orderNote: text("order_note"),
  // Mesafeli Satış Sözleşmesi + Ön Bilgilendirme Formu'nun, ödeme
  // öncesi müşteriye gösterilen HALİYLE donmuş kopyası - product_name_
  // snapshot ile aynı mantık (satıcı adı/adresi/fiyat sonradan değişse
  // bile bu sipariş için o anki hukuki kayıt sabit kalır). checkout.service.ts
  // startCheckout()'ta iyzico çağrısından ÖNCE, aynı transaction'da yazılır.
  contractAcceptedAt: timestamp("contract_accepted_at", { withTimezone: true, precision: 3 }),
  contractSnapshot: text("contract_snapshot"),
  // bkz. satın alma denetimi PF-8 (kalıcı veri saklayıcısı): ALICIYA verilen
  // kopya - aynı an, aynı içerik; yalnız bireysel satıcının TCKN'si maskeli
  // ve ev adresi yerine il/ilçe (owner varsayılanı). E-postayla gönderilir ve
  // "Sözleşmeyi görüntüle" sayfasında gösterilir. Tam metin contract_snapshot'ta.
  contractBuyerCopy: text("contract_buyer_copy"),
  // bkz. satın alma denetimi PF-8: sözleşme kabulünün delili - kabulü yapan
  // isteğin IP'si (Fastify request.ip; nginx arkasında trustProxy loopback)
  // ve User-Agent'ı (en fazla 512 karakter). Müşteriye dönen sipariş
  // görünümüne (toCustomerOrderView) KONMAZ. 0078 öncesi siparişlerde null.
  contractAcceptedIp: text("contract_accepted_ip"),
  contractAcceptedUserAgent: text("contract_accepted_user_agent"),
  // bkz. muhasebe denetim raporu H6: e-Arşiv "ödeme tarihi" ve cayma süresi
  // için ödemenin kesinleştiği an. markOrderPaid pending->paid geçişinde
  // yazılır; bu kolondan önceki siparişlerde null (backfill: createdAt değil,
  // iyzico raporu esas alınmalı).
  paidAt: timestamp("paid_at", { withTimezone: true, precision: 3 }),
  // iyzico sepet biçimi (bkz. orders/payment-basket.ts). 1 = eski: kalemler
  // indirimsiz satır toplamıyla, price = ara toplam; kargo ve indirim yalnız
  // paidPrice farkında (iyzico kalemlere oransal yayar). 2 = kalemler net
  // tutarla + satıcı başına ayrı kargo kalemi (order_shipping_charges),
  // price = paidPrice = toplam. Ödeme doğrulaması ve iade bu değere göre
  // yapılır; 0101 öncesi (ve hâlâ bekleyen) siparişler 1 kalır.
  paymentBasketVersion: integer("payment_basket_version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  customerIdx: index("idx_orders_customer").on(table.customerId, table.createdAt),
  paymentRefUnique: uniqueIndex("uniq_orders_payment_ref").on(table.paymentRef),
  checkoutIdempotencyKeyUnique: uniqueIndex("uniq_orders_checkout_idempotency_key").on(table.checkoutIdempotencyKey),
  moneyCheck: check("order_money_check", sql`${table.subtotal} >= 0 AND ${table.shippingFee} >= 0 AND ${table.discountAmount} >= 0 AND ${table.discountAmount} <= ${table.subtotal} AND ${table.total} = ${table.subtotal} - ${table.discountAmount} + ${table.shippingFee}`),
  basketVersionCheck: check("order_payment_basket_version_check", sql`${table.paymentBasketVersion} IN (1, 2)`),
}));

// Bir müşterinin bir kuponu kaç kez kullandığını (maxUsesPerCustomer
// kontrolü için) ve hangi siparişte kullanıldığını izler.
export const couponRedemptions = pgTable("coupon_redemptions", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  couponId: bigint("coupon_id", { mode: "number" }).notNull().references(() => coupons.id),
  customerId: bigint("customer_id", { mode: "number" }).notNull().references(() => customers.id),
  orderId: bigint("order_id", { mode: "number" }).references(() => orders.id),
  redeemedAt: timestamp("redeemed_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  couponCustomerIdx: index("idx_coupon_redemptions_coupon_customer").on(table.couponId, table.customerId),
  orderUnique: uniqueIndex("uniq_coupon_redemptions_order").on(table.orderId),
}));

// bkz. kargo/PTT denetim raporu Faz 2 (2026-09-10): "Order 1 → N Shipment,
// Shipment 1 → N OrderItem" - bir siparişte her DİSTİNCT satıcı için bir
// Shipment satırı (markOrderPaid() ödeme onaylanınca aynı transaction'da
// oluşturur, bkz. shipment.repository.ts createShipmentsForOrder). PTT/
// taşıyıcı API'si HENÜZ YOK - bu tablo sadece mevcut multi-vendor sipariş
// yapısının üzerine gerçek bir operasyon katmanı ekliyor, hiçbir dış API
// çağrısı içermiyor.
export const shipments = pgTable("shipments", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderId: bigint("order_id", { mode: "number" }).notNull().references(() => orders.id),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  status: shipmentStatusEnum("status").notNull().default("created"),
  direction: shipmentDirectionEnum("direction").notNull().default("outbound"),
  // Taşıyıcı adı - order_items.trackingCarrier ile AYNI desen: serbest
  // metin, PTT'ye özel enum/sabit DEĞİL (bkz. orders-table.tsx
  // CARRIER_OPTIONS - satıcı zaten "PTT Kargo" dahil bir öneri listesinden
  // seçip istediğini elle de yazabiliyor, backend hiçbirini zorlamıyor).
  carrierName: text("carrier_name"),
  trackingNumber: text("tracking_number"),
  // PTT gibi dış taşıyıcıların kayıt yaşam döngüsü, iç fulfillment
  // status'undan ayrıdır. registration_pending, dış çağrının sonucunun ağ
  // hatası yüzünden bilinmediği durumdur; tekrar POST etmeden önce referansla
  // sorgulanır ve çift barkod oluşması engellenir.
  provider: text("provider"),
  providerStatus: text("provider_status").notNull().default("not_registered"),
  providerReference: text("provider_reference"),
  providerFileName: text("provider_file_name"),
  providerLastError: text("provider_last_error"),
  providerAttemptCount: integer("provider_attempt_count").notNull().default(0),
  providerRegisteredAt: timestamp("provider_registered_at", { withTimezone: true, precision: 3 }),
  providerLastCheckedAt: timestamp("provider_last_checked_at", { withTimezone: true, precision: 3 }),
  providerEvents: jsonb("provider_events").notNull().default([]),
  shippedAt: timestamp("shipped_at", { withTimezone: true, precision: 3 }),
  deliveredAt: timestamp("delivered_at", { withTimezone: true, precision: 3 }),
  // Takılan PTT gönderisi (N gün teslim yok ya da takip hatası) satıcıya bir
  // kez bildirildiğinde yazılır (bkz. delivery-confirmation.ts).
  attentionNotifiedAt: timestamp("attention_notified_at", { withTimezone: true, precision: 3 }),
  // Gönderen (satıcı) anlık görüntüsü - shipment oluşturulduğu anda
  // vendors.shipping* alanlarından kopyalanır (bkz. vendors.ts Faz 1
  // yorumu). Nullable: satıcı henüz kargo gönderim profilini doldurmamış
  // olabilir - bu, shipment oluşturmayı ASLA engellemez (best-effort kopya).
  // Satıcı adresini sonradan değiştirirse geçmiş shipment etkilenmez.
  senderName: text("sender_name"),
  senderPhone: text("sender_phone"),
  senderCity: text("sender_city"),
  senderDistrict: text("sender_district"),
  senderAddressLine: text("sender_address_line"),
  // Alıcı (müşteri) anlık görüntüsü - orders.shippingAddress'ten kopyalanır.
  // orders.shippingAddress zaten değişmez bir snapshot (checkout sonrası
  // hiçbir route güncellemiyor) - bu kopya veri bütünlüğü riski taşımaz,
  // sadece ileride taşıyıcı API'sine gönderilecek veriyi shipment üzerinde
  // yapılandırılmış (ham jsonb değil) tutar. NOT NULL: checkout adres
  // olmadan tamamlanamıyor, bu yüzden her zaman mevcuttur.
  recipientName: text("recipient_name").notNull(),
  recipientPhone: text("recipient_phone").notNull(),
  recipientCity: text("recipient_city").notNull(),
  recipientDistrict: text("recipient_district").notNull(),
  recipientAddressLine: text("recipient_address_line").notNull(),
  recipientZipCode: text("recipient_zip_code"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  orderIdx: index("idx_shipments_order").on(table.orderId),
  vendorIdx: index("idx_shipments_vendor").on(table.vendorId, table.status),
  trackingNumberIdx: index("idx_shipments_tracking_number").on(table.trackingNumber),
  providerReferenceUnique: uniqueIndex("uniq_shipments_provider_reference").on(table.providerReference),
  providerPollIdx: index("idx_shipments_provider_poll").on(table.provider, table.providerStatus, table.providerLastCheckedAt),
  providerStatusCheck: check("shipment_provider_status_check", sql`${table.providerStatus} IN ('not_registered', 'registering', 'registration_pending', 'registered', 'registration_failed', 'tracking', 'delivered', 'cancelled')`),
  // Defense-in-depth idempotency: markOrderPaid() zaten pending->paid
  // geçişiyle tek seferlik çalışmayı garanti ediyor (bkz. order.repository.ts),
  // ama bu kısıt aynı (order, vendor) için ikinci bir shipment satırının
  // HİÇBİR koşulda (bug, elle tekrar çağırma vb.) oluşamamasını DB
  // seviyesinde de garanti eder.
  orderVendorUnique: uniqueIndex("uniq_shipments_order_vendor").on(table.orderId, table.vendorId),
}));

// Bir sipariş birden fazla satıcıya yayılabilir; her satır tek bir
// satıcının ürününü ve o satıcıya özel karşılama (fulfillment) durumunu
// taşır. `orders.status` genel sipariş durumu, `order_items.vendorStatus`
// satıcının kendi kargolama/teslim durumu — ikisi kasıtlı olarak ayrı.
export const orderItems = pgTable("order_items", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderId: bigint("order_id", { mode: "number" }).notNull().references(() => orders.id),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  productId: bigint("product_id", { mode: "number" }).notNull().references(() => products.id),
  // iyzico basket item kimligi ve provider transaction kimligi. Birincisi
  // checkout baslatmadan once UUID olarak uretilir; ikincisi basarili CF
  // Retrieve sonucundan yazilir ve parcali iade bu deger uzerinden yapilir.
  paymentItemRef: text("payment_item_ref"),
  paymentTransactionId: text("payment_transaction_id"),
  variantId: bigint("variant_id", { mode: "number" }).references(() => productVariants.id),
  productNameSnapshot: text("product_name_snapshot").notNull(),
  // bkz. satın alma denetimi PF-12: satın alma anındaki beden/renk etiketi
  // ("M / Siyah") - product_name_snapshot ile aynı donmuş kopya mantığı.
  // Okuyan yerler COALESCE(variant_label, canlı varyant) kullanır: 0078
  // öncesi kalemlerde null kalır ve canlı varyant satırına düşülür.
  variantLabel: text("variant_label"),
  unitPrice: numeric("unit_price", { precision: 10, scale: 2 }).notNull(),
  quantity: integer("quantity").notNull(),
  packageUnits: integer("package_units").notNull().default(1),
  total: numeric("total", { precision: 10, scale: 2 }).notNull(),
  // Kazanan kampanyanın bu kaleme düşen payı (satın alma anında donmuş).
  // Satıcı finansmanlı kampanyada hakediş brütü total - campaign_discount
  // olur; kupon (platform finansmanlı) burada YOKTUR. 0079 öncesi kalemlerde 0.
  campaignDiscount: numeric("campaign_discount", { precision: 10, scale: 2 }).notNull().default("0.00"),
  // Platform finansmanlı indirimin (kupon ya da platform kampanyası) bu
  // kaleme düşen payı - satın alma anında tam kuruşta dağıtılır (en büyük
  // kalan). Hakedişi ve satıcı cezalarını ETKİLEMEZ; yalnız müşterinin bu
  // kalem için ödediği net tutarı (total - campaign_discount -
  // platform_discount) belirler. Ödeme sepeti v2'de kalem iyzico'ya bu net
  // tutarla gider. 0101 öncesi kalemlerde 0.
  platformDiscount: numeric("platform_discount", { precision: 10, scale: 2 }).notNull().default("0.00"),
  // Sipariş anında donmuş platform komisyon oranı (yüzde, bkz. commission.ts
  // resolveCommissionRate). Teslimde hakediş bu oranla hesaplanır; satıcı
  // ürünü sonradan daha düşük oranlı bir kategoriye taşısa da değişmez.
  // 0090 öncesi kalemlerde null kalır ve teslim anındaki oran kullanılır.
  commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }),
  vendorStatus: orderStatusEnum("vendor_status").notNull().default("pending"),
  // Kargo bilgisi satici tarafindan girilir (urunu satici kargoluyor) -
  // hem musteri hem admin gorebilir. "shipped" durumuna gecerken zorunlu
  // (bkz. vendor-orders.service.ts transitionOrderItemStatus).
  trackingCarrier: text("tracking_carrier"),
  trackingNumber: text("tracking_number"),
  shippedAt: timestamp("shipped_at", { withTimezone: true, precision: 3 }),
  // bkz. kargo/PTT denetim raporu Faz 2 (2026-09-10): bu kalemin ait olduğu
  // Shipment. Nullable: eski (Faz 2 öncesi) siparişlerde hiç dolmaz, geriye
  // dönük backfill YAPILMADI (bkz. shipment.repository.ts yorumu) - yeni
  // shipment modeli sadece yeni siparişlerle devreye girer. trackingCarrier/
  // trackingNumber/shippedAt alanları YUKARIDA hâlâ duruyor ve satıcı paneli
  // hâlâ bunları kullanıyor (geriye dönük uyumluluk) - shipmentId dolduğunda
  // bu ikisi best-effort senkronize tutulur (bkz. vendor-orders.service.ts),
  // birbirinin YERİNE GEÇMEZ.
  shipmentId: bigint("shipment_id", { mode: "number" }).references(() => shipments.id),
  // bkz. muhasebe denetim raporu B4/H5: iyzico'nun doğrulanmış CF Retrieve
  // itemTransactions[].paidPrice değeri - bu kalem için müşteriden GERÇEKTEN
  // tahsil edilen tutar (sipariş geneli indirim düşülmüş, kargo payı eklenmiş
  // olabilir). Kalem bazlı iade bu tutarı aşamaz. Eski siparişlerde ve
  // sağlayıcı değeri okunamadığında null (iade mevcut davranışa döner).
  paidAmount: numeric("paid_amount", { precision: 10, scale: 2 }),
  // Kalemin teslim edildiği / iptal edildiği an (e-Arşiv ve cayma süresi).
  deliveredAt: timestamp("delivered_at", { withTimezone: true, precision: 3 }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true, precision: 3 }),
  // Kalem, gönderinin PTT kaydına (paketine) dahil mi: satıcı kayıt sırasında
  // seçer (varsayılan: hazırlanmayı bekleyen tüm kalemler). PTT teslimi yalnız
  // bu kalemleri kargoya verildi/teslim edildi yapar (bkz. 0102).
  inPttPackage: boolean("in_ptt_package").notNull().default(false),
}, (table) => ({
  vendorIdx: index("idx_order_items_vendor").on(table.vendorId, table.vendorStatus),
  orderIdx: index("idx_order_items_order").on(table.orderId),
  shipmentIdx: index("idx_order_items_shipment").on(table.shipmentId),
  paymentItemRefUnique: uniqueIndex("uniq_order_items_payment_item_ref").on(table.paymentItemRef),
  packageUnitsCheck: check("order_item_package_units_check", sql`${table.packageUnits} BETWEEN 1 AND 100`),
  moneyCheck: check("order_item_money_check", sql`${table.quantity} > 0 AND ${table.unitPrice} >= 0 AND ${table.total} = ${table.unitPrice} * ${table.quantity}`),
  platformDiscountCheck: check("order_item_platform_discount_check", sql`${table.platformDiscount} >= 0`),
}));

// Ödeme sepeti v2 (bkz. orders/payment-basket.ts): siparişte kargo ücreti
// alınan her satıcı için iyzico'ya ayrı bir kargo sepet kalemi gider ve
// burada saklanır. Kargo ücreti platformundur (tek PTT sözleşmesi), satıcı
// hakedişine girmez. Mesafeli Sözleşmeler Yönetmeliği md.15: cayma/iptalde
// teslim masrafı da iade edilir - bir satıcının siparişteki SON canlı kalemi
// iptal/iade olunca o satıcının kargo ücreti iade borcu açılır
// (refund_status pending) ve kalem iadeleriyle aynı akışla (iyzico kalem
// iadesi, belirsiz sonuçta elle kontrol) iade edilir.
export const SHIPPING_REFUND_STATUSES = ["none", "pending", "refunding", "refunded"] as const;
export const orderShippingCharges = pgTable("order_shipping_charges", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderId: bigint("order_id", { mode: "number" }).notNull().references(() => orders.id),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  // Müşteriden bu satıcı için alınan kargo ücreti (sözleşmedeki tutar).
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  // iyzico basket item id (kargo-<siparişNo>-<satıcıId>) ve başarılı CF
  // Retrieve sonucundaki kalem işlem kimliği/tahsil edilen tutar.
  paymentItemRef: text("payment_item_ref").notNull(),
  paymentTransactionId: text("payment_transaction_id"),
  paidAmount: numeric("paid_amount", { precision: 10, scale: 2 }),
  // none: iade borcu yok | pending: satıcının son kalemi iptal/iade oldu,
  // para iadesi bekliyor | refunding: iyzico'ya istek gitti (sonuç belirsizse
  // admin iyzico panelinden kontrol eder) | refunded: iade tamamlandı.
  refundStatus: text("refund_status").notNull().default("none"),
  refundRequestedAt: timestamp("refund_requested_at", { withTimezone: true, precision: 3 }),
  // "refunding" sırasında İSTENEN, "refunded" olunca sağlayıcı yanıtıyla
  // doğrulanmış tutar; providerRefundRef isteğin conversationId'si.
  refundedAmount: numeric("refunded_amount", { precision: 10, scale: 2 }),
  providerRefundRef: text("provider_refund_ref"),
  refundedAt: timestamp("refunded_at", { withTimezone: true, precision: 3 }),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  orderVendorUnique: uniqueIndex("uniq_order_shipping_charges_order_vendor").on(table.orderId, table.vendorId),
  paymentItemRefUnique: uniqueIndex("uniq_order_shipping_charges_payment_item_ref").on(table.paymentItemRef),
  refundQueueIdx: index("idx_order_shipping_charges_refund_queue")
    .on(table.refundStatus, table.refundRequestedAt)
    .where(sql`${table.refundStatus} IN ('pending', 'refunding')`),
  amountCheck: check("order_shipping_charge_amount_check", sql`${table.amount} > 0 AND (${table.paidAmount} IS NULL OR ${table.paidAmount} >= 0) AND (${table.refundedAmount} IS NULL OR ${table.refundedAmount} > 0)`),
  refundStatusCheck: check("order_shipping_charge_refund_status_check", sql`${table.refundStatus} IN ('none', 'pending', 'refunding', 'refunded')`),
}));

// Müşterinin bir sipariş kalemi için iade talebi - bkz. kullanıcı isteği:
// müşteri sebep+fotoğraf ile talep açar, satıcı onaylar/reddeder, onaylanırsa
// müşteri ürünü kargolayıp takip kodunu girer, satıcı fiziksel teslim aldığını
// işaretler, en son admin gerçek parasal iadeyi (iyzico refund) yapar. Bu
// beş aşama orderRefundStatusEnum + aşağıdaki zaman damgalarıyla izlenir.
export const orderRefunds = pgTable("order_refunds", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderItemId: bigint("order_item_id", { mode: "number" }).notNull().references(() => orderItems.id),
  customerId: bigint("customer_id", { mode: "number" }).notNull().references(() => customers.id),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  reason: text("reason").notNull(),
  // Müşterinin iade talebiyle birlikte yüklediği ürün fotoğrafları (URL
  // listesi) - satıcının kararını (hasarlı/yanlış ürün vb.) fotoğrafsız
  // sadece yazıyla vermesini önler.
  photos: jsonb("photos").notNull().default([]),
  status: orderRefundStatusEnum("status").notNull().default("pending"),
  vendorNote: text("vendor_note"),
  adminNote: text("admin_note"),
  // Müşteri, satıcı onayından sonra ürünü kendi kargoluyor - takip kodunu
  // kendisi girer (bkz. kullanıcı isteği: "iade ederken müşteri kargolayacağı
  // için müşteri takip numarasını girecek").
  returnTrackingCarrier: text("return_tracking_carrier"),
  returnTrackingNumber: text("return_tracking_number"),
  returnShippedAt: timestamp("return_shipped_at", { withTimezone: true, precision: 3 }),
  requestedAt: timestamp("requested_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  // Satıcının onay/red kararını verdiği an.
  processedAt: timestamp("processed_at", { withTimezone: true, precision: 3 }),
  // Satıcının ürünü fiziksel olarak elinde tuttuğunu işaretlediği an -
  // admin'in parasal iadeyi yapması için ön koşul (bkz. kullanıcı isteği:
  // "ürün satıcıya teslim edildiğinden emin olduğumuzda müşteriye parasını
  // iade edeceğiz").
  receivedByVendorAt: timestamp("received_by_vendor_at", { withTimezone: true, precision: 3 }),
  // Admin'in iyzico üzerinden gerçek parasal iadeyi tamamladığı an.
  refundedAt: timestamp("refunded_at", { withTimezone: true, precision: 3 }),
  // bkz. muhasebe denetim raporu B3/B4. source: customer = müşterinin iade
  // talebi; vendor_cancel = satıcının ÖDENMİŞ bir kalemi iptal etmesiyle
  // doğan iade yükümlülüğü (iade kargosu yok, doğrudan admin para iadesi
  // kuyruğuna "item_received" olarak düşer); admin = ileride admin kaynaklı
  // iadeler için ayrıldı; customer_cancel = müşterinin kargodan önce ödenmiş
  // kalemi iptal etmesi (bkz. PF-9, vendor_cancel ile aynı akış).
  source: text("source").notNull().default("customer"),
  // "refunding" sırasında iyzico'ya İSTENEN tutar ve bu isteğe ait
  // conversationId; "refunded" olunca imzalı sağlayıcı yanıtıyla doğrulanmış
  // değerler. Yeniden açılan (item_received) taleplerde temizlenir. Raporlar
  // bu kolonları yalnız status='refunded' satırlarda iade tutarı saymalıdır.
  refundedAmount: numeric("refunded_amount", { precision: 10, scale: 2 }),
  providerRefundRef: text("provider_refund_ref"),
}, (table) => ({
  statusIdx: index("idx_refunds_status").on(table.status),
  vendorIdx: index("idx_refunds_vendor").on(table.vendorId),
  activeRequestUnique: uniqueIndex("uniq_active_refund_per_order_item")
    .on(table.orderItemId)
    .where(sql`${table.status} <> 'rejected'`),
  sourceCheck: check("order_refund_source_check", sql`${table.source} IN ('customer', 'vendor_cancel', 'admin', 'customer_cancel')`),
  refundedAmountCheck: check("order_refund_amount_check", sql`${table.refundedAmount} IS NULL OR ${table.refundedAmount} > 0`),
}));

export const vendorEarnings = pgTable("vendor_earnings", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderItemId: bigint("order_item_id", { mode: "number" }).notNull().unique().references(() => orderItems.id),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  grossAmount: numeric("gross_amount", { precision: 10, scale: 2 }).notNull(),
  commissionAmount: numeric("commission_amount", { precision: 10, scale: 2 }).notNull(),
  netAmount: numeric("net_amount", { precision: 10, scale: 2 }).notNull(),
  // Kazanç oluşturulurken uygulanan komisyon oranı (%): kategori tablosu ya da
  // satıcıya özel oran. Sonradan kategori/oran değişse de geçmiş yeniden
  // hesaplanmaz.
  commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }),
  // Satıcı ödeme politikası §3: teslim + 14 günlük cayma süresi iadesiz/
  // uyuşmazlıksız geçince kazanç cüzdana (ödenebilir bakiye) aktarılır.
  // null = henüz serbest bırakılmadı (bekliyor ya da dondurulmuş).
  releasedAt: timestamp("released_at", { withTimezone: true, precision: 3 }),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorIdx: index("idx_earnings_vendor").on(table.vendorId),
  unreleasedIdx: index("idx_earnings_unreleased").on(table.vendorId).where(sql`${table.releasedAt} IS NULL`),
  moneyCheck: check("vendor_earning_money_check", sql`${table.grossAmount} >= 0 AND ${table.commissionAmount} >= 0 AND ${table.commissionAmount} <= ${table.grossAmount} AND ${table.netAmount} >= 0`),
}));

// Satıcı kesinti defteri (satıcı ödeme politikası §4, satıcı sözleşmesi §9):
// geç kargo cezası, aldatıcı satış cezası, AI kullanım bedeli, iade geri
// alımı ve elle kesinti. amount pozitif = satıcıdan düşülecek tutar.
// Dönemsel hakediş/ödeme talebi oluşurken açık kesintiler ödenebilir
// bakiyeden mahsup edilir (settled_amount); bakiye yetmezse kalan bir
// sonraki döneme devreder. Bkz. modules/vendors/vendor-adjustments.ts.
export const VENDOR_ADJUSTMENT_KINDS = ["late_shipment_penalty", "deception_penalty", "ai_usage", "refund_clawback", "manual"] as const;
export const VENDOR_ADJUSTMENT_STATUSES = ["open", "settled", "reversed"] as const;
export const vendorAdjustments = pgTable("vendor_adjustments", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  kind: text("kind").notNull(),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  settledAmount: numeric("settled_amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
  orderItemId: bigint("order_item_id", { mode: "number" }).references(() => orderItems.id),
  refType: text("ref_type"),
  refId: text("ref_id"),
  reason: text("reason").notNull(),
  createdByAdminId: bigint("created_by_admin_id", { mode: "number" }),
  status: text("status").notNull().default("open"),
  settledPayoutId: bigint("settled_payout_id", { mode: "number" }).references(() => vendorPayouts.id),
  settledAt: timestamp("settled_at", { withTimezone: true, precision: 3 }),
  reversedAt: timestamp("reversed_at", { withTimezone: true, precision: 3 }),
  reversedByAdminId: bigint("reversed_by_admin_id", { mode: "number" }),
  reversalReason: text("reversal_reason"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorStatusIdx: index("idx_vendor_adjustments_vendor_status").on(table.vendorId, table.status),
  // Ceza türlerinde kalem başına en fazla bir canlı (iptal edilmemiş) kayıt:
  // periyodik geç kargo işi tekrar çalışsa da çift ceza oluşamaz.
  penaltyUnique: uniqueIndex("uniq_vendor_adjustments_item_penalty")
    .on(table.orderItemId, table.kind)
    .where(sql`${table.kind} IN ('late_shipment_penalty', 'deception_penalty') AND ${table.status} <> 'reversed'`),
  kindCheck: check("vendor_adjustment_kind_check", sql`${table.kind} IN ('late_shipment_penalty', 'deception_penalty', 'ai_usage', 'refund_clawback', 'manual')`),
  statusCheck: check("vendor_adjustment_status_check", sql`${table.status} IN ('open', 'settled', 'reversed')`),
  amountCheck: check("vendor_adjustment_amount_check", sql`${table.amount} > 0 AND ${table.settledAmount} >= 0 AND ${table.settledAmount} <= ${table.amount}`),
}));
