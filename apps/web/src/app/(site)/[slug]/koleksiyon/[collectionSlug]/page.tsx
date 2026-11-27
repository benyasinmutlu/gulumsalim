import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { apiFetch } from "@/lib/api";
import { SITE_ORIGIN } from "@/lib/env";
import type { ProductListItem, PublicVendorCollection, PublicVendorProfile } from "@/lib/types";
import ProductCard from "@/components/product-card";

interface Props {
  params: Promise<{ slug: string; collectionSlug: string }>;
}

interface CollectionStorefront {
  vendor: PublicVendorProfile;
  collection: PublicVendorCollection;
  products: ProductListItem[];
}

async function getCollection(slug: string, collectionSlug: string): Promise<CollectionStorefront | null> {
  const res = await apiFetch(`/vendors/${slug}/koleksiyon/${collectionSlug}`);
  if (!res.ok) return null;
  return res.json();
}

// gulumsalim.com'daki /{mağaza-slug}/koleksiyon/{koleksiyon-slug} temiz
// URL'inin karşılığı - satıcının kendi kurduğu koleksiyonun (bkz. satıcı
// panelindeki Koleksiyonlar) tek ürün vitrini sayfası.
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, collectionSlug } = await params;
  const data = await getCollection(slug, collectionSlug);
  if (!data) return { title: "Koleksiyon bulunamadı" };
  // bkz. mağaza UI denetimi VU-13: kök layout'un canonical'ı (anasayfa) miras
  // alınıyordu; her koleksiyon sayfası anasayfanın kopyası sayılıyordu.
  const canonical = `${SITE_ORIGIN}/${data.vendor.storeSlug}/koleksiyon/${data.collection.slug}`;
  const title = data.collection.seoTitle || `${data.collection.name} | ${data.vendor.storeName} | Gülüm Şalım`;
  const description = data.collection.seoDescription || data.collection.description || undefined;
  const image = data.collection.coverImage || data.vendor.logo;
  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      title,
      description,
      type: "website",
      url: canonical,
      ...(image ? { images: [{ url: image, alt: data.collection.name }] } : {}),
    },
  };
}

export default async function VendorCollectionPage({ params }: Props) {
  const { slug, collectionSlug } = await params;
  const data = await getCollection(slug, collectionSlug);
  if (!data) notFound();

  const { vendor, collection, products } = data;

  return (
    <main className="main-content">
      <div className="breadcrumb-bar">
        <div className="container-hero">
          <div className="breadcrumb">
            <Link href="/">Ana Sayfa</Link> <span className="sep">{">"}</span>
            <Link href={`/${vendor.storeSlug}`}>{vendor.storeName}</Link> <span className="sep">{">"}</span>
            <span className="current">{collection.name}</span>
          </div>
        </div>
      </div>

      <div className="container-hero products-page">
        <Link href={`/${vendor.storeSlug}`} className="hero-tag products-page-eyebrow">
          {vendor.storeName}
        </Link>
        <h1 className="products-page-title">{collection.name}</h1>
        {collection.description && <p className="products-page-description">{collection.description}</p>}

        {products.length === 0 ? (
          <div className="empty-state">
            <i className="fas fa-layer-group" aria-hidden />
            <p>Bu koleksiyonda henüz ürün yok.</p>
          </div>
        ) : (
          <div className="product-grid">
            {products.map((p) => (
              <ProductCard key={p.id} product={p} />
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
