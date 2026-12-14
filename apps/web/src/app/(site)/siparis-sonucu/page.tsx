import Link from "next/link";
import type { Metadata } from "next";
import { apiFetch } from "@/lib/api";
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
  orderNumber: string;
  total: string;
  status: string;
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
type ResultView = "paid" | "pending" | "failed" | "locked";

// bkz. satın alma denetimi PF-1/PF-4: görünüm, bulunabildiğinde siparişin
// GERÇEK ödeme durumundan seçilir (yalnız URL'deki success bayrağından
// değil). success=pending: ödeme dönüşü kesin sonuç alamadı ya da işlenirken
// hata oldu - sipariş "pending" bekletiliyor, mutabakat tekrar soracak.
function resolveView(lookup: OrderLookup, success: string | undefined, hasAccess: boolean, hasOrder: boolean): ResultView {
  if (lookup.state === "found") {
    const paymentStatus = lookup.order.paymentStatus;
    if (paymentStatus === "paid" || paymentStatus === "refunded") return "paid";
    if (paymentStatus === "pending") return "pending";
    if (paymentStatus === "failed") return "failed";
    return success === "true" ? "paid" : success === "false" ? "failed" : "pending";
  }
  if (lookup.state === "unavailable") return success === "false" ? "failed" : "pending";
  // Erişim anahtarı adresten silindikten sonra yenilenen sayfa (PF-11):
  // siparişi gösteremeyiz ama "başarısız" da diyemeyiz.
  if (hasOrder && !hasAccess) return "locked";
  return success === "true" || success === "pending" ? "pending" : "failed";
}

export default async function OrderResultPage({ searchParams }: Props) {
  const { order: orderNumber, success, access } = await searchParams;
  const lookup = orderNumber ? await getOrder(orderNumber, access) : { state: "missing" as const };
  const view = resolveView(lookup, success, Boolean(access), Boolean(orderNumber));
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
                <h2>Siparişiniz Alındı</h2>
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
                  Ödeme sonucunuz ödeme kuruluşundan henüz kesin olarak alınamadı. Kartınızdan çekim yapıldıysa siparişiniz birkaç
                  dakika içinde kendiliğinden onaylanır ve size e-posta gönderilir.
                </p>
                <p>
                  <strong>Lütfen bu sırada tekrar ödeme yapmayın.</strong> Çekim yapılmadıysa sipariş en geç bir saat içinde iptal edilir ve
                  sepetinizdeki ürünleri yeniden satın alabilirsiniz.
                </p>
                {orderNumber && (
                  <Link href={retryHref} className="btn btn-secondary btn-lg" style={{ marginBottom: 12 }}>
                    Durumu Yenile
                  </Link>
                )}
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
