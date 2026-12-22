import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { complaintStatusEnum, customerMessageSenderEnum, messageSenderEnum, payoutStatusEnum, reviewStatusEnum, vendorStatusEnum, vendorTypeEnum } from "./enums";
import { customers } from "./customers";

export const vendors = pgTable("vendors", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  storeName: text("store_name").notNull(),
  storeSlug: text("store_slug").notNull().unique(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  fullName: text("full_name").notNull(),
  phone: text("phone"),
  // Mesafeli Satış Sözleşmesi'nin satıcı bloğu için zorunlu (Vergi No/
  // MERSİS No/TCKN ve Adres) - yeni kayıtlarda Zod şemasında zorunlu
  // tutulur, DB'de nullable (mevcut satırlar geriye dönük bozulmasın diye).
  taxId: text("tax_id"),
  legalAddress: text("legal_address"),
  // e-Fatura/e-Arşiv ve muhasebe cari kartı (Mikro) için: VKN'li satıcıda
  // vergi dairesi zorunludur; il/ilçe fatura adresinin parçasıdır
  // (legalAddress serbest metin olduğu için ayrı tutulur). Nullable: eski
  // satıcılar panelden tamamlar, eksikse muhasebe olayı incelemeye düşer.
  taxOffice: text("tax_office"),
  legalCity: text("legal_city"),
  legalDistrict: text("legal_district"),
  // Satıcı Üyelik ve Hizmet Sözleşmesi + Komisyon Politikası + Yasaklı
  // Ürünler Politikası + KVKK onayının verildiği an (bkz. customers.ts
  // membershipConsentAt aynı desen).
  vendorConsentAt: timestamp("vendor_consent_at", { withTimezone: true, precision: 3 }),
  status: vendorStatusEnum("status").notNull().default("pending"),
  // bkz. kullanıcı isteği: "bireysel olarak müşteri olarak kayıt olan
  // kişilerde satış yapabilsin 2. el ürün letgo dolap gibi" - "individual"
  // tipindeki satıcılar bir müşteri hesabından anında (admin onayı
  // beklemeden) açılır, customerId o hesaba geri bağlanır (bkz.
  // vendor-auth.service.ts becomeIndividualSeller).
  vendorType: vendorTypeEnum("vendor_type").notNull().default("business"),
  customerId: bigint("customer_id", { mode: "number" }).references(() => customers.id),
  walletBalance: numeric("wallet_balance", { precision: 12, scale: 2 }).notNull().default("0"),
  commissionRate: numeric("commission_rate", { precision: 5, scale: 2 }),
  bankName: text("bank_name"),
  bankIban: text("bank_iban"),
  bankAccountHolder: text("bank_account_holder"),
  // IBAN değişikliği sonrası ele geçirilmiş hesapların anında para çekmesini
  // engelleyen güvenlik bekleme süresinin başlangıcı.
  bankAccountChangedAt: timestamp("bank_account_changed_at", { withTimezone: true, precision: 3 }),
  logo: text("logo"),
  isVerified: boolean("is_verified").notNull().default(false),
  // vendor/store.php'nin karşılığı: mağaza profili alanları - önceki
  // denetimde bu alanların şemada bile bulunmadığı tespit edildi.
  about: text("about"),
  coverImage: text("cover_image"),
  city: text("city"),
  whatsapp: text("whatsapp"),
  instagram: text("instagram"),
  facebook: text("facebook"),
  twitter: text("twitter"),
  youtube: text("youtube"),
  tiktok: text("tiktok"),
  website: text("website"),
  seoTitle: text("seo_title"),
  seoDescription: text("seo_description"),
  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): "Satıcı kargo/origin
  // adresi ayrı mı: YOK - sadece tek legalAddress" tespitinin karşılığı.
  // legalAddress HUKUKİ adrestir (Mesafeli Satış Sözleşmesi, fatura) - bu
  // alanlar OPERASYONEL kargo çıkış adresidir, bilinçli olarak AYRI tutulur
  // (bir satıcının fatura adresi ile kargonun fiilen çıktığı depo/adres
  // farklı olabilir). customerAddresses (customers.ts) ile AYNI adres
  // standardı kullanılır (city/district/addressLine) - yeni bir adres
  // şablonu icat edilmedi. Nullable: mevcut satıcılarda boş kalır, hiçbir
  // checkout adresinden bağımsızdır; ödeme sonrasında oluşturulan shipment
  // anlık görüntüsüne ve PTT gönderici bilgisine kaynak olur.
  // Not (tasarım kararı): bir satıcının birden fazla depo/gönderim noktası
  // olması ihtimali varsa bu, ileride ayrı bir vendor_shipping_locations
  // tablosuna genişletilebilir - bu faz TEK bir gönderim adresi varsayar,
  // multi-warehouse KURULMUYOR.
  shippingContactName: text("shipping_contact_name"),
  shippingContactPhone: text("shipping_contact_phone"),
  shippingCity: text("shipping_city"),
  shippingDistrict: text("shipping_district"),
  shippingAddressLine: text("shipping_address_line"),
  // Mağaza profil sayfasında gösterilecek bölümlerin sırası/görünürlüğü
  // (ör. [{"type":"collections","visible":true},{"type":"products","visible":true}]).
  // Eski sitedeki vendor_store_sections tablosunun basitleştirilmiş karşılığı.
  storeLayout: jsonb("store_layout").notNull().default([{ type: "collections", visible: true }, { type: "products", visible: true }]),
  // "Şifremi Unuttum" akışı - bkz. customers.ts aynı alan çifti için yorum.
  passwordResetTokenHash: text("password_reset_token_hash"),
  passwordResetExpiresAt: timestamp("password_reset_expires_at", { withTimezone: true, precision: 3 }),
  // bkz. kullanıcı isteği: "email doğrulamayı hem müşteri hem de satıcı için
  // zorunlu olmalı" - customers.ts ile aynı desen.
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true, precision: 3 }),
  emailVerificationTokenHash: text("email_verification_token_hash"),
  emailVerificationExpiresAt: timestamp("email_verification_expires_at", { withTimezone: true, precision: 3 }),
  // bkz. kullanıcı isteği (mockup): mağaza ziyaretçi sayacı - products.viewCount
  // ile birebir aynı desen, GET /vendors/:slug her çağrıldığında artırılır.
  storeViewCount: integer("store_view_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  statusIdx: index("idx_vendors_status").on(table.status),
  walletCheck: check("vendor_wallet_nonnegative_check", sql`${table.walletBalance} >= 0`),
  commissionCheck: check("vendor_commission_rate_check", sql`${table.commissionRate} IS NULL OR (${table.commissionRate} >= 0 AND ${table.commissionRate} <= 100)`),
}));

// vendor/store-layout.php'deki satıcıya özel slider yönetiminin karşılığı -
// site geneli `sliders` tablosunun satıcı mağaza sayfası kapsamındaki
// eşdeğeri. Yalnızca storeLayout'ta "slider" bölümü görünür olan satıcılar
// için mağaza sayfasında gösterilir.
export const vendorStoreSlides = pgTable("vendor_store_slides", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  image: text("image").notNull(),
  title: text("title"),
  subtitle: text("subtitle"),
  buttonText: text("button_text"),
  linkUrl: text("link_url"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorIdx: index("idx_vendor_store_slides_vendor").on(table.vendorId, table.sortOrder),
}));

// vendor/store-layout.php'deki sosyal medya gönderisi gömme bloklarının
// karşılığı - gerçek Instagram/TikTok gömme script'leri yerine (harici
// script enjeksiyonu güvenlik/güvenilirlik riski taşır), gönderiye
// bağlanan görsel kartlar - vstore-social-item CSS'i zaten bu görünüme göre
// tasarlanmış (bkz. vendor-storefront.tsx sosyal medya LİNK bloğuyla
// karıştırılmasın - o mağaza profilindeki iletişim linkleri, bu ise
// mağaza sayfasına eklenen içerik vitrini).
export const vendorSocialPosts = pgTable("vendor_social_posts", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  platform: text("platform").notNull(),
  postUrl: text("post_url").notNull(),
  image: text("image"),
  caption: text("caption"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorIdx: index("idx_vendor_social_posts_vendor").on(table.vendorId, table.sortOrder),
}));

// Admin <-> satıcı iki yönlü mesajlaşma - eski sitedeki
// vendor_admin_messages tablosunun karşılığı.
export const vendorAdminMessages = pgTable("vendor_admin_messages", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  sender: messageSenderEnum("sender").notNull(),
  message: text("message").notNull(),
  isRead: boolean("is_read").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorIdx: index("idx_vendor_messages_vendor").on(table.vendorId, table.createdAt),
}));

// Müşteri <-> satıcı iki yönlü mesajlaşma - eski sitedeki vendor/messages.php
// "Müşteri Mesajları" sekmesinin karşılığı, vendorAdminMessages'tan ayrı
// (o admin<->satıcı içindi). Bir (vendorId, customerId) çifti tek bir
// konuşma "thread"i oluşturur.
export const customerVendorMessages = pgTable("customer_vendor_messages", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  customerId: bigint("customer_id", { mode: "number" }).notNull().references(() => customers.id),
  sender: customerMessageSenderEnum("sender").notNull(),
  message: text("message").notNull(),
  isRead: boolean("is_read").notNull().default(false),
  // Satıcı konuşmayı sildiğinde yalnız kendi görünümünden gizlenir; müşterinin kopyası kalır.
  hiddenForVendor: boolean("hidden_for_vendor").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  threadIdx: index("idx_customer_vendor_messages_thread").on(table.vendorId, table.customerId, table.createdAt),
}));

// vendor-store.php'deki mağaza değerlendirmesi (ürün değerlendirmesinden
// ayrı - bütün mağaza deneyimine puan) - önceki denetimde tamamen eksik
// olduğu tespit edildi. Bir müşteri bir mağazayı yalnızca bir kez
// değerlendirebilir (unique), en az bir teslim edilmiş siparişi olması
// şartıyla (bkz. reviews.repository.ts findReviewableVendor).
export const vendorReviews = pgTable("vendor_reviews", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  customerId: bigint("customer_id", { mode: "number" }).notNull().references(() => customers.id),
  rating: integer("rating").notNull(),
  comment: text("comment"),
  status: reviewStatusEnum("status").notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorCustomerUnique: uniqueIndex("uniq_vendor_reviews_vendor_customer").on(table.vendorId, table.customerId),
  vendorStatusIdx: index("idx_vendor_reviews_vendor_status").on(table.vendorId, table.status),
}));

// bkz. kullanıcı isteği: "mağazayı şikayet et bölümü ekleyelim" - mağaza
// değerlendirmesinden (vendorReviews) ayrı: değerlendirme genel deneyimi
// puanlarken, şikayet somut bir sorunu (sahte ürün, kötü iletişim vb.)
// admin'e bildirir ve admin moderasyon kuyruğuna düşer (bkz.
// admin-vendor-complaints.routes.ts). Satın alma şartı yok - sadece giriş
// yapmış olmak yeterli (soru sormakla aynı kural).
export const vendorComplaints = pgTable("vendor_complaints", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  customerId: bigint("customer_id", { mode: "number" }).notNull().references(() => customers.id),
  reason: text("reason").notNull(),
  message: text("message").notNull(),
  status: complaintStatusEnum("status").notNull().default("pending"),
  adminNote: text("admin_note"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorStatusIdx: index("idx_vendor_complaints_vendor_status").on(table.vendorId, table.status),
}));

// Satıcı paneli bildirim kutusu (yeni sipariş, yeni soru, admin mesajı vb.) -
// eski sitedeki vendor_notifications tablosunun karşılığı.
export const vendorNotifications = pgTable("vendor_notifications", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  type: text("type").notNull(),
  title: text("title").notNull(),
  message: text("message"),
  link: text("link"),
  isRead: boolean("is_read").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => ({
  vendorIdx: index("idx_vendor_notifications_vendor").on(table.vendorId, table.isRead, table.createdAt),
}));

export const vendorPayouts = pgTable("vendor_payouts", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: bigint("vendor_id", { mode: "number" }).notNull().references(() => vendors.id),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  iban: text("iban"),
  accountHolder: text("account_holder"),
  note: text("note"),
  status: payoutStatusEnum("status").notNull().default("pending"),
  requestedAt: timestamp("requested_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  processedAt: timestamp("processed_at", { withTimezone: true, precision: 3 }),
  processedBy: bigint("processed_by", { mode: "number" }),
  rejectionReason: text("rejection_reason"),
  // Manuel banka transferi gerçekten yapıldıktan sonra bankanın dekont/işlem
  // referansı girilir. Aynı transfer iki talebi ödenmiş gösteremez.
  transferReference: text("transfer_reference"),
  // Satıcı ödeme politikası §3: 15 günlük dönemsel hakediş (ayın 1-15'i ve
  // 16-sonu, Europe/Istanbul). Otomatik ve elle talepte dönem anahtarı
  // ("2026-12-A" / "2026-12-B"); 0090 öncesi elle taleplerde null. Satıcı
  // başına dönemde tek CANLI (bekleyen/ödenmiş) talep; reddedilen talep
  // dönemi kilitlemez (0104, bkz. vendor-payout-cycle.ts).
  periodKey: text("period_key"),
  // Bu talep oluşturulurken mahsup edilen kesinti toplamı (bilgi amaçlı).
  deductedAmount: numeric("deducted_amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
}, (table) => ({
  vendorIdx: index("idx_payouts_vendor").on(table.vendorId),
  transferReferenceUnique: uniqueIndex("uniq_vendor_payout_transfer_reference").on(table.transferReference),
  vendorPeriodUnique: uniqueIndex("uniq_vendor_payout_period").on(table.vendorId, table.periodKey).where(sql`${table.status} <> 'rejected'`),
  amountCheck: check("vendor_payout_amount_check", sql`${table.amount} > 0`),
}));
