"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ClientApiError, mutateJson } from "@/lib/client-api";
import type { PendingPaymentInfo } from "@/lib/types";
import IyzicoCheckoutForm from "./iyzico-checkout-form";

interface ResumeResult {
  orderNumber: string;
  paymentPageUrl: string;
}

function formatMoney(value: string) {
  return Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 });
}

// bkz. satın alma denetimi PF-3: sayfa yenilenince/geri gelinince ödeme formu
// kayboluyor, kendi rezervasyonu yüzünden stok-1 ürün sepetten düşmüş
// görünüyordu. Sunucu bu oturumun/müşterinin hâlâ geçerli olabilecek bekleyen
// ödemesini bildirir; buradan AYNI siparişin iyzico formuna dönülür (yeni
// sipariş ya da yeni stok rezervasyonu açılmaz).
export default function PendingPaymentResume({
  pending,
  compact = false,
  auto = false,
}: {
  pending: PendingPaymentInfo;
  compact?: boolean;
  auto?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ResumeResult | null>(null);
  const [dismissed, setDismissed] = useState(false);

  const started = useRef(false);
  const inFlight = useRef(false);
  const resume = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setError(null);
    try {
      setResult(await mutateJson<ResumeResult>("/checkout/pending-payment/resume", "POST", { orderNumber: pending.orderNumber }));
    } catch (err) {
      setError(
        err instanceof ClientApiError && err.code === "payment_unavailable" ? err.message : err instanceof ClientApiError && err.status === 404
          ? "Ödeme oturumuna ulaşılamadı. Yeniden ödeme yapmadan önce sipariş durumunu kontrol edin."
          : "Bekleyen ödemeye şu anda dönülemedi, lütfen biraz sonra tekrar deneyin.",
      );
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [pending.orderNumber]);

  useEffect(() => {
    if (!auto || started.current) return;
    started.current = true;
    void resume();
  }, [auto, resume]);

  if (result) return <IyzicoCheckoutForm {...result} />;


  if (dismissed) return null;

  return (
    <div className={compact ? "cart-stock-notice" : "form-card"}>
      <p>
        <i className="fas fa-clock" /> <strong>Bekleyen bir ödemeniz var</strong> — #{pending.orderNumber} numaralı siparişiniz
        ({formatMoney(pending.total)} ₺) için ödeme henüz tamamlanmadı. Tekrar ödeme yapmadan önce bu ödemeye devam edin.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        <button type="button" className="btn btn-primary btn-sm" onClick={resume} disabled={loading}>
          {loading ? "Yükleniyor..." : "Ödemeye Devam Et"}
        </button>
        {compact && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDismissed(true)}>
            Yeni ödeme yapacağım
          </button>
        )}
      </div>
      {error && <div role="alert">
        <p className="error-text">{error}</p>
        <a href={"/siparis-sonucu?success=pending&order="+encodeURIComponent(pending.orderNumber)}>Sipariş durumunu kontrol et</a>
      </div>}
    </div>
  );
}
