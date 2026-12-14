import Link from "next/link";
import { apiFetchJson } from "@/lib/api";
import HomeProductShelf from "./home-product-shelf";

export default async function DiscountTiers({ tiers }: { tiers?: { percent: number; image: string }[] }) {
  const options = tiers ?? [10,20,30,40,50].map(percent => ({ percent, image: `/category-images/tier-${percent}.webp` }));
  const available = await Promise.all(options.map(async ({ percent, image }) => {
    const href = `/urunler?minDiscountPercent=${percent}`;
    const result = await apiFetchJson<{ items: unknown[] }>(`/products?minDiscountPercent=${percent}&limit=1`).catch(() => null);
    return result?.items.length ? <Link key={percent} href={href} className="tier-photo" style={{backgroundImage:`url("${image}")`}}>
      <strong>%{percent}</strong> ve üzeri indirim
    </Link> : null;
  }));
  if (!available.some(Boolean)) return null;
  return <section className="container-hero discount-tiers-section">
    <h2 className="section-title">İndirim Oranına Göre Keşfet</h2>
    <HomeProductShelf title="İndirim oranları">{available}</HomeProductShelf>
  </section>;
}
