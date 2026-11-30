import Link from "next/link";
import type { Metadata } from "next";
import { apiFetchJson } from "@/lib/api";
import type { CustomerCoupon } from "@/lib/types";
import AccountPageHeader from "@/components/account-page-header";

export const metadata: Metadata = { title: "Kuponlarım | Gülüm Şalım" };

async function getCoupons(): Promise<CustomerCoupon[]> {
  try {
    return await apiFetchJson<CustomerCoupon[]>("/coupons/mine");
  } catch {
    return [];
  }
}

function couponValue(coupon: CustomerCoupon): string {
  return coupon.type === "percent"
    ? `%${Number(coupon.value)} indirim`
    : `${Number(coupon.value).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺ indirim`;
}

// Owner kuralı: üyeler her ödenmiş alışverişten sonra bir sonraki
// alışverişlerine özel, süresiz, tek kullanımlık %5 kupon kazanır.
export default async function CustomerCouponsPage() {
  const coupons = await getCoupons();
  return (
    <>
      <AccountPageHeader icon="fa-ticket" title="Kuponlarım" subtitle="Bir sonraki alışverişine özel kuponların" />
      <div className="form-card">
        {coupons.length === 0 ? (
          <p>
            Henüz kullanılabilir bir kuponun yok. Her alışverişinden sonra bir sonraki alışverişine özel %5 indirim kuponu kazanırsın.
          </p>
        ) : (
          <ul className="customer-coupon-list">
            {coupons.map((coupon) => (
              <li key={coupon.code} className="customer-coupon">
                <strong className="customer-coupon-code">{coupon.code}</strong>
                <span>{couponValue(coupon)}</span>
                <small>
                  Süresiz · tek kullanımlık
                  {coupon.sourceOrderNumber ? ` · #${coupon.sourceOrderNumber} siparişinden` : ""}
                </small>
              </li>
            ))}
          </ul>
        )}
        <p className="customer-coupon-note">
          Kuponu sepette &quot;Kupon Kodu&quot; alanına yazarak kullanabilirsin. Kampanyalarla birleştirilmez; sepette en avantajlı indirim
          uygulanır.{" "}
          <Link href="/sepet">Sepete git</Link>
        </p>
      </div>
    </>
  );
}
