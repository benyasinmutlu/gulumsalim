import Link from "next/link";
import { notFound } from "next/navigation";
import ProductCard from "@/components/product-card";
import { ApiError, apiFetchJson } from "@/lib/api";
import type { ResolvedHomepageSection } from "@/lib/types";

export default async function ShelfListing({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const { id } = await params;
  const { page: value } = await searchParams;
  if (!/^[1-9]\d*$/.test(id) || value && !/^[1-9]\d{0,3}$/.test(value)) notFound();
  const page = Number(value ?? 1);
  // API seçki listesini en fazla 50 sayfa verir (bkz. homepage-sections.service.ts).
  if (page > 50) notFound();
  const data = await apiFetchJson<ResolvedHomepageSection & { hasNext: boolean }>(`/homepage-sections/${id}/products?page=${page}`)
    .catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404) notFound();
      throw error;
    });
  return (
    <main className="main-content">
      <section className="products-section">
        <div className="container-hero">
          <h1 className="page-title">{data.title}</h1>
          {data.subtitle && <p className="section-subtitle">{data.subtitle}</p>}
          {data.products.length ? <div className="product-grid">
            {data.products.map((product) => <ProductCard key={product.id} product={product} />)}
          </div> : <p className="empty-state">Bu sayfada ürün yok.</p>}
          <div className="product-pagination">
            <div>{page > 1 && <Link className="btn btn-secondary" href={`/seckiler/${id}?page=${page - 1}`}>Önceki Sayfa</Link>}</div>
            <div>{data.hasNext && <Link className="btn btn-secondary" href={`/seckiler/${id}?page=${page + 1}`}>Sonraki Sayfa</Link>}</div>
          </div>
        </div>
      </section>
    </main>
  );
}
