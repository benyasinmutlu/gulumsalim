"use client";

import { useCallback, useEffect, useState } from "react";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";

interface OutboxItem {
  id: number;
  eventType: string;
  aggregateType: string;
  aggregateId: number;
  orderId: number | null;
  vendorId: number | null;
  status: string;
  attempts: number;
  lastError: string | null;
  reviewNote: string | null;
  createdAt: string;
}

interface OutboxResponse {
  items: OutboxItem[];
  counts: Record<string, number>;
  worker: { enabled: boolean; provider: string | null; dryRun: boolean };
}

const STATUS_LABEL: Record<string, string> = {
  pending: "Bekliyor",
  processing: "İşleniyor",
  done: "Aktarıldı",
  failed: "Başarısız",
  unknown_outcome: "Sonucu belirsiz",
  needs_review: "İnceleme bekliyor",
  skipped: "Atlandı",
};

const EVENT_LABEL: Record<string, string> = {
  "order.paid": "Sipariş ödendi",
  "order_item.cancelled_after_payment": "Ödeme sonrası iptal",
  "order_item.delivered": "Teslim (komisyon)",
  "refund.completed": "İade tamamlandı",
  "payout.paid": "Satıcı ödemesi",
  "payment.orphaned": "Geç gelen ödeme",
  "vendor_adjustment.recorded": "Satıcı kesintisi",
  "vendor_adjustment.reversed": "Kesinti iptali",
  "ai_usage.charged": "Yapay zekâ ücreti",
};

// Takılan olaylar aynı siparişin sonraki muhasebe olaylarını bekletir; burada
// admin "Tekrar dene" (sorun giderildi) ya da "Elle halledildi" (belge
// muhasebe programında elle düzenlendi) ile kuyruğu açar.
const ATTENTION = ["needs_review", "failed", "unknown_outcome"] as const;

export default function AccountingManager() {
  const [status, setStatus] = useState<string>("needs_review");
  const [data, setData] = useState<OutboxResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async (filter: string) => {
    setError(null);
    try {
      setData(await fetchJson<OutboxResponse>(`/admin/accounting/outbox${filter ? `?status=${filter}` : ""}`));
    } catch {
      setError("Muhasebe kuyruğu yüklenemedi");
    }
  }, []);

  useEffect(() => {
    void load(status);
  }, [load, status]);

  async function resolve(item: OutboxItem, action: "retry" | "skip") {
    const question = action === "retry"
      ? "Sorun giderildiyse olay yeniden denensin. Kısa bir not yazın (ör. \"Mikro'da hizmet kartı açıldı\"):"
      : "Belge muhasebe programında elle düzenlendiyse olay kapatılsın. Ne yapıldığını yazın (ör. \"İade faturası SYE-43 kesildi\"):";
    const note = window.prompt(question)?.trim();
    if (!note) return;
    if (note.length < 3) {
      alert("Not en az 3 karakter olmalı");
      return;
    }
    setBusyId(item.id);
    try {
      await mutateJson(`/admin/accounting/outbox/${item.id}/resolve`, "POST", { action, note });
      await load(status);
    } catch (err) {
      alert(err instanceof ClientApiError ? err.message : "İşlem kaydedilemedi");
    } finally {
      setBusyId(null);
    }
  }

  const counts = data?.counts ?? {};
  return (
    <div className="admin-card">
      <div className="admin-card-header">
        <h2>Muhasebe Aktarımı</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Durum">
          <option value="">Tümü</option>
          {Object.entries(STATUS_LABEL).map(([value, label]) => (
            <option key={value} value={value}>
              {label} ({counts[value] ?? 0})
            </option>
          ))}
        </select>
      </div>
      <div className="admin-card-body">
        {data && (
          <p style={{ marginTop: 0 }}>
            Aktarım: {data.worker.enabled && data.worker.provider ? `${data.worker.provider}${data.worker.dryRun ? " (deneme modu, yazmaz)" : ""}` : "kapalı (olaylar kuyrukta birikiyor)"}
            {" · "}İnceleme bekleyen {counts.needs_review ?? 0}, başarısız {counts.failed ?? 0}, sonucu belirsiz {counts.unknown_outcome ?? 0}
          </p>
        )}
        {error && <p style={{ color: "var(--admin-danger, #c62828)" }}>{error}</p>}
        {!data ? (
          "Yükleniyor..."
        ) : data.items.length === 0 ? (
          <div className="admin-empty">Bu durumda olay yok.</div>
        ) : (
          <table className="admin-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Olay</th>
                <th>Sipariş / satıcı</th>
                <th>Durum</th>
                <th>Açıklama</th>
                <th>Tarih</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => (
                <tr key={item.id}>
                  <td>{item.id}</td>
                  <td>{EVENT_LABEL[item.eventType] ?? item.eventType}</td>
                  <td>
                    {item.orderId ? `Sipariş #${item.orderId}` : "-"}
                    {item.vendorId ? ` · Satıcı #${item.vendorId}` : ""}
                  </td>
                  <td>
                    {STATUS_LABEL[item.status] ?? item.status}
                    {item.attempts > 0 ? ` (${item.attempts} deneme)` : ""}
                  </td>
                  <td style={{ maxWidth: 420, wordBreak: "break-word" }}>
                    {item.lastError ?? ""}
                    {item.reviewNote ? <div style={{ opacity: 0.7 }}>Not: {item.reviewNote}</div> : null}
                  </td>
                  <td>{new Date(item.createdAt).toLocaleString("tr-TR")}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    {(ATTENTION as readonly string[]).includes(item.status) && item.eventType !== "payment.orphaned" ? (
                      <>
                        <button className="admin-btn admin-btn-secondary admin-btn-sm" disabled={busyId === item.id} onClick={() => resolve(item, "retry")}>
                          Tekrar dene
                        </button>{" "}
                        <button className="admin-btn admin-btn-success admin-btn-sm" disabled={busyId === item.id} onClick={() => resolve(item, "skip")}>
                          Elle halledildi
                        </button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
