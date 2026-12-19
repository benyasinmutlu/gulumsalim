import Community from "@/components/community";
import MemberActions from "./member-actions";
import ReviewPhoto from "./review-photo";
import Link from "next/link";
import { headers } from "next/headers";
import { permanentRedirect } from "next/navigation";
import { apiFetch, apiFetchJson } from "@/lib/api";
import { SITE_ORIGIN } from "@/lib/env";
import type { Category, CustomerProfile, ProductDetail, ProductListItem, ProductQuestion, ProductReviewsResponse, PublicVendorProfile } from "@/lib/types";
import AddToCartButton from "@/app/(site)/urun/[slug]/add-to-cart-button";
import ReviewForm from "@/app/(site)/urun/[slug]/review-form";
import QuestionForm from "@/app/(site)/urun/[slug]/question-form";
import ProductGallery from "@/components/product-gallery";
import VirtualTryOn from "@/components/virtual-tryon";
import FitPanel from "@/components/fit-panel";
import StarRating from "@/components/star-rating";
import ProductCard from "@/components/product-card";
import DwellTracker from "@/components/dwell-tracker";
import ProductCampaignBadge from "@/components/product-campaign-badge";
import FollowButton from "@/components/follow-button";
import FollowerCountStat from "@/components/follower-count-stat";
import QuestionHelpfulButton from "@/components/question-helpful-button";
import { CONDITION_LABELS } from "@/lib/product-condition";
import { AI_GENERATED_LABEL } from "@/lib/ai-types";
import { discountBadgeText, formatPriceLabel, formatTry, priceDisplay, variantPriceRange } from "@/lib/price-display";

export async function getProduct(slug: string): Promise<ProductDetail | null> {
  const res = await apiFetch(`/products/${slug}`);
  if (!res.ok) return null;
  return res.json();
}

async function getReviews(slug: string): Promise<ProductReviewsResponse> {
  const res = await apiFetch(`/products/${slug}/reviews`);
  if (!res.ok) return { reviews: [], summary: { average: null, total: 0 } };
  return res.json();
}

export async function getQuestions(slug: string): Promise<ProductQuestion[]> {
  const res = await apiFetch(`/products/${slug}/questions`);
  if (!res.ok) return [];
  return res.json();
}

export async function getCurrentCustomer(): Promise<CustomerProfile | null> {
  const res = await apiFetch("/auth/me");
  if (!res.ok) return null;
  return res.json();
}

export async function getCategories(): Promise<Category[]> {
  try {
    return await apiFetchJson<Category[]>("/categories");
  } catch {
    return [];
  }
}

// Ürün detayındaki satıcı kartı hafif özet ucunu kullanır; mağazanın ürün
// listesini gereksiz yere çekmez ve mağaza görüntülenme sayacını artırmaz.
async function getVendorSummary(vendorSlug: string): Promise<PublicVendorProfile | null> {
  const res = await apiFetch(`/vendors/${vendorSlug}/summary`);
  if (!res.ok) return null;
  const data = (await res.json()) as { vendor: PublicVendorProfile };
  return data.vendor;
}

async function getRelatedProducts(slug: string): Promise<ProductListItem[]> {
  try {
    return await apiFetchJson<ProductListItem[]>(`/products/${slug}/related`);
  } catch {
    return [];
  }
}

// bkz. denetim raporu madde 19: "Aynı Mağazadan" - kategori bazlı
// "Benzer Ürünler"den (getRelatedProducts) ayrı, satıcının diğer ürünleri.
async function getSameVendorProducts(slug: string): Promise<ProductListItem[]> {
  try {
    return await apiFetchJson<ProductListItem[]>(`/products/${slug}/same-vendor`);
  } catch {
    return [];
  }
}

interface DiscoverFeed {
  items: ProductListItem[];
  strategy: "personalized" | "cold_start" | "unavailable";
}

// bkz. denetim raporu madde 19: "Bunları da Beğenebilirsiniz" - anasayfadaki
// "Sana Özel" ile AYNI kişiselleştirme motoru (bkz. discovery.routes.ts
// GET /discover), burada da yeniden kullanılıyor. Sadece GERÇEKTEN
// kişiselleştirilmiş bir sonuç varsa gösterilir (cold-start'ta hiç
// gösterilmez) - aksi halde "İlginizi Çekebilecek Diğer Ürünler" ile aynı
// şeyi tekrar etmiş, yanıltıcı bir "sana özel" iddiası yapmış olurduk.
async function getDiscoverFeed(): Promise<DiscoverFeed> {
  try {
    return await apiFetchJson<DiscoverFeed>("/discover");
  } catch {
    return { items: [], strategy: "unavailable" };
  }
}

// bkz. denetim raporu: "Canonical URL" hiç yoktu - bu ürüne HEM /urun/{slug}
// HEM /{kategori}/{slug} üzerinden erişilebiliyor (bkz. app/(site)/urun/
// [slug]/page.tsx ve app/(site)/[slug]/[product]/page.tsx yorumları), arama
// motoruna hangisinin "asıl" olduğu söylenmezse içerik ikiye bölünmüş sayılır.
// bkz. listeleme denetimi PL-4: aynı kural kategori segmenti tutmayan
// adreslerin 301 hedefidir - tek yerde tanımlı.
export function productCanonicalPath(product: Pick<ProductDetail, "slug" | "categoryId">, categories: Category[]): string {
  const category = categories.find((c) => c.id === product.categoryId);
  return category ? `/${category.slug}/${product.slug}` : `/urun/${product.slug}`;
}

export async function getProductMeta(slug: string) {
  const [product, categories] = await Promise.all([getProduct(slug), getCategories()]);
  if (!product) return null;
  const canonicalPath = productCanonicalPath(product, categories);
  const canonical = `${SITE_ORIGIN}${canonicalPath}`;
  return {
    title: `${product.name} | Gülüm Şalım`,
    description: product.description ?? undefined,
    alternates: { canonical },
    twitter: {
      card: "summary_large_image" as const,
      title: product.name,
      description: product.description ?? undefined,
      images: product.images[0]?.url ? [product.images[0].url] : undefined,
    },
    openGraph: {
      title: product.name,
      description: product.description ?? undefined,
      url: canonical,
      images: product.images[0]?.url ? [product.images[0].url] : undefined,
    },
  };
}

// gulumsalim.com'daki product-detail.php'nin karşılığı - hem /urun/{slug}
// (kategorisiz ürünler ya da doğrudan erişim) hem de /{kategori}/{ürün}
// (kategorili ürünlerin asıl SEO URL'i) aynı gövdeyi kullanır.
// `expectedCategorySlug` verilirse (iki segmentli rotadan çağrıldığında)
// ürünün gerçek kategorisiyle eşleşmiyorsa ürünün GÜNCEL kanonik adresine
// kalıcı (308) yönlendirir. null yalnız ürün yok/gizliyse döner (404 için).
export default async function ProductDetailView({
  slug,
  expectedCategorySlug,
}: {
  slug: string;
  expectedCategorySlug?: string;
}): Promise<React.ReactElement | null> {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  // Kategoriler ürünle paralel çekilir (önceden sonraki Promise.all içindeydi)
  // - yönlendirme kararı için ek bir API turu gerekmez.
  const [product, categories] = await Promise.all([getProduct(slug), getCategories()]);
  if (!product) return null;

  const category = categories.find((c) => c.id === product.categoryId);
  // bkz. listeleme denetimi PL-4: 0076 kategori birleştirmesi (elbiseler ->
  // elbise vb.), satıcının kategori değişikliği ya da admin slug değişikliği
  // sonrası eski /{kategori}/{ürün} adresleri 404 veriyordu (Google'daki ve
  // paylaşılan bağlantılar dahil). Ürün görünürse güncel kanonik adrese 301/308.
  // Kategori listesi alınamadıysa (geçici API hatası) kalıcı yönlendirme
  // yapılmaz; sayfa normal açılır (canonical etiketi yine doğru adresi söyler).
  if (expectedCategorySlug && categories.length > 0 && category?.slug !== expectedCategorySlug) {
    permanentRedirect(productCanonicalPath(product, categories));
  }

  const [{ reviews, summary }, questions, customer, relatedProducts, vendorSummary, sameVendorProducts, discoverFeed] =
    await Promise.all([
      getReviews(slug),
      getQuestions(slug),
      getCurrentCustomer(),
      getRelatedProducts(slug),
      getVendorSummary(product.vendorSlug),
      getSameVendorProducts(slug),
      getDiscoverFeed(),
    ]);
  const personalizedProducts =
    discoverFeed.strategy === "personalized" ? discoverFeed.items.filter((p) => p.id !== product.id).slice(0, 8) : [];


  // Google'ın arama sonuçlarında zengin snippet (yıldız puanı/fiyat/stok
  // rozeti) gösterebilmesi için schema.org Product yapılandırılmış verisi -
  // önceki halinde sadece isim/açıklama/fiyat vardı, puan/stok/marka/görsel
  // eksikti (bkz. kullanıcı geri bildirimi: "seo mantığı olmalı").
  const totalStock = product.variants.length > 0 ? product.variants.reduce((sum, v) => sum + v.stock, 0) : product.stock;
  // bkz. listeleme denetimi PL-13: sepet her seçeneği `priceOverride ??
  // basePrice` ile tahsil eder - fiyat ve indirim buna göre gösterilir,
  // seçeneğe göre değişiyorsa Google'a AggregateOffer (low/high) verilir.
  const priceRange = variantPriceRange(product.basePrice, product.variants);
  const price = priceDisplay({ basePrice: product.basePrice, compareAtPrice: product.compareAtPrice, ...priceRange });
  // PL-5: eski fiyat yalnız gerçekten yüksekse; aralıkta üstü çizili fiyat
  // yerine "%x'e varan" rozeti (bkz. price-display.ts, product-card.tsx).
  const discountText = discountBadgeText(price);
  const offerUrl = `${SITE_ORIGIN}/${category?.slug ?? "urun"}/${product.slug}`;
  const offerAvailability = totalStock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock";
  const offerSeller = { "@type": "Organization", name: product.vendorStoreName };
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    description: product.description ?? undefined,
    sku: product.variants[0]?.sku,
    brand: product.brand ? { "@type": "Brand", name: product.brand } : undefined,
    image: product.images.map((img) => img.url),
    offers: price.isRange
      ? {
          "@type": "AggregateOffer",
          url: offerUrl,
          lowPrice: priceRange.minPrice,
          highPrice: priceRange.maxPrice,
          offerCount: product.variants.length,
          priceCurrency: "TRY",
          availability: offerAvailability,
          seller: offerSeller,
        }
      : {
          "@type": "Offer",
          url: offerUrl,
          price: priceRange.minPrice,
          priceCurrency: "TRY",
          availability: offerAvailability,
          seller: offerSeller,
        },
    ...(summary.total > 0 && {
      aggregateRating: {
        "@type": "AggregateRating",
        ratingValue: summary.average,
        reviewCount: summary.total,
      },
    }),
  };
  // JSON-LD içinde ürün/satıcı metninden gelebilecek </script> dizisinin
  // HTML script etiketini erken kapatmasını engeller.
  const serializedJsonLd = JSON.stringify(jsonLd).replace(/</g, "\\u003c");

  // bkz. denetim raporu: "Breadcrumb ... structured data" - HTML kırıntı
  // izi zaten vardı (aşağıdaki .breadcrumb), Google'ın arama sonuçlarında
  // yol gösterebilmesi için schema.org BreadcrumbList karşılığı yoktu.
  const breadcrumbItems = [
    { name: "Ana Sayfa", url: SITE_ORIGIN },
    ...(category ? [{ name: category.name, url: `${SITE_ORIGIN}/${category.slug}` }] : []),
    { name: product.name, url: `${SITE_ORIGIN}/${category?.slug ?? "urun"}/${product.slug}` },
  ];
  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: breadcrumbItems.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: item.name,
      item: item.url,
    })),
  };
  const serializedBreadcrumbJsonLd = JSON.stringify(breadcrumbJsonLd).replace(/</g, "\\u003c");

  return (
    <main className="main-content">
      <DwellTracker productId={product.id} />
      <script nonce={nonce} type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializedJsonLd }} />
      <script nonce={nonce} type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializedBreadcrumbJsonLd }} />

      <div className="breadcrumb-bar">
        <div className="container-hero">
          <div className="breadcrumb">
            <Link href="/">Ana Sayfa</Link> <span className="sep">{">"}</span>
            {category && (
              <>
                <Link href={`/${category.slug}`}>{category.name}</Link> <span className="sep">{">"}</span>
              </>
            )}
            <span className="current">{product.name}</span>
          </div>
        </div>
      </div>

      <section className="product-detail-section">
        <div className="container-hero">
          <div className="product-detail-grid">
            <ProductGallery productId={product.id} productName={product.name} images={product.images} />

            <div className="product-detail-info">
              <h1 className="detail-name">{product.name}</h1>

              {(product.brand || product.condition) && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
                  {product.brand && <span className="st st-muted">{product.brand}</span>}
                  {product.condition && <span className="st st-muted">{CONDITION_LABELS[product.condition]}</span>}
                  {product.isSecondHand && <span className="st st-muted">2. El</span>}
                </div>
              )}

              <div className="detail-price">
                <span className="price-current">{formatPriceLabel(price)}</span>
                {price.oldPrice !== null && <span className="price-old">{formatTry(price.oldPrice)} ₺</span>}
                {discountText && <span className="badge badge-sale">{discountText}</span>}
              </div>

        {product.proof && <small className="product-proof">{product.proof}</small>}
              <ProductCampaignBadge
                productId={product.id}
                categorySlug={category?.slug ?? ""}
                vendorSlug={product.vendorSlug}
                detail
              />

              <AddToCartButton
                productId={product.id}
                packageUnits={product.packageUnits}
                badge={product.badge}
                variantBadges={product.variantBadges}
                variants={product.variants}
                price={Number(product.basePrice)}
                priceLabel={formatPriceLabel(price)}
                priceVaries={price.isRange}
                stock={product.stock}
                sizeChart={product.sizeChart}
              />

              {customer&&<MemberActions productId={product.id}/>}
              <nav className="order-tabs" aria-label="Ürün bölümleri">
                <a href="#urun-yorum">Değerlendirmeler</a>
                <a href="#urun-satici">Satıcı</a>
                {relatedProducts.length>0&&<a href="#urun-benzer">Benzer ürünler</a>}
              </nav>
              <div id="urun-satici" className="detail-vendor-card">
                <Link href={`/${product.vendorSlug}`} className="detail-vendor-link">
                  <span className="detail-vendor-logo">
                    {vendorSummary?.logo ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={vendorSummary.logo} alt="" />
                    ) : (
                      product.vendorStoreName.charAt(0).toLocaleUpperCase("tr-TR")
                    )}
                  </span>
                  <div className="detail-vendor-info">
                    <small>Satıcı</small>
                    <strong>
                      {product.vendorStoreName}
                      {vendorSummary?.isVerified && <i className="fas fa-circle-check detail-vendor-verified" title="Onaylı Mağaza" />}
                    </strong>
                    {vendorSummary && vendorSummary.reviewSummary.total > 0 && (
                      <div className="detail-vendor-rating">
                        <StarRating value={vendorSummary.reviewSummary.average ?? 0} size={12} />
                        {vendorSummary.reviewSummary.average?.toFixed(1)} <em>({vendorSummary.reviewSummary.total} değerlendirme)</em>
                      </div>
                    )}
                  </div>
                  <i className="fas fa-chevron-right detail-vendor-arrow" />
                </Link>

                {vendorSummary && (
                  <div className="detail-vendor-stats">
                    <span>
                      <FollowerCountStat initialCount={vendorSummary.followerCount} /> Takipçi
                    </span>
                    {vendorSummary.city && (
                      <span>
                        <i className="fas fa-location-dot" /> {vendorSummary.city}
                      </span>
                    )}
                    {vendorSummary.answeredQuestionCount > 0 && (
                      <span>
                        <i className="fas fa-circle-question" /> {vendorSummary.answeredQuestionCount} Soru Cevaplandı
                      </span>
                    )}
                    <FollowButton vendorSlug={product.vendorSlug} initialFollowing={vendorSummary.isFollowing} />
                  </div>
                )}
              </div>

              {product.videoUrl && (
                <video
                  src={product.videoUrl}
                  controls
                  playsInline
                  preload="metadata"
                  style={{ width: "100%", borderRadius: 12, background: "#000", marginTop: "0.8rem", display: "block" }}
                />
              )}
              {product.videoUrl && product.videoAiGenerated && (
                // Yanıltıcı ürün sunumu kuralı: yapay zekâ ile üretilmiş video
                // müşteriye açıkça belirtilir.
                <p style={{ fontSize: "0.75rem", color: "var(--tx3)", marginTop: "0.3rem" }}>
                  <i className="fas fa-magic" aria-hidden="true" /> {AI_GENERATED_LABEL}: video satıcının ürün fotoğrafından yapay zekâ ile oluşturulmuştur.
                </p>
              )}

              <div style={{ marginTop: "0.8rem" }}>
                <VirtualTryOn productImage={product.images[0]?.url ?? null} productName={product.name} />
              </div>

              {summary.total > 0 && (
                <p style={{ marginTop: "0.6rem", fontSize: "0.85rem" }}>
                  <StarRating value={summary.average ?? 0} size={15} /> {summary.average?.toFixed(1)} / 5 ({summary.total}{" "}
                  değerlendirme)
                </p>
              )}

              {product.description && <div className="detail-description">{product.description}</div>}

              {Object.keys(product.attributes ?? {}).length > 0 && (
                <div className="pdp-spec-table">
                  <div className="pdp-spec-table-head">Ürün Özellikleri</div>
                  {Object.entries(product.attributes).map(([key, value]) => (
                    <div key={key} className="pdp-spec-row">
                      <span>{key}</span>
                      <strong>{value}</strong>
                    </div>
                  ))}
                </div>
              )}

              {product.hasDefect && (
                <div className="pdp-defect-notice">
                  <i className="fas fa-triangle-exclamation" />
                  <div>
                    <strong>Bu üründe kusur/deformasyon var</strong>
                    {product.defectDescription && <p>{product.defectDescription}</p>}
                  </div>
                </div>
              )}

              <FitPanel slug={slug} />

              <div className="detail-features">
                <div className="feature-item">
                  <i className="fas fa-shipping-fast" aria-hidden="true" /> {product.freeShipping ? "Ücretsiz Kargo" : "Kargo ücreti sepette hesaplanır"}
                </div>
                <div className="feature-item">
                  <i className="fas fa-undo" /> 14 Gün Koşulsuz İade
                </div>
                <div className="feature-item">
                  <i className="fas fa-shield-alt" /> Güvenli Ödeme
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="products-section" style={{ backgroundColor: "var(--color-bg-alt)" }}>
        <div className="container-hero">
          <div className="reviews-qna-grid">
            <div id="degerlendirmeler">
              <div className="section-header" style={{ textAlign: "left", marginBottom: 20 }}>
                <h2 className="section-title" id="urun-yorum">Değerlendirmeler {reviews.length > 0 && `(${reviews.length})`}</h2>
              </div>

              {reviews.some(r=>r.hasPhoto) && <label className="photo-only"><input type="checkbox"/> Fotoğraflı Yorumlar</label>}
              <div className="review-list">
                {reviews.length === 0 ? (
                  !customer && (
                    <p style={{ fontSize: "0.85rem" }}>
                      Bu ürün için henüz değerlendirme yapılmamış. İlk yorumu siz yazın!
                    </p>
                  )
                ) : (
                  reviews.map((r) => (
                    <div key={r.id} className="review-card" data-photo={r.hasPhoto}>
                      <div className="review-card-head">
                        <strong>{r.customerName}</strong>
                        <StarRating value={r.rating} />
                      </div>
                      {r.comment && <p>{r.comment}</p>}
                      {r.hasPhoto && <ReviewPhoto src={`/api/reviews/${r.id}/photo`}/>}
                      <div className="review-card-date">{new Date(r.createdAt).toLocaleDateString("tr-TR")}</div>
                      {r.vendorReply && (
                        <div className="review-vendor-reply">
                          <strong>
                            <i className="fas fa-store" /> Satıcı Yanıtı:
                          </strong>
                          <p>{r.vendorReply}</p>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              <ReviewForm slug={slug} loggedIn={!!customer} />
            </div>

            <div id="sorular">
              <Link
                href={category ? `/${category.slug}/${product.slug}/sorular` : `/urun/${product.slug}/sorular`}
                className="section-header"
                style={{ textAlign: "left", marginBottom: 20, display: "flex", alignItems: "center", justifyContent: "space-between" }}
              >
                <h2 className="section-title">Sorular {questions.length > 0 && `(${questions.length})`}</h2>
                <i className="fas fa-chevron-right" style={{ color: "var(--color-text-light)" }} />
              </Link>

              <div className="review-list">
                {questions.length === 0 ? (
                  !customer && <p style={{ fontSize: "0.85rem" }}>Bu ürün hakkında henüz soru sorulmamış.</p>
                ) : (
                  questions.slice(0, 3).map((q) => (
                    <div key={q.id} className="review-card">
                      <strong style={{ fontSize: 13 }}>{q.customerName}</strong>
                      <p>{q.question}</p>
                      {q.answer && (
                        <div className="review-vendor-reply">
                          <strong>
                            <i className="fas fa-store" /> Satıcı Yanıtı:
                          </strong>
                          <p>{q.answer}</p>
                          {customer && (
                            <QuestionHelpfulButton
                              slug={slug}
                              questionId={q.id}
                              initialCount={q.helpfulCount ?? 0}
                              initialVoted={q.hasVoted ?? false}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  ))
                )}
                {questions.length > 3 && (
                  <Link
                    href={category ? `/${category.slug}/${product.slug}/sorular` : `/urun/${product.slug}/sorular`}
                    style={{ fontSize: "0.85rem", fontWeight: 600 }}
                  >
                    Tüm soruları gör ({questions.length}) <i className="fas fa-chevron-right" style={{ fontSize: 11 }} />
                  </Link>
                )}
              </div>

              <QuestionForm slug={slug} loggedIn={!!customer} />
            </div>
          </div>
        </div>
      </section>

      <Community product={product.id}/>
      {relatedProducts.length > 0 && (
        <section className="products-section">
          <div className="container-hero">
            <div className="section-header" style={{ marginBottom: 20 }}>
              <h2 className="section-title" id="urun-benzer">Benzer Ürünler</h2>
            </div>
            <div className="product-grid">
              {relatedProducts.map((p) => (
                <ProductCard key={p.id} product={p} />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* bkz. denetim raporu madde 19: "Bunları da Beğenebilirsiniz" -
          anasayfadaki "Sana Özel" akışının aynısı, sadece cold-start
          olmayan (gerçekten kişiselleştirilmiş) sonuçta gösterilir. */}
      {personalizedProducts.length > 0 && (
        <section className="products-section" style={{ backgroundColor: "var(--color-bg-alt)" }}>
          <div className="container-hero">
            <div className="section-header" style={{ marginBottom: 20 }}>
              <h2 className="section-title">Bunları da Beğenebilirsiniz</h2>
            </div>
            <div className="product-grid">
              {personalizedProducts.map((p) => (
                <ProductCard key={p.id} product={p} />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* bkz. denetim raporu madde 19: "Aynı Mağazadan". */}
      {sameVendorProducts.length > 0 && (
        <section className="products-section">
          <div className="container-hero">
            <div className="section-header" style={{ marginBottom: 20 }}>
              <h2 className="section-title">{product.vendorStoreName} Mağazasından</h2>
            </div>
            <div className="product-grid">
              {sameVendorProducts.map((p) => (
                <ProductCard key={p.id} product={p} />
              ))}
            </div>
          </div>
        </section>
      )}
    </main>
  );
}
