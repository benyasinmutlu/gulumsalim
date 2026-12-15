import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { headers } from "next/headers";
import StorefrontProductImage from "@/components/storefront-product-image";
import { ApiError, apiFetchJson } from "@/lib/api";
import type { CartResponse, CustomerAddress, CustomerProfile, PendingPaymentInfo } from "@/lib/types";
import CheckoutForm from "./checkout-form";
import PendingPaymentResume from "./pending-payment-resume";

export const metadata: Metadata = { title: "Ödeme | Gülüm Şalım" };

interface Props {
  searchParams: Promise<{ selected?: string; resume?: string }>;
}

// "productId:variantId" anahtarlarını POST /checkout body'sindeki
// selectedLines şekline çevirir (bkz. checkout.schemas.ts selectedLineSchema).
function parseSelectedLines(selected?: string) {
  if (!selected) return undefined;
  return selected
    .split(",")
    .map((key) => {
      const [productIdRaw, variantIdRaw] = key.split(":");
      const productId = Number(productIdRaw);
      const variantId = Number(variantIdRaw);
      if (!Number.isInteger(productId) || productId <= 0) return null;
      return variantId > 0 ? { productId, variantId } : { productId };
    })
    .filter((l): l is { productId: number; variantId?: number } => l !== null);
}

async function getCustomer(): Promise<CustomerProfile | null> {
  try {
    return await apiFetchJson<CustomerProfile>("/auth/me");
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null;
    throw err;
  }
}

// bkz. satın alma denetimi PF-3: bu oturumun/müşterinin hâlâ devam
// ettirilebilir bekleyen ödemesi (yoksa ya da API cevap vermezse null).
async function getPendingPayment(): Promise<PendingPaymentInfo | null> {
  try {
    const data = await apiFetchJson<{ pendingPayment: PendingPaymentInfo | null }>("/checkout/pending-payment");
    return data.pendingPayment;
  } catch {
    return null;
  }
}

// checkout.php'nin misafir (üyeliksiz) sipariş desteğinin karşılığı - giriş
// zorunlu değil, CheckoutForm oturum yoksa e-posta alanını da ister
// (bkz. checkout-form.tsx, checkout.service.ts resolveCustomerId).
export default async function CheckoutPage({ searchParams }: Props) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const { selected, resume } = await searchParams;
  const customer = await getCustomer().catch(() => undefined);
  if (customer === undefined) return <main className="form-card" role="alert">Hesap bilgileri yüklenemedi. <Link href="/odeme">Tekrar dene</Link></main>;
  const addresses = customer ? await apiFetchJson<CustomerAddress[]>("/addresses").catch(() => null) : [];
  const defaultAddress = addresses?.find(a => a.isDefault) ?? addresses?.[0] ?? null;

  const [cart, pendingPayment] = await Promise.all([
    apiFetchJson<CartResponse>(selected ? `/cart?selected=${encodeURIComponent(selected)}` : "/cart"),
    getPendingPayment(),
  ]);
  if (cart.items.length === 0 || (pendingPayment && resume === pendingPayment.orderNumber)) {
    // Kendi rezervasyonumuz yüzünden ödenecek satır kalmamış olabilir; boş
    // sepete atmak yerine bekleyen ödemeye devam seçeneği sunulur (PF-3).
    if (!pendingPayment) redirect("/sepet");
    return (
      <main className="main-content">
        <section className="checkout-section">
          <div className="container-hero">
            <div className="checkout-inner">
              <h1 className="page-title">Ödeme</h1>
              <PendingPaymentResume pending={pendingPayment} nonce={nonce} auto={resume === pendingPayment.orderNumber} />
              <p style={{ marginTop: "1rem" }}>
                <Link href="/sepet">Sepete dön</Link>
              </p>
            </div>
          </div>
        </section>
      </main>
    );
  }

  const selectedLines = parseSelectedLines(selected);
  // Ödenecek satırların özeti (bkz. checkout-form.tsx kayıtlı deneme anahtarı).
  const cartSignature = cart.items
    .map((item) => `${item.productId}:${item.variantId ?? 0}:${item.quantity}`)
    .sort()
    .join(",");

  const shippingFee = Number(cart.shippingFee);
  const discountAmount = Number(cart.discountAmount);
  const total = Number(cart.total);

  return (
    <main className="main-content">
      <div className="breadcrumb-bar">
        <div className="container-hero">
          <div className="breadcrumb">
            <Link href="/">Ana Sayfa</Link> <span className="sep">{">"}</span>
            <Link href="/sepet">Sepetim</Link> <span className="sep">{">"}</span> <span className="current">Ödeme</span>
          </div>
        </div>
      </div>

      <section className="checkout-section">
        <div className="container-hero">
          <div className="checkout-inner">
          <h1 className="page-title">Teslimat Bilgileri</h1>

          {/* bkz. kullanıcı isteği: "stok durumu sürekli kontrol ettirilmeli
              hem sepette hemde ödeme yapılırken" - GET /cart burada da
              hydrateCart üzerinden geçtiği için miktarlar zaten gerçek
              stoğa göre düzeltilmiş gelir, sadece bu düzeltme açıkça
              gösterilir. */}
          {cart.stockNotices.length > 0 && (
            <div className="cart-stock-notice">
              {cart.stockNotices.map((n, i) => (
                <p key={i}>
                  <i className="fas fa-exclamation-triangle" /> <strong>{n.productName}{n.variantLabel ? ` (${n.variantLabel})` : ""}</strong>{" "}
                  için stok yetersiz, miktar {n.availableStock} adete güncellendi.
                </p>
              ))}
            </div>
          )}

          {pendingPayment && <PendingPaymentResume pending={pendingPayment} nonce={nonce} compact />}

          {cart.heldLines && cart.heldLines.length > 0 && (
            <div className="cart-stock-notice">
              {cart.heldLines.map((line) => (
                <p key={`${line.productId}:${line.variantId ?? 0}`}>
                  <i className="fas fa-clock" /> <strong>{line.productName}</strong> tamamlanmamış ödemeniz için ayrıldı; o ödemeye devam
                  edebilir ya da ödeme kapandıktan sonra (en geç yaklaşık bir saat) yeniden satın alabilirsiniz.
                </p>
              ))}
            </div>
          )}

          <div className="checkout-grid">
            <CheckoutForm
              nonce={nonce}
              isGuest={!customer}
              profile={customer}
              addresses={addresses}
              defaultAddress={defaultAddress}
              selectedLines={selectedLines}
              cartSignature={cartSignature}
            />

            <details className="cart-summary payment-summary" open>
              <summary>Sipariş özeti · {total.toLocaleString("tr-TR", {minimumFractionDigits:2})} ₺</summary>
              {cart.items.map((item) => (
                <div key={`${item.productId}:${item.variantId ?? 0}`} className="summary-row">
                  <span className="pay-product">
                    <StorefrontProductImage loading="lazy" src={item.image ?? ""} alt="" />
                    {item.productName}
                    {item.variantLabel ? ` (${item.variantLabel})` : ""} · {item.packageUnits && item.packageUnits > 1 ? (item.quantity+" paket · "+item.quantity*item.packageUnits+" parça") : item.quantity+" adet"}
                  </span>
                  <span>{Number(item.lineTotal).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
                </div>
              ))}
              <div className="summary-row"><span>Ara toplam</span><span>{Number(cart.subtotal).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span></div>
              {cart.discountSource === "coupon" && cart.appliedCouponCode && discountAmount > 0 && (
                <div className="summary-row coupon-discount-row">
                  <span>
                    <i className="fas fa-tag" /> Kupon ({cart.appliedCouponCode})
                  </span>
                  <span>-{discountAmount.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
                </div>
              )}
              {cart.discountSource === "campaign" && discountAmount > 0 && (
                <div className="summary-row coupon-discount-row">
                  <span>
                    <i className="fas fa-bullhorn" /> Kampanya indirimi
                  </span>
                  <span>-{discountAmount.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
                </div>
              )}
              {/* bkz. satın alma denetimi PF-7/PF-18: kupon ile kampanya
                  birleşmez; uygulanmayan kupon açıkça belirtilir. */}
              {cart.couponCode && cart.couponApplicable === false && (
                <div className="summary-row cart-selected-note">
                  <span>Kupon ({cart.couponCode}) seçili ürünlere uygulanamıyor</span>
                </div>
              )}
              {cart.couponCode && cart.couponApplicable !== false && cart.discountSource === "campaign" && (
                <div className="summary-row cart-selected-note">
                  <span>Kampanya indirimi kuponunuzdan avantajlı olduğu için kupon ({cart.couponCode}) uygulanmadı</span>
                </div>
              )}
              <div className="summary-row">
                <span>Kargo{cart.shippingBreakdown.length > 1 ? ` (${cart.shippingBreakdown.length} satıcı)` : ""}</span>
                <span>{shippingFee === 0 ? "Ücretsiz" : `${shippingFee.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺`}</span>
              </div>
              {cart.shippingBreakdown.length > 1 &&
                cart.shippingBreakdown.map((b, i) => (
                  <div key={i} className="summary-row cart-shipping-breakdown-row">
                    <span>
                      <i className="fas fa-store" /> {b.storeName}
                    </span>
                    <span>{b.free ? "Ücretsiz" : `${Number(b.fee).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺`}</span>
                  </div>
                ))}
              <div className="summary-row total">
                <span>Toplam</span>
                <span>{total.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
              </div>
            </details>
          </div>
          </div>
        </div>
      </section>
    </main>
  );
}
