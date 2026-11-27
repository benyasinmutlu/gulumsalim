import { notFound, permanentRedirect } from "next/navigation";
import type { Metadata } from "next";
import ProductQuestionsView from "@/components/product-questions-view";
import { getCategories, getProduct, productCanonicalPath } from "@/components/product-detail-view";

interface Props {
  params: Promise<{ slug: string; product: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: "Ürün Soruları | Gülüm Şalım" };
}

export default async function CategoryProductQuestionsPage({ params }: Props) {
  const { slug, product } = await params;
  const view = await ProductQuestionsView({ slug: product, expectedCategorySlug: slug });
  if (!view) {
    // bkz. listeleme denetimi PL-4: ürün görünür ama kategori segmenti eski/
    // değişmişse 404 yerine güncel adresin soru sayfasına kalıcı yönlendir.
    // (Ek istek yalnız bu hata yolunda yapılır.)
    const [found, categories] = await Promise.all([getProduct(product), getCategories()]);
    if (found && categories.length > 0) permanentRedirect(`${productCanonicalPath(found, categories)}/sorular`);
    notFound();
  }
  return view;
}
