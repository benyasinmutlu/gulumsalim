import Link from "next/link";
import { productUrl, type ProductListItem } from "../lib/types";
import QuickAddButton from "./quick-add-button";
import FavoriteButton from "./favorite-button";
import ProductCardImage from "./product-card-image";
import StarRating from "./star-rating";
import ProductCampaignBadge from "./product-campaign-badge";

const NEW_THRESHOLD_MS = 14 * 24 * 60 * 60 * 1000;

// gulumsalim.com'daki renderProductCardHTML()'in birebir karşılığı: rozet
// sırası her zaman İNDİRİM yüzdesi + YENİ, "Çok Satan"/"Ücretsiz Kargo" gibi
// eski sitede olmayan rozetler kasıtlı olarak yok.
export default function ProductCard({
  product,
  initialFavorited,
}: {
  product: ProductListItem;
  initialFavorited?: boolean;
}) {
  // bkz. listeleme denetimi PL-5: eski fiyat yalnız güncel fiyattan gerçekten
  // yüksekse gösterilir (feed kampanyası bitince "200 ₺ ~~150 ₺~~" çıkıyordu).
  const hasOldPrice = product.compareAtPrice !== null && Number(product.compareAtPrice) > Number(product.basePrice);
  const discountPercent = hasOldPrice
    ? Math.round((1 - Number(product.basePrice) / Number(product.compareAtPrice)) * 100)
    : null;
  // Server component'te istek anına göre hesaplanır; istemcide yeniden
  // hesaplanmadığı için hydration farkı üretmez.
  // eslint-disable-next-line react-hooks/purity
  const isNew = Date.now() - new Date(product.createdAt).getTime() < NEW_THRESHOLD_MS;
  const detailHref = productUrl(product);
  const images = product.imageUrls?.length ? product.imageUrls : product.primaryImageUrl ? [product.primaryImageUrl] : [];

  return (
    <div className="product-card">
      <div className="product-image">
        {images.length > 0 ? (
          <ProductCardImage href={detailHref} images={images} alt={product.name} />
        ) : (
          <Link href={detailHref} className="product-image-fallback">
            {product.name.charAt(0)}
          </Link>
        )}
        <div className="product-badges">
          <ProductCampaignBadge productId={product.id} categorySlug={product.categorySlug} vendorSlug={product.vendorSlug} />
          {discountPercent !== null && discountPercent > 0 && (
            <span className="badge badge-sale badge-sale-pulse">%{discountPercent} İNDİRİM</span>
          )}
          {isNew && <span className="badge badge-new">YENİ</span>}
          {product.isSecondHand && <span className="badge badge-secondhand">2. EL</span>}
        </div>
        <FavoriteButton productId={product.id} initialFavorited={initialFavorited} />
        <div className="product-actions-overlay">
          <QuickAddButton productId={product.id} productSlug={product.slug} productHref={detailHref} />
          <Link href={detailHref} className="product-action-btn" title="Detay">
            <i className="fas fa-eye" />
          </Link>
        </div>
      </div>
      <div className="product-info">
        <div className="product-category">
          <span>{product.vendorStoreName}</span>
          {product.vendorIsIndividual && <span className="badge-individual-tag">Bireysel Satıcı</span>}
        </div>
        <h3 className="product-name">
          <Link href={detailHref}>{product.name}</Link>
        </h3>
        {/* bkz. kullanıcı isteği (tasarım brief'i, 2026-08-02): "Ürün kartı:
            görsel, başlık, fiyat, yıldızlı rating, indirim etiketi" -
            veri zaten API'den geliyordu (avgRating/reviewCount), sadece
            kartta hiç gösterilmiyordu. Değerlendirmesi olmayan ürünlerde
            hiç render edilmiyor (0 yıldız yanıltıcı olurdu). */}
        {product.avgRating !== null && product.reviewCount > 0 && (
          <div className="product-rating">
            <StarRating value={product.avgRating} size={12} />
            <span className="product-rating-count">({product.reviewCount})</span>
          </div>
        )}
        <div className="product-price">
          <span className="price-current">
            {Number(product.basePrice).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺
          </span>
          {hasOldPrice && (
            <span className="price-old">
              {Number(product.compareAtPrice).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺
            </span>
          )}
        </div>
        {/* bkz. kullanıcı isteği: "YAYINLANAN HİÇ BİR ÜRÜNDE KAÇ KERE
            SEPETE EKLENDİĞİ KAÇ KERE FAVORİLENDİĞİ KAÇ KERE BAKILDIĞINI
            GÖSTERME" - görüntülenme/favori/sepet sayaçları kaldırıldı,
            sadece satın alma sayısı (varsa) gösterilmeye devam eder. */}
        {product.purchaseCount > 0 && (
          <div className="product-social-proof">
            <span title={`${product.purchaseCount} kişi satın aldı`}>
              <i className="fas fa-shopping-bag" /> {product.purchaseCount}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
