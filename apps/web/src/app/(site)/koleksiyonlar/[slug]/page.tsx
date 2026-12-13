import type { Metadata } from "next";
import { notFound } from "next/navigation";
import CollectionDetail from "@/components/collection-detail";
import { apiFetch } from "@/lib/api";
import type { ProductListItem, PublicCollectionSummary } from "@/lib/types";

type Props = { params: Promise<{ slug: string }> };
type Collection = PublicCollectionSummary & { products: ProductListItem[] };

async function getCollection(slug: string): Promise<Collection> {
  const response = await apiFetch(`/collections/${encodeURIComponent(slug)}`);
  if (response.status === 404) notFound();
  if (!response.ok) throw new Error("Koleksiyon yüklenemedi");
  return response.json();
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const collection = await getCollection(slug);
  return { title: `${collection.title} | Gülüm Şalım`, description: collection.subtitle ?? undefined };
}

export default async function HomepageCollectionPage({ params }: Props) {
  const { slug } = await params;
  const { title, subtitle, coverImage, products } = await getCollection(slug);

  return <CollectionDetail name={title} description={subtitle} coverImage={coverImage}
    products={products} parentHref="/koleksiyonlar" parentLabel="Koleksiyonlar" />;
}
