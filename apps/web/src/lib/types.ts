// apps/api'nin JSON yanıt şekillerinin ince (hafif) TS karşılıkları.
// Şimdilik elle senkron tutuluyor - packages/shared-contracts'a taşımak
// sözleşme büyüdükçe değerlenecek bir adım (bkz. mimari planı, açık karar 8).

import { resolveLegacyCategorySlug } from "./category-redirects";

export interface FollowedVendor {
  id: number;
  storeName: string;
  storeSlug: string;
  logo: string | null;
  productCount: number;
}

export interface CustomerOrderListItem {
  id: number;
  orderNumber: string;
  status: "pending" | "processing" | "shipped" | "delivered" | "cancelled" | "refunded";
  paymentStatus: "pending" | "paid" | "failed" | "refunded";
  total: string;
  createdAt: string;
  itemCount: number;
  previewImages: string[];
}

export interface PendingReviewItem {
  orderItemId: number;
  orderNumber: string;
  productId: number;
  productName: string;
  productSlug: string;
  imageUrl: string | null;
}

export interface CustomerOrderDetail {
  id: number;
  orderNumber: string;
  status: "pending" | "processing" | "shipped" | "delivered" | "cancelled" | "refunded";
  paymentStatus: "pending" | "paid" | "failed" | "refunded";
  paymentProvider: string;
  subtotal: string;
  // bkz. satın alma denetimi PF-6: kupon/kampanya indirimi ve etiketi.
  discountAmount: string;
  discountLabel: string | null;
  shippingFee: string;
  total: string;
  shippingAddress: Record<string, unknown>;
  orderNote: string | null;
  createdAt: string;
  // Bu siparişin kazandırdığı %5 ödül kuponu (yalnız üyeler).
  rewardCoupon?: { code: string; value: string; usable: boolean } | null;
  items: {
    id: number;
    productNameSnapshot: string;
    packageUnits?: number;
    // bkz. satın alma denetimi PF-12: beden/renk ("M / Siyah").
    variantLabel: string | null;
    unitPrice: string;
    quantity: number;
    total: string;
    vendorStatus: string;
    vendorStoreName: string;
    productId: number;
    productSlug: string;
    productImage: string | null;
    trackingCarrier: string | null;
    trackingNumber: string | null;
    shippedAt: string | null;
    deliveredAt?: string | null;
    // bkz. PF-9: kargoya verilmeden önce müşteri iptal edebilir mi.
    customerCancellable?: boolean;
    // Owner kararı (2026-12-15): PTT gönderisi PTT teslim kaydıyla, diğerleri
    // müşterinin "Teslim aldım" onayıyla ya da autoDeliveryAt'te teslim olur.
    deliveryMode?: "ptt" | "customer_or_auto";
    deliveryConfirmable?: boolean;
    autoDeliveryAt?: string | null;
    // bkz. PF-10: 14 günlük cayma (iade) hakkı ve son günü.
    withdrawal?: {
      eligible: boolean;
      reason: "not_delivered" | "expired" | "exempt_category" | null;
      deadline: string | null;
    };
  }[];
}

// Owner kuralı: GET /coupons/mine (Hesabım > Kuponlarım).
export interface CustomerCoupon {
  code: string;
  type: "percent" | "fixed";
  value: string;
  minOrderAmount: string | null;
  sourceOrderNumber: string | null;
  createdAt: string;
}

// bkz. satın alma denetimi PF-3: GET /checkout/pending-payment.
export interface PendingPaymentInfo {
  orderNumber: string;
  total: string;
  createdAt: string;
}

export interface CustomerRefund {
  id: number;
  orderItemId: number;
  reason: string;
  photos: string[];
  status: "pending" | "approved" | "rejected" | "item_received" | "refunding" | "refunded";
  vendorNote: string | null;
  returnTrackingCarrier: string | null;
  returnTrackingNumber: string | null;
  returnShippedAt: string | null;
  receivedByVendorAt: string | null;
  refundedAt: string | null;
  requestedAt: string;
  productNameSnapshot: string;
  orderNumber: string;
  vendorStoreName: string;
}

export interface CustomerReview {
  id: number;
  rating: number;
  comment: string | null;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
  productId: number;
  productName: string;
  productSlug: string;
}

export interface CustomerQuestion {
  id: number;
  productId: number;
  productName: string;
  productSlug: string;
  question: string;
  answer: string | null;
  createdAt: string;
}

export interface CustomerAddress {
  title?: string | null;
  id: number;
  customerId: number;
  fullName: string;
  phone: string;
  city: string;
  district: string;
  addressLine: string;
  zipCode: string | null;
  isDefault: boolean;
  createdAt: string;
}

export interface TopViewedCategory {
  id: number;
  name: string;
  slug: string;
  image: string | null;
  totalViews: number;
}

export interface Category {
  id: number;
  parentId: number | null;
  name: string;
  slug: string;
  icon: string | null;
  image: string | null;
  sortOrder: number;
  isActive: boolean;
}

export type ProductBadge = { kind: "new" | "bestseller" | "low_stock"; rank?: number };

export interface ProductListItem {
  packageUnits?: number;
  badge?: ProductBadge | null;
  id: number;
  name: string;
  slug: string;
  basePrice: string;
  // bkz. listeleme denetimi PL-13: varyant fiyatlarının etkin aralığı
  // (`priceOverride ?? basePrice`). Gösterim için lib/price-display.ts.
  minPrice?: string;
  maxPrice?: string;
  compareAtPrice: string | null;
  createdAt: string;
  vendorStoreName: string;
  vendorSlug: string;
  categorySlug: string;
  primaryImageUrl: string | null;
  imageUrls?: string[];
  avgRating: number | null;
  reviewCount: number;
  // Toplumsal kanıt (social proof) sayaçları - bkz. kullanıcı isteği: "kaç
  // müşteri favorilemiş kaç müşteri bakmış kaç kişi satın almış kaç
  // kişinin sepetinde". cartCount canlı Redis indeksinden geldiği için
  // (bkz. lib/cart-product-index.ts) diğerlerine göre daha oynak olabilir.
  viewCount: number;
  favoriteCount: number;
  purchaseCount: number;
  cartCount: number;
  // bkz. kullanıcı isteği: "bireysel olarak müşteri olarak kayıt olan
  // kişilerde satış yapabilsin 2. el ürün letgo dolap gibi"
  isSecondHand?: boolean;
  vendorIsIndividual?: boolean;
  // bkz. kullanıcı isteği: "ürünlerin isimlerine güvenme" - anasayfadaki
  // dinamik renk efekti için gerçek varyant rengi (sadece sort=X ile gelen
  // arama sonuçlarında dolu - bkz. catalog.search.ts).
  colors?: string[];
}

// gulumsalim.com'daki productUrl() helper'ının karşılığı: kategorili
// ürünler için /{kategori}/{ürün} (asıl SEO URL'i), yoksa /urun/{slug}.
// bkz. listeleme denetimi PL-4: bayat arama dokümanı/liste satırı 0076 öncesi
// bir kategori slug'ı taşıyorsa bağlantı doğrudan hedef kategoriye kurulur
// (ürün sayfası yine de uyuşmayan segmenti kanonik adrese yönlendirir).
export function productUrl(product: Pick<ProductListItem, "slug" | "categorySlug">): string {
  const categorySlug = product.categorySlug ? (resolveLegacyCategorySlug(product.categorySlug) ?? product.categorySlug) : null;
  return categorySlug ? `/${categorySlug}/${product.slug}` : `/urun/${product.slug}`;
}

export interface ProductListResponse {
  total?: number;
  items: ProductListItem[];
  nextCursor: string | null;
}

export interface ProductImage {
  url: string;
  isPrimary: boolean;
  sortOrder: number;
  isDefectPhoto?: boolean;
  variantColor?: string | null;
}

export type ProductCondition = "new_with_tags" | "new_without_tags" | "very_good" | "good" | "used";

export interface ProductVariant {
  id: number;
  sku: string;
  size: string | null;
  color: string | null;
  priceOverride: string | null;
  stock: number;
}

export interface ProductDetail {
  packageUnits?: number;
  badge?: ProductBadge | null;
  variantBadges?: Record<number, ProductBadge | null>;
  id: number;
  name: string;
  slug: string;
  description: string | null;
  attributes: Record<string, string>;
  brand: string | null;
  basePrice: string;
  compareAtPrice: string | null;
  categoryId: number;
  vendorId: number;
  vendorStoreName: string;
  vendorSlug: string;
  videoUrl?: string | null;
  // Video platformun yapay zekâ üretimi mi (ürün sayfası etiketi).
  videoAiGenerated?: boolean;
  freeShipping: boolean;
  images: ProductImage[];
  variants: ProductVariant[];
  // bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
  // zorunlu olarak girilmeli bireysel satıcıların ise stoğu 1 olacak" -
  // varyantı olmayan ürünlerde stok kaynağı budur (bkz.
  // add-to-cart-button.tsx, variants.length > 0 iken variant.stock kullanılır).
  stock: number;
  isSecondHand: boolean;
  // bkz. denetim raporu madde 1/7: ürün kondisyonu, ürün detay sayfasında
  // gösterilir (bkz. product-detail-view.tsx).
  condition: ProductCondition | null;
  // bkz. denetim raporu madde 2/7: kusur/deformasyon uyarısı.
  hasDefect: boolean;
  defectDescription: string | null;
  // bkz. denetim raporu madde 4/7/8: satıcının girdiği ürüne-özel ölçü
  // tablosu (opsiyonel, cm) - "Bedenime Uygun" fit motoru zaten bunu
  // kullanıyordu, ama detay sayfasındaki genel beden tablosu modalı bundan
  // habersizdi (bkz. add-to-cart-button.tsx).
  sizeChart: Record<string, { bust?: number; waist?: number; hip?: number }> | null;
}

export interface CartItem {
  vendorId?: number; storeName?: string; storeSlug?: string; compareAtPrice?: string;
  packageUnits?: number;
  productId: number;
  productName: string;
  productSlug: string;
  variantId?: number;
  variantLabel?: string;
  image: string | null;
  unitPrice: string;
  quantity: number;
  lineTotal: string;
  // bkz. kullanıcı isteği: "stok durumu sürekli kontrol ettirilmeli" -
  // varyantsız ürünlerde stok kavramı olmadığı için undefined.
  availableStock?: number;
}

export interface CartStockNotice {
  productName: string;
  variantLabel?: string;
  availableStock: number;
}

export interface CartShippingRow {
  storeName: string;
  fee: string;
  free: boolean;
}

export interface CartResponse {
  items: CartItem[];
  subtotal: string;
  shippingFee: string;
  // Satıcı-bazlı kargo kırılımı (her satıcı için ayrı ücret) - müşteriye
  // "hangi mağazadan ne kadar kargo" göstermek için.
  shippingBreakdown: CartShippingRow[];
  freeShippingThreshold: number;
  // Kupon session'da kayıtlı kalabilir; kampanya daha avantajlıysa tahsilatta
  // yalnız aşağıdaki discountSource ile belirtilen kaynak uygulanır.
  couponCode: string | null;
  appliedCouponCode: string | null;
  campaignId: number | null;
  discountSource: "coupon" | "campaign" | null;
  discountAmount: string;
  total: string;
  stockNotices: CartStockNotice[];
  // bkz. satın alma denetimi PF-18: session kuponu bu görünümde (seçili alt
  // küme) uygulanmadı.
  couponApplicable?: boolean;
  // bkz. satın alma denetimi PF-3: bekleyen ödemeniz için ayrılmış, şu an
  // satın alınamayan ama sepetten silinmeyen satırlar.
  heldLines?: { productId: number; variantId?: number; productName: string }[];
}

export interface FeaturedCoupon {
  code: string;
  type: "percent" | "fixed";
  value: string;
  minOrderAmount: string | null;
}

export interface AdminCoupon {
  id: number;
  code: string;
  type: "percent" | "fixed";
  value: string;
  minOrderAmount: string | null;
  maxUsesTotal: number | null;
  maxUsesPerCustomer: number;
  usedCount: number;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  isFeatured: boolean;
  createdAt: string;
}

export interface SizePrefs {
  kadinBeden?: string[];
  ayakkabiNo?: number[];
  cocukBeden?: string[];
}

export interface CustomerProfile {
  id: number;
  email: string;
  fullName: string;
  phone: string | null;
  age: number | null;
  heightCm: number | null;
  weightKg: number | null;
  sizePrefs: SizePrefs | null;
  // true = Google ile anında açılmış hesap, Üyelik Sözleşmesi/KVKK onayı
  // henüz tamamlanmadı (bkz. google-signin-button.tsx, uyelik-tamamla/page.tsx).
  needsConsent: boolean;
  // Google ile kayıtta otomatik dolar, müşteri kendi fotoğrafını yükleyerek
  // değiştirebilir (bkz. profile-form.tsx, POST /auth/me/avatar).
  avatarUrl: string | null;
}

export interface ApiErrorBody {
  error: { message: string; code?: string; details?: unknown };
}

export interface VendorProfile {
  id: number;
  storeName: string;
  storeSlug: string;
  email: string;
  status: "pending" | "active" | "suspended" | "banned";
  vendorType?: "business" | "individual";
  fullName: string;
  phone: string | null;
  logo: string | null;
  about: string | null;
  coverImage: string | null;
  city: string | null;
  whatsapp: string | null;
  instagram: string | null;
  facebook: string | null;
  twitter: string | null;
  youtube: string | null;
  tiktok: string | null;
  website: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  bankName: string | null;
  bankIban: string | null;
  bankAccountHolder: string | null;
  taxId: string | null;
  taxOffice: string | null;
  legalAddress: string | null;
  legalCity: string | null;
  legalDistrict: string | null;
  shippingContactName: string | null;
  shippingContactPhone: string | null;
  shippingCity: string | null;
  shippingDistrict: string | null;
  shippingAddressLine: string | null;
  // bkz. mağaza denetimi VB-6: onaydan sonra panelden değiştirilemeyen
  // yasal kimlik alanları (API PATCH'te 409 legal_identity_locked döner).
  lockedLegalFields?: ("storeName" | "fullName" | "taxId" | "taxOffice" | "legalAddress" | "legalCity" | "legalDistrict")[];
  // Banka değişikliği yeniden doğrulaması: şifre ya da (Google ile kayıtlı,
  // şifresiz bireysel satıcıda) e-posta kodu.
  bankChangeAuth?: "password" | "email_otp";
}

export interface VendorProduct {
  trendyolModelCode?: string | null;
  rejectionReason?: string | null;
  packageUnits?: number;
  firstPublishedAt?: string | null;
  id: number;
  vendorId: number;
  categoryId: number;
  name: string;
  slug: string;
  description: string | null;
  attributes: Record<string, string>;
  brand: string | null;
  basePrice: string;
  compareAtPrice: string | null;
  status: "draft" | "pending" | "active" | "inactive" | "rejected";
  freeShipping: boolean;
  isSecondHand?: boolean;
  condition?: ProductCondition | null;
  hasDefect?: boolean;
  defectDescription?: string | null;
  defectPhotoUrl?: string | null;
  viewCount: number;
  favoriteCount: number;
  cartCount: number;
  // Varyantı olan üründe variant toplamı, varyantsız üründe products.stock
  // (bkz. kullanıcı isteği 2026-08-03: "kurumsal satıcıların stokları
  // zorunlu ... bireysel satıcıların ise stoğu 1 olacak").
  totalStock: number;
  hasVariants: boolean;
  primaryImageUrl: string | null;
  // bkz. listeleme denetimi PL-6: ürün admin "Pasife Al"/"Reddet" kararı
  // altında mı (satıcı doğrudan aktif edemez, "Onaya Gönder" kullanır).
  underAdminTakedown?: boolean;
  videoUrl?: string | null;
  videoAiGenerated?: boolean;
  weightGrams?: number | null;
  widthCm?: string | null;
  heightCm?: string | null;
  lengthCm?: string | null;
  sizeChart?: Record<string, { bust?: number; waist?: number; hip?: number }> | null;
  createdAt: string;
  updatedAt: string;
}

// bkz. satıcı paneli denetimi I4: GET /vendor/products?page=... yanıtı.
export interface VendorProductPage {
  items: VendorProduct[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<VendorProduct["status"] | "all", number>;
}

// GET /vendor/products/picker - açılır listeler için hafif ürün satırı.
export interface VendorProductPickerItem {
  id: number;
  name: string;
  status: VendorProduct["status"];
  hasVariants: boolean;
  primaryImageUrl: string | null;
}

// POST /vendor/products/bulk-status yanıtı (ürün bazında sonuç).
export interface VendorBulkStatusResult {
  results: { id: number; name?: string; ok: boolean; status?: VendorProduct["status"]; message?: string }[];
  updated: number;
  failed: number;
}

// bkz. API vendor-products.review.ts: bireysel satıcıda onaylanmış ürünün
// denetlenen içeriği (ad, marka, kategori, açıklama, özellikler, görseller,
// %30'u aşan fiyat değişikliği) değişince ürün yeniden onaya düşer; ürün
// düzenleme / görsel / video yanıtları bunu bu alanlarla bildirir.
export interface ProductReReviewFields {
  reReviewRequired?: boolean;
  reReviewStatus?: "pending" | "draft";
  reReviewMessage?: string;
  // Görsel uçlarında: ürünün yeni durumu (yalnız yeniden incelemeye düştüyse).
  productStatus?: VendorProduct["status"];
}

export interface VendorProductImage {
  variantColor?: string | null;
  id: number;
  productId: number;
  url: string;
  isPrimary: boolean;
  isDefectPhoto?: boolean;
  sortOrder: number;
}

export interface VendorProductVariant {
  barcode?: string | null;
  supplierStockCode?: string | null;
  id: number;
  sku: string;
  size: string | null;
  color: string | null;
  priceOverride: string | null;
  stock: number;
  weightGrams: number | null;
  widthCm: string | null;
  heightCm: string | null;
  lengthCm: string | null;
}

export interface VendorOrderItem {
  canViewBilling?:boolean;
  id: number;
  orderId: number;
  orderNumber: string;
  productId: number;
  productNameSnapshot: string;
  productImageUrl: string | null;
  // bkz. satın alma denetimi PF-12: satın alma anındaki beden/renk; eski kalemlerde null.
  variantLabel?: string | null;
  variantSize: string | null;
  variantColor: string | null;
  unitPrice: string;
  quantity: number;
  total: string;
  // bkz. mağaza UI denetimi VU-17: admin para iadesi kalemi "refunded" yapar.
  vendorStatus: "pending" | "processing" | "shipped" | "delivered" | "cancelled" | "refunded";
  trackingCarrier: string | null;
  trackingNumber: string | null;
  shippedAt: string | null;
  shipmentId: number | null;
  shipmentProvider: string | null;
  shipmentProviderStatus: "not_registered" | "registering" | "registration_pending" | "registered" | "registration_failed" | "tracking" | "delivered" | "cancelled" | null;
  shipmentProviderReference: string | null;
  shipmentProviderLastError: string | null;
  shipmentProviderEvents: Array<{ sequence: number | null; statusId: string | null; description: string; location: string | null; date: string | null }>;
  orderCreatedAt: string;
  paidAt?: string | null;
  // 48 iş saatlik son kargolama tarihi (geç kargo cezası) ve yazılmış ceza.
  shipByDeadline?: string | null;
  latePenaltyAmount?: string | null;
  // Owner kararı (2026-12-15): teslimi satıcı işaretlemez (bkz. API delivery-rules.ts).
  deliveryMode?: "ptt" | "customer_or_auto";
  autoDeliveryAt?: string | null;
  // bkz. VB-11: tamamlanan kalemlerde teslimat adresi/telefon/not null gelir,
  // müşteri e-postası satıcıya artık döndürülmeyebilir.
  shippingAddress: { fullName?: string; phone?: string; city?: string; district?: string; addressLine?: string; zipCode?: string } | null;
  orderNote: string | null;
  customerEmail?: string | null;
  // Satıcı denetimi (2026-12-22): kalem gönderinin PTT paketinde mi, PTT
  // kaydının barkodu, takılan PTT gönderisi açıklaması, "İptal Et"in kapalı
  // olma nedeni, takip düzeltilebilir mi, aynı gönderinin kalemleri, iade talebi.
  inPttPackage?: boolean;
  pttBarcode?: string | null;
  pttAttention?: string | null;
  cancelBlockedReason?: string | null;
  canCorrectTracking?: boolean;
  shipmentItems?: VendorShipmentItem[];
  refund?: VendorRefund | null;
}

export interface VendorShipmentItem {
  id: number;
  shipmentId: number | null;
  productNameSnapshot: string;
  variantLabel: string | null;
  quantity: number;
  vendorStatus: VendorOrderItem["vendorStatus"];
  inPttPackage: boolean;
  trackingCarrier: string | null;
}

export type VendorOrderFilter =
  | "all"
  | "open"
  | "pending"
  | "processing"
  | "shipped"
  | "delivered"
  | "cancelled"
  | "refunded"
  | "refund_requests"
  | "overdue";

export interface VendorOrderCounts {
  all: number;
  open: number;
  pending: number;
  processing: number;
  shipped: number;
  delivered: number;
  cancelled: number;
  refunded: number;
  refundRequests: number;
  overdue: number;
  warning: number;
}

export interface VendorOrderListResponse {
  items: VendorOrderItem[];
  total: number;
  page: number;
  pageSize: number;
  counts: VendorOrderCounts;
}

export interface VendorBalanceBreakdown {
  payable: string;
  walletBalance: string;
  pendingWithdrawalPeriod: string;
  frozen: string;
  openDeductions: string;
  inTransit: string;
  nextReleaseAt: string | null;
}

export interface VendorWallet {
  // Ödenebilir bakiye (açık kesintiler düşülmüş).
  walletBalance: string;
  balance?: VendorBalanceBreakdown;
  totalGross: string;
  totalNet: string;
  totalPaidOut: string;
  pendingEarnings: string;
  commissionRate: number;
  commissionOverride?: number | null;
  commissionTable?: CommissionTableRow[];
  bankName: string | null;
  bankIban: string | null;
  bankAccountHolder: string | null;
  bankAccountChangedAt: string | null;
  // Yeni IBAN'a ödeme bu ana kadar kapalı (24 saat güvenlik beklemesi).
  bankAccountCoolingOffUntil?: string | null;
  minimumPayout?: string;
  payoutPeriod?: VendorPayoutPeriodState;
}

// 15 günlük ödeme dönemi (ayın 1-15'i / 16-sonu, İstanbul): dönem başına tek
// canlı ödeme; reddedilen talep dönemi kilitlemez.
export interface VendorPayoutPeriodState {
  periodKey: string;
  periodLabel: string;
  nextPeriodStartsAt: string;
  livePayout: { id: number; amount: string; status: "pending" | "paid"; requestedAt: string; automatic: boolean } | null;
  rejectedPayout: { id: number; amount: string; rejectionReason: string | null; processedAt: string | null } | null;
  autoPayoutPossible: boolean;
}

// Satıcı panelinde salt okunur: mağazayı etkileyen aktif/yaklaşan kampanyalar.
export interface VendorCampaign {
  id: number;
  name: string;
  type: "percent" | "free_shipping";
  scope: "all" | "category" | "vendor" | "product";
  scopeLabel: string | null;
  value: number;
  minOrderAmount: number | null;
  startsAt: string | null;
  endsAt: string | null;
  fundedBy: "vendor" | "platform";
  state: "active" | "upcoming";
  activeProductCount: number;
}

export interface AdminCampaign {
  id: number;
  name: string;
  type: "percent" | "free_shipping";
  scope: "all" | "category" | "vendor" | "product";
  scopeId: number | null;
  value: string;
  minOrderAmount: string | null;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  // İndirimi kim karşılar (satıcı: hakediş indirimli tutardan hesaplanır).
  fundedBy?: "vendor" | "platform";
  createdAt: string;
}

export interface ActiveCampaign {
  id: number;
  name: string;
  type: "percent" | "free_shipping";
  scope: "all" | "category" | "vendor" | "product";
  scopeId: number | null;
  value: number;
  minOrderAmount: number | null;
  startsAt: string | null;
  endsAt: string | null;
  scopeSlug?: string | null;
}

export interface CampaignVendor {
  vendorId: number;
  storeName: string;
  storeSlug: string;
  logo: string | null;
  campaignLabel: string;
  campaignName: string;
}

export interface VendorEarning {
  id: number;
  orderItemId: number;
  orderNumber: string | null;
  productName: string | null;
  netAmount: string;
  createdAt: string;
  // bkz. mağaza denetimi VU-23: iade edildi, tutar bakiyeden düşüldü.
  refunded?: boolean;
  // Brüt = kalem tutarı - satıcı finansmanlı kampanya indirimi.
  grossAmount?: string;
  commissionRate?: string | null;
  commissionAmount?: string;
  itemTotal?: string;
  campaignDiscount?: string;
  // Escrow: pending = 14 günlük cayma süresinde, frozen = açık iade/şikâyet,
  // released = ödenebilir bakiyeye geçti.
  escrowState?: "pending" | "frozen" | "released" | "refunded";
  releaseAt?: string | null;
}

export interface VendorAdjustment {
  id: number;
  kind: "late_shipment_penalty" | "deception_penalty" | "ai_usage" | "refund_clawback" | "manual";
  kindLabel: string;
  amount: string;
  settledAmount: string;
  status: "open" | "settled" | "reversed";
  reason: string;
  orderItemId: number | null;
  productName: string | null;
  createdAt: string;
  settledAt: string | null;
  reversedAt: string | null;
  reversalReason: string | null;
}

export interface VendorFinanceRefund {
  id: number;
  orderNumber: string | null;
  reason: string;
  // bkz. mağaza UI denetimi VU-2: order_refund_status enum'unun tamamı.
  status: VendorRefund["status"];
  amount: string;
  requestedAt: string;
}

export interface VendorDashboardStats {
  todaySales: string;
  monthSales: string;
  totalOrders: number;
  pendingOrders: number;
  productCount: number;
  avgRating: number | null;
  reviewCount: number;
  lowStockCount: number;
  followerCount: number;
  storeViewCount: number;
}

export interface VendorDashboardRecentOrder {
  id: number;
  orderNumber: string;
  productNameSnapshot: string;
  total: string;
  vendorStatus: string;
  createdAt: string;
  customerName: string;
}

export interface DailySalesPoint {
  date: string;
  total: string;
}

export interface OrderStatusCount {
  status: string;
  count: number;
}

// bkz. kullanıcı isteği (mockup): istatistik kartlarının yanında önceki
// döneme göre değişim yüzdesi - null, ya önceki dönemde veri olmadığı
// (bölme sıfıra) ya da (ziyaretçi sayısı gibi) hiç hesaplanamayan bir
// metrik olduğu anlamına gelir; asla 0 ile karıştırılmamalı.
export interface PeriodComparison {
  revenueChangePercent: number | null;
  orderCountChangePercent: number | null;
}

export interface VendorDashboardData {
  stats: VendorDashboardStats;
  recentOrders: VendorDashboardRecentOrder[];
  salesTimeSeries: DailySalesPoint[];
  orderStatusBreakdown: OrderStatusCount[];
  periodComparison: PeriodComparison;
}

export interface VendorPayout {
  id: number;
  vendorId: number;
  amount: string;
  iban: string | null;
  accountHolder: string | null;
  note: string | null;
  status: "pending" | "paid" | "rejected";
  requestedAt: string;
  processedAt: string | null;
  rejectionReason: string | null;
  transferReference: string | null;
  // Ödeme dönemi ("2026-12-A" gibi); 0090 öncesi elle taleplerde null.
  periodKey?: string | null;
  // Talep oluşurken mahsup edilen kesinti toplamı.
  deductedAmount?: string;
  // true = zamanlayıcının oluşturduğu dönem hakedişi, false = satıcı talebi.
  automatic?: boolean;
}

export interface AdminProfile {
  id: number;
  username: string;
  fullName: string;
  mfaEnabled: boolean;
}

export interface AdminLoginResponse {
  mfaRequired?: true;
  mfaEnrollmentRequired?: true;
}

export interface AdminMfaSetup {
  secret: string;
  otpauthUri: string;
  qrCodeDataUrl: string;
}

export interface AdminMfaEnableResponse {
  admin: AdminProfile;
  recoveryCodes: string[];
}

export interface AdminVendorRow {
  id: number;
  storeName: string;
  storeSlug: string;
  email: string;
  fullName: string;
  phone: string | null;
  taxId: string | null;
  taxOffice: string | null;
  legalAddress: string | null;
  legalCity: string | null;
  legalDistrict: string | null;
  status: "pending" | "active" | "suspended" | "banned";
  vendorType: "business" | "individual";
  isVerified: boolean;
  createdAt: string;
  commissionRate: string | null;
  productCount: string;
  pendingProductCount: string;
}

export interface AdminVendorsResponse {
  vendors: AdminVendorRow[];
  counts: Record<string, number>;
  typeCounts: Record<string, number>;
}

export interface AdminPayoutRow {
  id: number;
  vendorId: number;
  vendorStoreName: string;
  amount: string;
  iban: string | null;
  accountHolder: string | null;
  note: string | null;
  status: "pending" | "paid" | "rejected";
  requestedAt: string;
  processedAt: string | null;
  rejectionReason: string | null;
  transferReference: string | null;
  periodKey?: string | null;
  deductedAmount?: string;
}

export interface AdminFinanceStats {
  platformGrossRevenue: string;
  platformCommissionRevenue: string;
  vendorNetEarnings: string;
  pendingPayoutTotal: string;
  paidPayoutTotal: string;
  vendorBalanceTotal: string;
  // Havuzda (escrow) tutulan, henüz ödenebilir olmayan net hakediş.
  escrowHeldTotal?: string;
  // Henüz mahsup edilmemiş satıcı kesintileri (ceza, AI bedeli...).
  openAdjustmentsTotal?: string;
}

export interface AdminVendorFinanceSummary {
  id: number;
  storeName: string;
  storeSlug: string;
  logo: string | null;
  bankIban: string | null;
  walletBalance: string;
  grossRevenue: string;
  netEarnings: string;
  totalPaid: string;
  productCount: number;
  avgRating: string | null;
  lowStockCount: number;
}

export interface AdminFinanceOverview {
  stats: AdminFinanceStats;
  vendorSummaries: AdminVendorFinanceSummary[];
}

export interface AdminPage {
  id: number;
  slug: string;
  title: string;
  content: string;
  showInFooter: boolean;
  sortOrder: number;
  updatedAt: string;
}

export interface FooterPage {
  slug: string;
  title: string;
}

// bkz. denetim raporu madde 4: /site-stats'ten gelen gerçek platform
// sayaçları - "binlerce ürün/milyonlarca müşteri" gibi sabit pazarlama
// metinlerinin yerine.
export interface SiteStats {
  activeVendors: number;
  activeProducts: number;
  customers: number;
  defaultCommissionRate: number;
  // Kategoriye göre platform komisyonu (slug null = diğer tüm kategoriler).
  commissionTable?: CommissionTableRow[];
}

export interface CommissionTableRow {
  slug: string | null;
  label: string;
  rate: number;
}

export interface SiteSettings {
  site_name?: string;
  site_email?: string;
  site_phone?: string;
  site_whatsapp?: string;
  site_instagram?: string;
  site_facebook?: string;
  site_address?: string;
  footer_about?: string;
  site_logo?: string;
  color_primary?: string;
  color_primary_dark?: string;
  color_secondary?: string;
  color_accent?: string;
  shipping_cost?: string;
  free_shipping_limit?: string;
  meta_title?: string;
  meta_description?: string;
  contact_intro?: string;
  contact_hours?: string;
  ga_measurement_id?: string;
  gtm_container_id?: string;
  meta_pixel_id?: string;
  hero_height_desktop?: string;
  hero_height_mobile?: string;
  hero_interval_ms?: string;
}

export interface AdminSlider {
  id: number;
  image: string;
  linkUrl: string | null;
  title: string | null;
  subtitle: string | null;
  buttonText: string | null;
  textColor: string | null;
  textPosition: string | null;
  sortOrder: number;
  isActive: boolean;
}

export interface AdminPromoBanner {
  id: number;
  title: string;
  image: string;
  linkUrl: string | null;
  linkType: "url" | "category" | "vendor" | "all_vendors" | "collection";
  animStyle: string | null;
  subtitle: string | null;
  buttonText: string | null;
  textColor: string | null;
  rotateSeconds: number | null;
  sortOrder: number;
  isActive: boolean;
  vendorId: number | null;
  status: "pending" | "approved" | "rejected";
  rejectionNote: string | null;
}

export interface PublicVendorListItem {
  id: number;
  storeName: string;
  storeSlug: string;
  logo: string | null;
  coverImage: string | null;
  isVerified: boolean;
  createdAt: string;
  productCount: number;
  followerCount: number;
  // bkz. mağaza UI denetimi VU-1: Postgres AVG (NUMERIC) node-postgres'ten
  // string olarak gelir ("4.5000"); gösterirken Number() ile çevrilmeli.
  avgRating: number | string | null;
}

export interface SearchMatches {
  categories: { id: number; name: string; slug: string }[];
  vendors: { id: number; storeName: string; storeSlug: string; logo: string | null }[];
}

export interface PublicVendorReview {
  id: number;
  rating: number;
  comment: string | null;
  createdAt: string;
  customerName: string;
}

export interface AdminVendorReviewRow {
  id: number;
  vendorId: number;
  vendorStoreName: string;
  rating: number;
  comment: string | null;
  createdAt: string;
  customerName: string;
}

export interface AdminVendorComplaintRow {
  id: number;
  vendorId: number;
  vendorStoreName: string;
  customerName: string;
  reason: string;
  message: string;
  status: "pending" | "reviewed" | "dismissed";
  adminNote: string | null;
  createdAt: string;
}

export interface PublicVendorProfile {
  id: number;
  storeName: string;
  storeSlug: string;
  logo: string | null;
  storeLayout: VendorStoreLayoutSection[];
  isFollowing: boolean;
  isVerified: boolean;
  vendorType: "business" | "individual";
  reviewSummary: { average: number | null; total: number };
  about: string | null;
  coverImage: string | null;
  city: string | null;
  whatsapp: string | null;
  instagram: string | null;
  facebook: string | null;
  twitter: string | null;
  youtube: string | null;
  tiktok: string | null;
  website: string | null;
  // bkz. mağaza UI denetimi VU-13: satıcının panelde girdiği SEO alanları.
  seoTitle?: string | null;
  seoDescription?: string | null;
  productCount: number;
  followerCount: number;
  createdAt: string;
  successRate: number | null;
  // bkz. denetim raporu madde 14: ham satış sayısı - önceden sadece
  // türetilmiş successRate gösteriliyordu.
  salesCount: number;
  answeredQuestionCount: number;
  // Yalnız satıcının kendi önizlemesinde (mağaza henüz herkese açık değil).
  ownerPreview?: boolean;
  ownerPreviewStatus?: "pending" | "suspended";
}

export interface VendorPromoBanner {
  id: number;
  title: string;
  image: string;
  linkUrl: string | null;
  subtitle: string | null;
  buttonText: string | null;
  textColor: string | null;
  extraImages?: string[];
  resolvedLink?: string | null;
  rotateSeconds?: number | null;
  animStyle?: string | null;
}

export interface PublicVendorCollection {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  coverImage: string | null;
  seoTitle?: string | null;
  seoDescription?: string | null;
}

export interface VendorStorefront {
  vendor: PublicVendorProfile;
  products: ProductListResponse;
}

export interface ProductReview {
  hasPhoto?: boolean;
  id: number;
  rating: number;
  comment: string | null;
  createdAt: string;
  customerName: string;
  vendorReply: string | null;
}

export interface VendorReview {
  id: number;
  productId: number;
  productName: string;
  rating: number;
  comment: string | null;
  status: "pending" | "approved" | "rejected";
  vendorReply: string | null;
  createdAt: string;
  customerName: string;
}

export interface AdminQuestionRow {
  id: number;
  productId: number;
  productName: string;
  productSlug: string;
  vendorStoreName: string;
  question: string;
  answer: string | null;
  createdAt: string;
  customerName: string;
}

export interface ProductReviewsResponse {
  reviews: ProductReview[];
  summary: { average: number | null; total: number };
}

export interface ProductQuestion {
  id: number;
  question: string;
  answer: string | null;
  createdAt: string;
  customerName: string;
  // bkz. denetim raporu madde 18: "Faydalı soru-cevapların ürün sayfasında
  // yayınlanması" - en faydalı bulunanlar önce sıralanır.
  helpfulCount?: number;
  hasVoted?: boolean;
}

export interface AdminPendingReview {
  hasPhoto?: boolean;
  id: number;
  productId: number;
  productName: string;
  productSlug: string;
  vendorStoreName: string;
  rating: number;
  comment: string | null;
  vendorReply: string | null;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
  customerName: string;
}

export interface VendorQuestion {
  id: number;
  productId: number;
  productName: string;
  question: string;
  answer: string | null;
  createdAt: string;
  customerName: string;
}

export interface VendorRefund {
  id: number;
  orderItemId: number;
  reason: string;
  photos: string[];
  status: "pending" | "approved" | "rejected" | "item_received" | "refunding" | "refunded";
  vendorNote: string | null;
  returnTrackingCarrier: string | null;
  returnTrackingNumber: string | null;
  returnShippedAt: string | null;
  receivedByVendorAt: string | null;
  refundedAt: string | null;
  requestedAt: string;
  source: RefundSource;
  productNameSnapshot: string;
  orderNumber: string;
  customerEmail?: string | null;
  // Yönetici satıcı adına karar verdiyse gerekçesi.
  adminNote?: string | null;
}

export interface PublicCollectionSummary {
  id: number;
  slug: string;
  href: string;
  title: string;
  subtitle: string | null;
  coverImage: string | null;
  vendorName?: string;
}

export interface ResolvedHomepageCollection extends PublicCollectionSummary {
  title: string;
  subtitle: string | null;
  textColor: string | null;
  linkUrl: string | null;
  products: ProductListItem[];
  sortOrder: number;
}

export interface ResolvedHomepageSectionBanner {
  id: number;
  title: string;
  image: string;
  linkUrl: string | null;
  linkType?: "url" | "category" | "vendor";
  animStyle?: string | null;
  resolvedLink?: string | null;
  subtitle: string | null;
  buttonText: string | null;
  textColor: string | null;
  rotateSeconds?: number | null;
  extraImages?: string[];
}

export interface AdminPromoBannerImage {
  id: number;
  bannerId: number;
  image: string;
  sortOrder: number;
}

export interface ResolvedHomepageSection {
  id: number;
  title: string;
  algoType: string;
  sortOrder: number;
  subtitle?: string;
  titleColor?: string;
  titleFont?: "display" | "sans" | "italic";
  animStyle?: "fade-up" | "zoom-in" | "slide-left" | "fade";
  bgStyle?: "plain" | "alt";
  subtitleColor?: string;
  bgColor?: string;
  bannerLayout?: "grid" | "stack";
  showTitle?: boolean;
  seoSlug?: string | null;
  endsAt?: string;
  categorySlug?: string;
  saleOnly?: boolean;
  listHref?: string;
  products: ProductListItem[];
  banners?: ResolvedHomepageSectionBanner[];
}

export interface AdminHomepageCollection {
  id: number;
  title: string;
  subtitle: string | null;
  textColor: string | null;
  linkType: "category" | "vendor" | "url" | "all_vendors" | "collection" | null;
  linkValue: string | null;
  sortOrder: number;
  isActive: boolean;
}

export interface HomepageCollectionProductRow {
  id: number;
  name: string;
  slug: string;
  basePrice: string;
  sortOrder: number;
  membershipId: number;
}

export interface AdminHomepageSection {
  id: number;
  title: string;
  algoType: string;
  config: Record<string, unknown>;
  sortOrder: number;
  isActive: boolean;
  seoSlug: string | null;
}

export type SearchSuggestion =
  | {
      kind: "product";
      id: number;
      name: string;
      slug: string;
      basePrice: string;
      minPrice?: string;
      maxPrice?: string;
      categorySlug: string;
      primaryImageUrl: string | null;
    }
  | { kind: "category"; id: number; name: string; slug: string }
  | { kind: "vendor"; id: number; storeName: string; storeSlug: string; logo: string | null };

export interface AdminCategory {
  id: number;
  parentId: number | null;
  name: string;
  slug: string;
  icon: string | null;
  iconColor: string | null;
  image: string | null;
  sortOrder: number;
  isActive: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  seoKeywords: string | null;
  productCount: number;
  childCount: number;
}

// bkz. denetim raporu: "Marka yönetimi".
export interface AdminBrand {
  id: number;
  name: string;
  slug: string;
  isActive: boolean;
  createdAt: string;
}

// bkz. denetim raporu: "İşlem logları".
export interface AdminAuditLogEntry {
  id: number;
  action: string;
  entityType: string;
  entityId: number | null;
  summary: string;
  createdAt: string;
  adminName: string;
}

export interface AdminProductRow {
  id: number;
  name: string;
  slug: string;
  basePrice: string;
  compareAtPrice: string | null;
  status: "draft" | "pending" | "active" | "inactive" | "rejected";
  viewCount: number;
  createdAt: string;
  // Daha önce yayınlanmış ürün onay bekliyorsa: değişiklik sonrası yeniden inceleme.
  firstPublishedAt?: string | null;
  vendorId: number;
  vendorStoreName: string;
  vendorSlug: string;
  categoryName: string;
  image: string | null;
  totalStock: number;
  hasVariants: boolean;
  favoriteCount: number;
}

export interface AdminCustomerRow {
  id: number;
  email: string;
  fullName: string;
  phone: string | null;
  emailVerifiedAt: string | null;
  createdAt: string;
  isGuest: boolean;
  orderCount: number;
  city: string | null;
  district: string | null;
  totalSpent: string;
}

export interface AdminOrderRow {
  id: number;
  orderNumber: string;
  status: string;
  paymentStatus: string;
  total: string;
  createdAt: string;
  customerName: string;
  customerEmail: string;
  // Takılan PTT gönderisi var mı (satıcı denetimi I4).
  pttAttention?: boolean;
}

export interface AdminOrderDetail extends AdminOrderRow {
  paymentProvider: string;
  subtotal: string;
  discountAmount: string;
  shippingFee: string;
  shippingAddress: Record<string, unknown>;
  orderNote: string | null;
  items: {
    id: number;
    productNameSnapshot: string;
    variantLabel: string | null;
    unitPrice: string;
    quantity: number;
    total: string;
    vendorStatus: string;
    vendorStoreName: string;
    productId: number;
    trackingCarrier: string | null;
    trackingNumber: string | null;
    shippedAt: string | null;
    // bkz. satıcı denetimi VB-1/VB-5: PTT kayıt durumu (shipment yoksa null).
    shipmentProviderStatus: string | null;
    // PTT'nin son hata/uyarı notu (ör. PTT_RETURNED: gönderi iade edildi).
    shipmentProviderLastError?: string | null;
    shipmentProviderLastErrorText?: string | null;
    pttAttention?: boolean;
    inPttPackage?: boolean;
    paidAmount?: string | null;
    campaignDiscount?: string;
    // Bu kaleme yazılmış satıcı kesintileri (geç kargo / aldatıcı satış cezası).
    adjustments?: AdminItemAdjustment[];
  }[];
}

export interface AdminItemAdjustment {
  id: number;
  orderItemId: number | null;
  kind: "late_shipment_penalty" | "deception_penalty" | "ai_usage" | "refund_clawback" | "manual";
  amount: string;
  status: "open" | "settled" | "reversed";
  reason: string;
  createdAt: string;
}

export const VENDOR_ADJUSTMENT_KIND_LABEL: Record<AdminItemAdjustment["kind"], string> = {
  late_shipment_penalty: "Geç kargo cezası",
  deception_penalty: "Aldatıcı satış cezası",
  ai_usage: "Yapay zekâ kullanım bedeli",
  refund_clawback: "İade geri alımı",
  manual: "Elle kesinti",
};

export const VENDOR_ADJUSTMENT_STATUS_LABEL: Record<AdminItemAdjustment["status"], string> = {
  open: "Mahsup bekliyor",
  settled: "Hakedişten düşüldü",
  reversed: "İptal edildi",
};

// POST /admin/order-items/:id/cancel yanıtı.
export interface AdminCancelOrderItemResult {
  item: { id: number; vendorStatus: string; cancelledAt: string | null };
  warning: string | null;
}

export interface AdminDashboardStats {
  totalRevenue: string;
  totalOrders: number;
  totalActiveProducts: number;
  totalCustomers: number;
  pendingOrders: number;
  lowStockCount: number;
}

export interface AdminDashboardRecentOrder {
  id: number;
  orderNumber: string;
  status: string;
  total: string;
  createdAt: string;
  customerName: string;
}

export interface AdminDashboardLowStockProduct {
  id: number;
  name: string;
  basePrice: string;
  totalStock: number;
  primaryImageUrl: string | null;
}

export interface AdminDashboardMostViewedProduct {
  id: number;
  name: string;
  basePrice: string;
  viewCount: number;
  vendorStoreName: string;
  primaryImageUrl: string | null;
}

export interface AdminDashboardData {
  stats: AdminDashboardStats;
  recentOrders: AdminDashboardRecentOrder[];
  lowStockProducts: AdminDashboardLowStockProduct[];
  mostViewedProducts: AdminDashboardMostViewedProduct[];
  salesTimeSeries: DailySalesPoint[];
  orderStatusBreakdown: OrderStatusCount[];
  periodComparison: PeriodComparison;
}

// bkz. kullanıcı isteği: "admin panelden anlık sitede kaç kişi var
// görebilmeliyim ve bunun gibi bir çok detayı analizi ... hangi üründe
// nerde kaç saniye duruldu hangilerine en çok tıklanıldı" - GET
// /admin/dashboard/live (bkz. live-analytics-panel.tsx, periyodik çekilir).
export interface AdminLiveActivePage {
  path: string;
  count: number;
}

export interface AdminLiveProductStat {
  productId: number;
  productName: string;
  primaryImageUrl: string | null;
  categoryName: string;
  categorySlug: string;
  count?: number;
  quantity?: number;
  avgSeconds?: number;
}

export interface AdminLiveTopCategory {
  categoryName: string;
  categorySlug: string;
  totalViews: number;
}

export interface AdminLiveTodaySummary {
  orders: number;
  revenue: string;
  newCustomers: number;
}

export interface AdminDashboardLiveData {
  onlineNow: number;
  activePages: AdminLiveActivePage[];
  visitorsToday: number;
  visitorsLast7Days: { date: string; count: number }[];
  topViewedToday: AdminLiveProductStat[];
  topPurchasedToday: AdminLiveProductStat[];
  topCategoriesToday: AdminLiveTopCategory[];
  avgDwellToday: AdminLiveProductStat[];
  todaySummary: AdminLiveTodaySummary;
}

// bkz. kullanıcı isteği (2026-08-02): "kategoriler sayfalar koleksiyonlar
// mağazalar kampanyalar ... çok önemli bunlar ... bu datalar kaydedilsin" -
// GET /admin/content-analytics?period=day|week|month (bkz.
// icerik-analitigi/page.tsx). content-analytics.repository.ts'teki
// HydratedContentStat ile birebir aynı şekil.
export interface AdminContentStat {
  contentId: number;
  name: string;
  subtitle: string | null;
  href: string | null;
  primaryImageUrl: string | null;
  total: number;
  count: number;
}

export interface AdminBannerStat {
  id: number;
  title: string;
  image: string;
  views: number;
  clicks: number;
}

export interface AdminContentAnalyticsData {
  period: "day" | "week" | "month";
  products: {
    views: AdminContentStat[];
    purchases: AdminContentStat[];
    favorites: AdminContentStat[];
    cartAdds: AdminContentStat[];
    dwell: AdminContentStat[];
  };
  categories: AdminContentStat[];
  collections: AdminContentStat[];
  vendors: AdminContentStat[];
  homepageSections: { views: AdminContentStat[]; dwell: AdminContentStat[] };
  banners: AdminBannerStat[];
  searchQueries: { query: string; count: number }[];
}

// customer: müşteri iade talebi; vendor_cancel: satıcının ödenmiş kalemi
// kargolamadan iptal etmesiyle açılan iade yükümlülüğü (iade kargosu yok).
export type RefundSource = "customer" | "vendor_cancel" | "admin" | "customer_cancel";

export interface AdminRefundRow {
  id: number;
  reason: string;
  photos: string[];
  status: "pending" | "approved" | "rejected" | "item_received" | "refunding" | "refunded";
  vendorNote: string | null;
  adminNote: string | null;
  returnTrackingCarrier: string | null;
  returnTrackingNumber: string | null;
  returnShippedAt: string | null;
  receivedByVendorAt: string | null;
  refundedAt: string | null;
  requestedAt: string;
  vendorStoreName: string;
  customerName: string;
  orderNumber: string;
  productNameSnapshot: string;
  total: string;
  source: RefundSource;
  // iyzico'nun bu kalem için tahsil ettiği tutar (eski siparişlerde null).
  paidAmount: string | null;
  // "refunding" iken istenen, "refunded" iken iyzico'nun onayladığı tutar.
  refundedAmount: string | null;
  // Bu iade isteğinin iyzico conversationId'si (panelde arama için).
  providerRefundRef: string | null;
  // "Parayı İade Et" ile gönderilecek (ya da gönderilmiş) tutar.
  refundAmount: string;
}

// Ödeme sepeti v2: satıcının son kalemi iptal/iade olunca müşteriye iade
// edilen kargo ücreti (bkz. API orders/shipping-refunds.repository.ts).
export interface AdminShippingRefundRow {
  id: number;
  orderNumber: string;
  vendorStoreName: string;
  customerName: string;
  amount: string;
  paidAmount: string | null;
  refundStatus: "pending" | "refunding" | "refunded";
  refundRequestedAt: string | null;
  refundedAmount: string | null;
  providerRefundRef: string | null;
  refundedAt: string | null;
  // Gönderilecek (ya da gönderilmiş) kargo ücreti iadesi.
  refundAmount: string;
}

export interface AdminOrphanedPayment {
  id: number;
  orderId: number | null;
  status: string;
  payload: {
    orderNumber?: string;
    paymentId?: string | null;
    paidPrice?: string | null;
    orderPaymentStatus?: string;
    detectedAt?: string;
    detectedBy?: "callback" | "postmortem";
    verified?: boolean;
  };
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  orderNumber: string | null;
  orderStatus: string | null;
  orderPaymentStatus: string | null;
  orderTotal: string | null;
}

export interface ContactMessage {
  id: number;
  name: string;
  email: string;
  message: string;
  isRead: boolean;
  createdAt: string;
}

export interface AdminSiteFeedbackRow {
  id: number;
  customerId: number | null;
  rating: number | null;
  category: string | null;
  message: string;
  pageUrl: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface VendorConversation {
  vendorId: number;
  vendorStoreName: string;
  vendorLogo: string | null;
  unreadCount: number;
  lastMessage: string | null;
  lastSender: "admin" | "vendor" | null;
  lastMessageAt: string | null;
}

export interface ThreadMessage {
  id: number;
  vendorId: number;
  sender: "admin" | "vendor";
  message: string;
  isRead: boolean;
  createdAt: string;
}

export interface CustomerThreadMessage {
  id: number;
  vendorId: number;
  customerId: number;
  sender: "customer" | "vendor";
  message: string;
  isRead: boolean;
  createdAt: string;
}

export interface VendorSideCustomerConversation {
  customerId: number;
  customerName: string;
  unreadCount: number;
  lastMessage: string | null;
  lastMessageAt: string | null;
}

export interface CustomerSideVendorConversation {
  vendorId: number;
  vendorStoreName: string;
  vendorStoreSlug: string;
  vendorLogo: string | null;
  unreadCount: number;
  lastMessage: string | null;
  lastMessageAt: string | null;
}

export interface VendorNotification {
  id: number;
  vendorId: number;
  type: string;
  title: string;
  message: string | null;
  link: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface CustomerNotification {
  id: number;
  customerId: number;
  type: string;
  title: string;
  message: string | null;
  link: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface VendorCollection {
  id: number;
  vendorId: number;
  name: string;
  slug: string;
  description: string | null;
  coverImage: string | null;
  sortOrder: number;
  isActive: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  createdAt: string;
}

export interface VendorCollectionProduct {
  id: number;
  productId: number;
  name: string;
  slug: string;
  basePrice: string;
  sortOrder: number;
  imageUrl: string | null;
}

export interface VendorStoreLayoutSection {
  type: "collections" | "products" | "about" | "slider" | "social" | "discount" | "favorites" | "recently_viewed";
  visible: boolean;
}

export interface VendorStoreSlide {
  id: number;
  image: string;
  title: string | null;
  subtitle: string | null;
  buttonText: string | null;
  linkUrl: string | null;
  sortOrder: number;
}

export interface VendorSocialPost {
  id: number;
  platform: "instagram" | "tiktok" | "youtube";
  postUrl: string;
  image: string | null;
  caption: string | null;
  sortOrder: number;
}

export interface VendorReportData {
  totalRevenue: string;
  netEarnings: string;
  monthRevenue: string;
  totalOrders: number;
  totalQuantity: number;
  monthlySales: { month: string; total: string }[];
  topProducts: { productId: number; name: string; totalQuantity: number; totalRevenue: string }[];
}

export interface BulkImportRowResult {
  row: number;
  name: string;
  status: "created" | "skipped" | "valid"; // "valid" = dryRun önizlemede eklenmeye hazır
  reason?: string;
  // bkz. listeleme denetimi PL-12: satırı atlatmayan düzeltmeler (ör. yok
  // sayılan eski fiyat).
  warnings?: string[];
  changes?: { basePrice: string; stock: number; sizes: string[]; category: string };
  modelCode?: string;
  imageErrors?: { color: string | null; slot: number; message: string }[];
  trendyolPreview?: {
    variants: {
      size?: string;
      color?: string;
      barcode?: string;
      supplierStockCode?: string;
      stock: number;
      priceOverride?: string;
      sourceRow: number;
      stockMissing: boolean;
    }[];
    images: { color: string | null; slot: number; source: string }[];
  };
}
