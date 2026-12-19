import Link from "next/link";
import type { Metadata } from "next";
import { apiFetch, apiFetchJson } from "@/lib/api";
import type { SiteSettings } from "@/lib/types";
import StripAccessToken from "./strip-access-token";

// bkz. satın alma denetimi PF-11: bu sayfa adreste sipariş erişim anahtarı
// taşıyabilir - yönlendiren (Referer) başlığı hiç gönderilmez, arama
// motorlarına kapalıdır. Site geneli Referrer-Policy yalnız nginx'te.
export const metadata: Metadata = {
  title: "Sipariş Sonucu | Gülüm Şalım",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

interface Props {
  searchParams: Promise<{ order?: string; success?: string; access?: string }>;
}

interface OrderSummary {
  createdAt?: string;
  shippingAddress?: {addressLine:string;district:string;city:string};
  items?: {id:number;vendorStoreName:string;quantity:number;productNameSnapshot:string;variantLabel?:string}[];
  orderNumber: string;
  total: string;
  status: string;
  paymentUnderReview?: boolean;
  paymentStatus?: "pending" | "paid" | "failed" | "refunded";
  rewardCoupon?: { code: string; value: string; usable: boolean } | null;
}

type OrderLookup =
  | { state: "found"; order: OrderSummary }
  | { state: "missing" }
  | { state: "unavailable" };

async function getOrder(orderNumber: string, access?: string): Promise<OrderLookup> {
  const query = access ? `?access=${encodeURIComponent(access)}` : "";
  try {
    const res = await apiFetch(`/orders/${encodeURIComponent(orderNumber)}${query}`);
    if (res.status === 404 || res.status === 401 || res.status === 403) return { state: "missing" };
    if (!res.ok) return { state: "unavailable" };
    return { state: "found", order: await res.json() };
  } catch {
    return { state: "unavailable" };
  }
}

// order-success.php gerçek bir sipariş olmadan her zaman anasayfaya
// yönlendirdiği için eski sitenin birebir HTML'i çıkarılamadı - site
// genelindeki .cart-section / .empty-state diliyle tutarlı bir sonuç
// ekranı kuruldu.
type ResultView = "paid" | "pending" | "failed" | "locked" | "review";

// Destek iletişimi footer/İletişim sayfasıyla aynı kaynaktan (admin ayarları).
async function getSupportContact(): Promise<SiteSettings> {
  try {
    return await apiFetchJson<SiteSettings>("/site-settings");
  } catch {
    return {};
  }
}

// bkz. satın alma denetimi PF-1/PF-4: görünüm, bulunabildiğinde siparişin
// GERÇEK ödeme durumundan seçilir (yalnız URL'deki success bayrağından
// değil). success=pending: ödeme dönüşü kesin sonuç alamadı ya da işlenirken
// hata oldu - sipariş "pending" bekletiliyor, mutabakat tekrar soracak.
// success=review: ödeme alındı ama sipariş zaman aşımıyla iptal edilmişti
// (API outcome "orphaned"); sipariş "failed" görünse de müşteriye "tekrar
// deneyin" denmez - ekip inceler. Sipariş sonradan ödendi/iade edildiyse
// gerçek durum gösterilir. Erişim anahtarı adresten silindikten sonra
// yenilenen sayfada da aynı uyarı kalır (sipariş bilgisi gösterilmez).
function resolveView(lookup: OrderLookup, hasAccess: boolean, hasOrder: boolean, underReview: boolean): ResultView {
  if (underReview || (lookup.state==="found" && lookup.order.paymentUnderReview)) {
    const paymentStatus = lookup.state === "found" ? lookup.order.paymentStatus : undefined;
    if (paymentStatus === "paid" || paymentStatus === "refunded") return "paid";
    if (paymentStatus === "pending") return "pending";
    return "review";
  }
  if (lookup.state === "found") {
    const paymentStatus = lookup.order.paymentStatus;
    if (paymentStatus === "paid" || paymentStatus === "refunded") return "paid";
    if (paymentStatus === "pending") return "pending";
    if (paymentStatus === "failed") return "failed";
    return "pending";
  }
  if (lookup.state === "unavailable") return "pending";
  // Erişim anahtarı adresten silindikten sonra yenilenen sayfa (PF-11):
  // siparişi gösteremeyiz ama "başarısız" da diyemeyiz.
  if (hasOrder && !hasAccess) return "locked";
  return hasOrder ? "pending" : "locked";
}

export default async function OrderResultPage({ searchParams }: Props) {
  const { order: orderNumber, access, success } = await searchParams;
  const lookup = orderNumber ? await getOrder(orderNumber, access) : { state: "missing" as const };
  const view = resolveView(lookup, Boolean(access), Boolean(orderNumber), success === "review");
  const support = view === "review" ? await getSupportContact() : {};
  const retryHref = `/siparis-sonucu?order=${encodeURIComponent(orderNumber ?? "")}&success=pending${access ? `&access=${encodeURIComponent(access)}` : ""}`;

  return (
    <main className="main-content">
      {access && <StripAccessToken />}
      <section className="cart-section">
        <div className="container-hero">
          <div className="empty-state">
            {view === "paid" ? (
              <>
                <i className="fas fa-check-circle" style={{ color: "var(--color-success)" }} />
                <h2>{lookup.state==="found" && lookup.order.paymentStatus==="refunded" ? "Ödemeniz iade edildi" : "Siparişiniz Alındı"}</h2>
                {lookup.state === "found" && (
                  <>
                    <p>
                      Sipariş No: <strong>{lookup.order.orderNumber}</strong>
                    </p>
                    <p className="price-current" style={{ display: "block", marginBottom: "1.5rem" }}>
                      Toplam: {Number(lookup.order.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺
                    </p>
                  </>
                )}
                {lookup.state==="found" && <section className="receipt-info">
                  {lookup.order.createdAt && <time>{new Date(lookup.order.createdAt).toLocaleDateString("tr-TR",{timeZone:"Europe/Istanbul"})}</time>}
                  {/* Erişim anahtarlı (misafir e-posta bağlantısı, süresiz) görünümde açık
                      adres gösterilmez - bağlantı iletilirse sokak/kapı bilgisi sızmasın;
                      oturum açmış sahibi tam adresi görür. */}
                  {lookup.order.shippingAddress && <p>{access ? "" : `${lookup.order.shippingAddress.addressLine} · `}{lookup.order.shippingAddress.district} / {lookup.order.shippingAddress.city}</p>}
                  <ul>{lookup.order.items?.map(i=><li key={i.id}><strong>{i.vendorStoreName}</strong> · {i.productNameSnapshot} {i.variantLabel} × {i.quantity}</li>)}</ul>
                  <Link href={access?"/siparis-takip":"/hesabim/siparisler/"+encodeURIComponent(lookup.order.orderNumber)}>Siparişimi gör</Link>
                  <Link href="/urunler">Alışverişe devam et</Link>
                </section>}
                <p>Sipariş onayı e-posta adresinize gönderilir. Siparişinizi Hesabım veya Sipariş Takip sayfasından izleyebilirsiniz.</p>
                {lookup.state === "found" && lookup.order.rewardCoupon?.usable && (
                  <div className="reward-coupon-box">
                    <p>
                      <strong>Bir sonraki alışverişine özel %{Number(lookup.order.rewardCoupon.value)} kuponun:</strong>
                    </p>
                    <p className="reward-coupon-code">{lookup.order.rewardCoupon.code}</p>
                    <p>
                      Süresi yoktur, tek kullanımlıktır. <Link href="/hesabim/kuponlarim">Kuponlarım</Link> sayfasından da görebilirsin.
                    </p>
                  </div>
                )}
              </>
            ) : view === "pending" ? (
              <>
                <i className="fas fa-clock" style={{ color: "var(--color-warning)" }} />
                <h2>Ödemeniz Doğrulanıyor</h2>
                {orderNumber && (
                  <p>
                    Sipariş No: <strong>{orderNumber}</strong>
                  </p>
                )}
                <p>
                  Ödeme sonucunuz ödeme kuruluşundan henüz kesin olarak alınamadı. Sonuç kesinleştiğinde sipariş durumunu yenileyebilirsiniz.

                </p>
                <p>
                  <strong>Lütfen bu sırada tekrar ödeme yapmayın.</strong>

                </p>
                {orderNumber && (
                  <Link href={retryHref} className="btn btn-secondary btn-lg" style={{ marginBottom: 12 }}>
                    Durumu Yenile
                  </Link>
                )}
              </>
            ) : view === "review" ? (
              <>
                <i className="fas fa-hourglass-half" style={{ color: "var(--color-warning)" }} />
                <h2>Ödemeniz İnceleniyor</h2>
                {orderNumber && (
                  <p>
                    Sipariş No: <strong>{orderNumber}</strong>
                  </p>
                )}
                <p>
                  Ödemeniz alındı ancak siparişiniz zaman aşımına uğradığı için ekibimiz tarafından inceleniyor.{" "}
                  <strong>Lütfen tekrar ödeme yapmayın;</strong> size e-posta ile bilgi vereceğiz veya tutar iade edilecek.
                </p>
                <p>
                  Sorularınız için{" "}
                  {support.site_email && (
                    <>
                      <a href={`mailto:${support.site_email}`}>{support.site_email}</a>
                      {support.site_phone ? ", " : " veya "}
                    </>
                  )}
                  {support.site_phone && (
                    <>
                      <a href={`tel:${support.site_phone.replace(/\D/g, "")}`}>{support.site_phone}</a> veya{" "}
                    </>
                  )}
                  <Link href="/iletisim">İletişim</Link> sayfasından bize ulaşabilirsiniz{orderNumber ? " (sipariş numaranızı belirtin)" : ""}.
                </p>
              </>
            ) : view === "locked" ? (
              <>
                <i className="fas fa-receipt" />
                <h2>Sipariş Durumu</h2>
                <p>
                  Güvenliğiniz için sipariş bilgileri bu bağlantıdan tekrar gösterilmiyor. Siparişinizi e-postanızdaki bağlantıdan,
                  Hesabım sayfasından veya Sipariş Takip sayfasından görüntüleyebilirsiniz.
                </p>
                <Link href="/siparis-takip" className="btn btn-secondary btn-lg" style={{ marginBottom: 12 }}>
                  Sipariş Takip
                </Link>
              </>
            ) : (
              <>
                <i className="fas fa-times-circle" style={{ color: "var(--color-error)" }} />
                <h2>Ödeme Tamamlanamadı</h2>
                <p>
                  Ödemeniz onaylanmadı. Sepetiniz korunuyor olabilir, lütfen tekrar deneyin. Kartınızdan çekim yapıldığını görürseniz
                  bizimle iletişime geçin.
                </p>
                <Link href="/sepet" className="btn btn-secondary btn-lg" style={{ marginBottom: 12 }}>
                  Sepete Dön
                </Link>
              </>
            )}
            <Link href="/urunler" className="btn btn-primary btn-lg">
              Alışverişe Devam Et
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}
