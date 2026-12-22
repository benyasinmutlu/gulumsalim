"use client";

import VendorLoadFailure from "../vendor-load-failure";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorNotification } from "@/lib/types";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";

const TYPE_ICON: Record<string, string> = {
  new_order: "fa-shopping-bag",
  new_question: "fa-question-circle",
  admin_message: "fa-envelope",
  customer_message: "fa-comments",
  order_item_cancelled: "fa-ban",
  refund_requested: "fa-rotate-left",
  refund_return_shipped: "fa-truck-ramp-box",
  refund_decided_by_admin: "fa-user-shield",
  ptt_shipment_attention: "fa-triangle-exclamation",
  late_shipment_penalty: "fa-gavel",
};

// bkz. kullanıcı isteği: "bildirimler okunmuyor orayı da düzelt" - kök
// neden: <Link> tıklanınca Next.js navigasyonu HEMEN başlıyordu, "okundu
// işaretle" isteği (CSRF token alma + PATCH, iki ağ isteği) o navigasyon
// yüzünden yarıda kesiliyordu - çoğu bildirim linke sahip olduğu için
// (sipariş/soru bildirimleri) neredeyse hiçbiri gerçekten okundu
// işaretlenmiyordu. Artık navigasyon router.push ile MANUEL yapılıyor,
// "okundu" isteği tamamlanana kadar beklenip SONRA yönlendiriliyor.
export default function NotificationsList() {
  const router = useRouter();
  const [notifications, setNotifications] = useState<VendorNotification[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // bkz. mağaza UI denetimi VU-5: yükleme/işaretleme hataları yutulmuyor;
  // 401'de giriş sayfasına yönlendirilir.
  async function load() {
    try {
      setNotifications(await fetchJson<VendorNotification[]>("/vendor/notifications"));
      setError(null);
    } catch (err) {
      setError(handleVendorApiError(err, "Bildirimler yüklenemedi"));
    }
  }

  const [initialLoadFailed, setInitialLoadFailed] = useState(false);
  useEffect(() => {
    void load().catch(() => setInitialLoadFailed(true));
  }, []);

  async function markRead(id: number) {
    try {
      await mutateJson(`/vendor/notifications/${id}`, "PATCH");
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Bildirim okundu olarak işaretlenemedi"));
    }
  }

  async function markAllRead() {
    try {
      await mutateJson("/vendor/notifications/mark-all-read", "POST");
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Bildirimler okundu olarak işaretlenemedi"));
    }
  }

  async function handleClick(n: VendorNotification) {
    if (!n.isRead) await markRead(n.id);
    if (n.link) router.push(n.link);
  }

  if (initialLoadFailed) {
    return <VendorLoadFailure onRetry={() => {
      setInitialLoadFailed(false);
      void load().catch(() => setInitialLoadFailed(true));
    }} />;
  }

  return (
    <div className="card">
      <div className="ch">
        <h3>Bildirimler</h3>
        <button className="btn btn-sec btn-sm" onClick={markAllRead}>
          Tümünü Okundu İşaretle
        </button>
      </div>
      {error && (
        <div className="card-body" style={{ paddingBottom: 0 }}>
          <div className="alert alert-er" role="alert">
            <i className="fas fa-exclamation-circle" /> {error}
            {notifications === null && (
              <button type="button" className="btn btn-sec btn-sm" onClick={() => void load()} style={{ marginLeft: 12 }}>
                Tekrar Dene
              </button>
            )}
          </div>
        </div>
      )}
      {notifications === null ? (
        !error && <div className="card-body">Yükleniyor...</div>
      ) : notifications.length === 0 ? (
        <div className="empty">
          <i className="fas fa-bell" />
          <p>Henüz bildirim yok.</p>
        </div>
      ) : (
        <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {notifications.map((n) => {
            const content = (
              <div
                style={{
                  display: "flex",
                  gap: 12,
                  padding: "12px 14px",
                  background: n.isRead ? "transparent" : "var(--pr-light)",
                  borderRadius: 10,
                  border: "1px solid var(--br)",
                }}
              >
                <i className={`fas ${TYPE_ICON[n.type] ?? "fa-bell"}`} style={{ color: "var(--pr)", marginTop: 2 }} />
                <div style={{ flex: 1 }}>
                  <strong style={{ fontSize: 13 }}>{n.title}</strong>
                  {n.message && <p style={{ fontSize: 12.5, color: "var(--tx2)" }}>{n.message}</p>}
                  <span style={{ fontSize: 11, color: "var(--tx3)" }}>{new Date(n.createdAt).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })}</span>
                </div>
              </div>
            );
            return (
              <div key={n.id} onClick={() => handleClick(n)} style={{ cursor: n.link || !n.isRead ? "pointer" : "default" }}>
                {content}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
