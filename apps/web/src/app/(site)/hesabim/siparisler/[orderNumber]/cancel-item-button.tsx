"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ClientApiError, mutateJson } from "@/lib/client-api";

// bkz. satın alma denetimi PF-9: ödemesi alınmış ama henüz kargoya
// verilmemiş kalemi müşteri kendisi iptal eder; para iadesi ödemede
// kullanılan karta yapılır.
export default function CancelItemButton({ orderNumber, orderItemId, productName }: { orderNumber: string; orderItemId: number; productName: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    if (!window.confirm(`"${productName}" ürününü iptal etmek istediğinize emin misiniz? Ödediğiniz tutar kartınıza iade edilecektir.`)) return;
    setLoading(true);
    setError(null);
    try {
      await mutateJson(`/orders/${encodeURIComponent(orderNumber)}/items/${orderItemId}/cancel`, "POST", {});
      router.refresh();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Ürün iptal edilemedi, lütfen tekrar deneyin");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="order-item-cancel">
      <button type="button" className="btn btn-sec btn-sm" disabled={loading} onClick={cancel}>
        {loading ? "İptal ediliyor..." : "Ürünü İptal Et"}
      </button>
      {error && <p className="refund-error">{error}</p>}
    </div>
  );
}
