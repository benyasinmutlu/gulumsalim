import Community from "@/components/community";
import Link from "next/link";
import type { Metadata } from "next";
import { apiFetchJson } from "@/lib/api";
import { collectionFallback } from "@/components/collection-detail";
import StorefrontProductImage from "@/components/storefront-product-image";
import type { PublicCollectionSummary } from "@/lib/types";

export const metadata: Metadata = { title: "Koleksiyonlar | Gülüm Şalım" };

export default async function CollectionsPage() {
  const collections = await apiFetchJson<PublicCollectionSummary[]>("/collections");
  return (
    <main className="main-content collection-page">
      <div className="container-hero">
        <nav className="collection-breadcrumb" aria-label="Sayfa konumu"><Link href="/">Ana Sayfa</Link></nav>
        <header className="collection-heading">
          <h1>Koleksiyonlar</h1>
          <p>Gülüm Şalım seçkilerini ve mağazaların koleksiyonlarını keşfet.</p>
        </header>
        {collections.length === 0 ? <p className="empty-state">Şu anda yayında koleksiyon yok.</p> : (
          <ul className="collection-directory" aria-label="Yayındaki koleksiyonlar">
            {collections.map((collection) => (
              <li key={collection.href}>
                <Link href={collection.href} className="collection-card">
                  <div className="collection-card-media">
                    <StorefrontProductImage src={collection.coverImage ?? collectionFallback} alt="" loading="lazy" />
                  </div>
                  <div className="collection-card-copy">
                    {collection.vendorName && <small>{collection.vendorName}</small>}
                    <h2>{collection.title}</h2>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Community/>
    </main>
  );
}
