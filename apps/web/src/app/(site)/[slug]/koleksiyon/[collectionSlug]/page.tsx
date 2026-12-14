import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { apiFetch } from "@/lib/api";
import { SITE_ORIGIN } from "@/lib/env";
import type { ProductListItem, PublicVendorCollection, PublicVendorProfile } from "@/lib/types";
import CollectionDetail from "@/components/collection-detail";

interface Props {
  params: Promise<{ slug: string; collectionSlug: string }>;
}

interface CollectionStorefront {
  vendor: PublicVendorProfile;
  collection: PublicVendorCollection;
  total: number; nextCursor: string | null;
  products: ProductListItem[];
}

async function getCollection(slug: string, collectionSlug: string): Promise<CollectionStorefront | null> {
  const res = await apiFetch(`/vendors/${slug}/koleksiyon/${collectionSlug}?offset=0`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Mağaza koleksiyonu yüklenemedi");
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

  return <CollectionDetail name={collection.name} description={collection.description} coverImage={collection.coverImage}
    endpoint={`/vendors/${encodeURIComponent(slug)}/koleksiyon/${encodeURIComponent(collectionSlug)}`} total={data.total} nextCursor={data.nextCursor} products={products} parentHref={`/${vendor.storeSlug}`} parentLabel={vendor.storeName} />;
}
