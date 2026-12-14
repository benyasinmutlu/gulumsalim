import Link from "next/link";
import ProductListingGrid from "./product-listing-grid";
import StorefrontProductImage from "@/components/storefront-product-image";
import type { ProductListItem } from "@/lib/types";

export const collectionFallback = "/category-images/category-elbiseler.jpg";

export default function CollectionDetail({
  name, description, coverImage, products, parentHref, parentLabel, endpoint, total, nextCursor,
}: {
  name: string;
  description?: string | null;
  coverImage?: string | null;
  products: ProductListItem[];
  endpoint?: string;
  total?: number;
  nextCursor?: string | null;
  parentHref: string;
  parentLabel: string;
}) {
  const image = coverImage ?? products.find((product) => product.primaryImageUrl)?.primaryImageUrl ?? collectionFallback;

  return (
    <main className="main-content collection-page">
      <div className="container-hero">
        <nav className="collection-breadcrumb" aria-label="Sayfa konumu">
          <Link href="/">Ana Sayfa</Link><span aria-hidden="true">/</span>
          <Link href={parentHref}>{parentLabel}</Link>
        </nav>
        <header className="collection-heading collection-hero">
          <div>
            <h1>{name}</h1>
            {description && <p>{description}</p>}
          </div>
          <div className="collection-hero-media">
            <StorefrontProductImage src={image} alt="" loading="eager" />
          </div>
        </header>
        {products.length === 0 ? <p className="empty-state">Bu koleksiyonda henüz satışa açık ürün yok.</p> : (
          <section aria-label="Koleksiyon ürünleri">
            <p className="compact-list-heading">{name} · {total ?? products.length} ürün</p>
            <ProductListingGrid key={endpoint} collection={endpoint} params={{}} initialItems={products} initialCursor={nextCursor ?? null} />
          </section>
        )}
      </div>
    </main>
  );
}
