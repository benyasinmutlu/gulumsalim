import Link from "next/link";

export interface HeroCategoryShowcaseItem {
  id: number;
  name: string;
  slug: string;
  image: string;
}

export default function CategoryShowcaseStrip({ categories }: { categories: HeroCategoryShowcaseItem[] }) {
  return (
    <section className="category-strip" aria-label="Kategoriler">
      <div className="container-hero">
        <div className="category-strip-grid discovery-category-track">
          {categories.map((c) => (
            <Link key={c.id} href={`/${c.slug}`} className="category-strip-card" data-category={c.slug}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={c.image} alt="" loading="lazy" className="category-strip-img" />
              <span className="category-strip-name">{c.name}</span>
            </Link>
          ))}
          <Link href="/urunler" className="category-strip-card discovery-all-categories">Tüm Kategoriler <span aria-hidden="true">→</span></Link>
        </div>
      </div>
    </section>
  );
}
