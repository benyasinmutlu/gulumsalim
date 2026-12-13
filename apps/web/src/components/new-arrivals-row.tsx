import Link from "next/link";
import type { ProductListItem } from "../lib/types";
import ProductCard from "./product-card";

export default function NewArrivalsRow({ products }: { products: ProductListItem[] }) {
  if (products.length === 0) return null;
  return (
    <section className="new-arrivals-section">
      <div className="container-hero">
        <div className="new-arrivals-header">
          <h2 className="section-title">Yeni Gelenler</h2>
          <Link href="/urunler?sort=newest" className="new-arrivals-cta" aria-label="Yeni gelen ürünlerin tümünü gör">
            Tümünü Gör <i className="fas fa-arrow-right" aria-hidden="true" />
          </Link>
        </div>
        <div className="product-grid home-product-grid">
          {products.map((p) => (
            <ProductCard key={p.id} product={p} home />
          ))}
        </div>
      </div>
    </section>
  );
}
