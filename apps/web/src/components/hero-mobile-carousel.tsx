"use client";

import Link from "next/link";
import StorefrontProductImage from "./storefront-product-image";
import type { ProductListItem } from "../lib/types";
import { productUrl } from "../lib/types";
import { formatPriceLabel, priceDisplay } from "../lib/price-display";

export default function HeroMobileCarousel({ products, preview = false }: { products: ProductListItem[]; preview?: boolean }) {
  return (
    <div className="hero-mobile-carousel">
      {products.slice(0, 2).map((p, i) => (
        <Link key={p.id} href={preview ? "#preview-products" : productUrl(p)} className="hero-mobile-carousel-tile">
          <div className="hero-mobile-carousel-tile-img-wrap">
            <StorefrontProductImage key={p.primaryImageUrl} src={p.primaryImageUrl ?? ""} alt="" loading={i === 0 ? "eager" : "lazy"} />
            {i === 0 && <span className="hero-mobile-carousel-badge">🔥 Çok Satan</span>}
          </div>
          <div className="hero-mobile-carousel-tile-body">
            <div className="hero-mobile-carousel-tile-name">{p.name}</div>
            <div className="hero-mobile-carousel-tile-price">{formatPriceLabel(priceDisplay(p))}</div>
          </div>
        </Link>
      ))}
      <Link className="hero-featured-more" href={preview ? "#preview-products" : "/urunler"}>Tüm ürünleri keşfet <span aria-hidden="true">→</span></Link>
    </div>
  );
}
