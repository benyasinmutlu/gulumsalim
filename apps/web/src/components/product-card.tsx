import { productBadgeLabel } from "../lib/product-badge";
import Link from "next/link";
import { productUrl, type ProductListItem } from "../lib/types";
import QuickAddButton from "./quick-add-button";
import FavoriteButton from "./favorite-button";
import ProductCardImage from "./product-card-image";
import StarRating from "./star-rating";
import ProductCampaignBadge from "./product-campaign-badge";
import { discountBadgeText, formatPriceLabel, formatTry, priceDisplay } from "../lib/price-display";
import HomeDiscountBadge from "./home-discount-badge";


export default function ProductCard({
  product,
  initialFavorited,
  preview = false,
  eager = false,
  home = false,
}: {
  product: ProductListItem;
  initialFavorited?: boolean;
  preview?: boolean;
  eager?: boolean;
  home?: boolean;
}) {
  // bkz. listeleme denetimi PL-5: eski fiyat yalnız güncel fiyattan gerçekten
  // yüksekse gösterilir (feed kampanyası bitince "200 ₺ ~~150 ₺~~" çıkıyordu).
  // PL-13: "güncel fiyat" sepetin tahsil ettiği varyant fiyatlarıdır - fiyatı
  // seçeneğe göre değişen üründe aralık ve "%x'e varan" gösterilir.
  const price = priceDisplay(product);
  const discountText = discountBadgeText(price, "indirim")?.toLocaleUpperCase("tr-TR") ?? null;
  // Server component'te istek anına göre hesaplanır; istemcide yeniden
  // hesaplanmadığı için hydration farkı üretmez.
  const detailHref = preview ? "#preview-products" : productUrl(product);
  const galleryImages = product.imageUrls?.filter((url) => url.trim());
  const images = galleryImages?.length ? galleryImages : product.primaryImageUrl?.trim() ? [product.primaryImageUrl] : [];

  const packageUnits = product.packageUnits ?? 1;
  const stickerCount = Number(Boolean(product.badge)) + Number(packageUnits > 1);

  return (
    <div className={home ? "product-card home-product-card" : "product-card"}>
      <div className="product-image" data-stickers={stickerCount || undefined}>
        <div className="product-card-photo">
          {images.length > 0 ? (
            <ProductCardImage href={detailHref} images={images} alt={product.name} eager={eager} />
          ) : (
            <Link href={detailHref} className="product-image-fallback" aria-label={product.name}>
              {home ? "Görsel yok" : product.name.charAt(0)}
            </Link>
          )}
          {!preview && <FavoriteButton productId={product.id} initialFavorited={initialFavorited} />}
          <div className="product-actions-overlay">
            {!preview && <QuickAddButton productId={product.id} productSlug={product.slug} productHref={detailHref} />}
            <Link href={detailHref} className="product-action-btn" aria-label={`${product.name} ürün detayları`}>
              <i className="fas fa-eye" aria-hidden="true" />
            </Link>
          </div>
        </div>
        {stickerCount > 0 && (
          <div className="product-photo-stickers">
            {product.badge && <span className="product-photo-sticker" data-kind={product.badge.kind}>{productBadgeLabel(product.badge)}</span>}
            {packageUnits > 1 && <span className="product-photo-sticker" data-kind="package">{packageUnits === 3 ? "3’lü Paket" : `${packageUnits} Parçalı Paket`}</span>}
          </div>
        )}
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
        {product.proof && <small className="product-proof">{product.proof}</small>}
        <div className="product-price">
          <span className="price-current">{formatPriceLabel(price)}</span>
          {price.oldPrice !== null && <span className="price-old">{formatTry(price.oldPrice)} ₺</span>}
        </div>
        <div className="product-card-labels">
          {!preview && !product.badge && <ProductCampaignBadge productId={product.id} categorySlug={product.categorySlug} vendorSlug={product.vendorSlug} />}
          {discountText && (home && price.discountPercent !== null
            ? <HomeDiscountBadge percent={price.discountPercent} range={price.isRange} />
            : <span className="badge badge-sale badge-sale-pulse">{discountText}</span>)}
          {packageUnits === 1 && product.isSecondHand && <span className="badge badge-secondhand">2. EL</span>}
        </div>
      </div>
    </div>
  );
}
