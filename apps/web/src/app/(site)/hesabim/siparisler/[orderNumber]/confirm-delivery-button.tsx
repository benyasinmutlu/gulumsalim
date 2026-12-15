"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ClientApiError, mutateJson } from "@/lib/client-api";

// Owner kararı (2026-12-15): PTT dışı kargoda teslimi satıcı değil müşteri
// onaylar. Onay, 14 günlük cayma (iade) süresini başlatır; onay verilmezse
// kalem kargoya verilişten belli bir süre sonra otomatik teslim sayılır.
export default function ConfirmDeliveryButton({ orderNumber, orderItemId, productName }: { orderNumber: string; orderItemId: number; productName: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (!window.confirm(`"${productName}" ürününü teslim aldığınızı onaylıyor musunuz? 14 günlük iade süreniz bugünden başlar.`)) return;
    setLoading(true);
    setError(null);
    try {
      await mutateJson(`/orders/${encodeURIComponent(orderNumber)}/items/${orderItemId}/confirm-delivery`, "POST", {});
      router.refresh();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Teslim onayı kaydedilemedi, lütfen tekrar deneyin");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="order-item-confirm-delivery">
      <button type="button" className="btn btn-primary btn-sm" disabled={loading} onClick={confirm}>
        {loading ? "Kaydediliyor..." : "Teslim Aldım"}
      </button>
      {error && <p className="refund-error">{error}</p>}
    </div>
  );
}
