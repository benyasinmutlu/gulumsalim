import Link from "next/link";
import { apiFetchJson } from "@/lib/api";
import type { PublicVendorListItem, VendorStorefront } from "../lib/types";
import HomeProductShelf from "./home-product-shelf";
import FollowButton from "./follow-button";
import StorefrontProductImage from "./storefront-product-image";

export type StoreSettings = { manual: boolean; ids: number[]; active: boolean; startsAt: string | null; endsAt: string | null };

export default async function PopularVendorsSection({ vendors, settings }: { vendors: PublicVendorListItem[]; settings?: StoreSettings }) {
  if (settings && !settings.active) return null;
  const ids = settings?.ids ?? [];
  const position = (id: number) => ids.includes(id) ? ids.indexOf(id) : Infinity;
  const selected = vendors.filter(v => v.productCount > 0 && (!settings?.manual || ids.includes(v.id)))
    .sort((a,b) => position(a.id) - position(b.id) || 0)
    .slice(0,10);
  if (!selected.length) return null;
  const cards = await Promise.all(selected.map(async store => {
    const data = await apiFetchJson<VendorStorefront>(`/vendors/${store.storeSlug}`).catch(() => null);
    const images = data?.products.items.filter(item => item.primaryImageUrl).slice(0,3) ?? [];
    return <article key={store.id} className="merchant-preview">
      <Link href={`/${store.storeSlug}`}>
        <div className="merchant-images">
          {store.coverImage ? <StorefrontProductImage src={store.coverImage} alt="" loading="lazy" /> :
            images.map(item => <StorefrontProductImage key={item.id} src={item.primaryImageUrl!} alt="" loading="lazy" />)}
        </div>
        <h3>{store.storeName} {store.isVerified && <i className="fas fa-circle-check" aria-label="Doğrulanmış" />}</h3>
        <p>{store.productCount} ürün {store.followerCount > 0 && ` · ${store.followerCount} takipçi`}</p>
        {store.avgRating && <p>★ {Number(store.avgRating).toFixed(1)}</p>}
      </Link>
      {data && <FollowButton vendorSlug={store.storeSlug} initialFollowing={data.vendor.isFollowing} />}
      <Link href={`/${store.storeSlug}`}>Mağazayı Gör</Link>
    </article>;
  }));
  return <section className="container-hero" id="popular-stores"><h2 className="section-title">Popüler Mağazalar</h2>
    <HomeProductShelf title="Popüler Mağazalar">{cards}<Link href="/magazalar" className="home-shelf-more">Tüm Mağazaları Gör</Link></HomeProductShelf>
  </section>;
}
