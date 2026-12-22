"use client";

import { useEffect, useState } from "react";
import MessagesThread from "./messages-thread";
import CustomerMessages from "./customer-messages";
import { useUnreadSummary } from "../unread-summary-context";

export type MessagesTab = "customers" | "admin";

// Bildirim linkleri sekmeyi (?tab=admin / ?tab=customers&customer=<id>) açar.
// ?tab yoksa okunmamış mesajı olan sekme açılır: yalnız yönetimden okunmamış
// mesaj varsa "Yönetimle Mesajlaşma", aksi halde müşteri mesajları. Karar ilk
// sayaçla bir kez verilir; sayaç sonra değişince sekme kendiliğinden atlamaz.
export default function MessagesTabs({
  initialTab,
  initialCustomerId,
}: {
  initialTab: MessagesTab | null;
  initialCustomerId: number | null;
}) {
  const { summary } = useUnreadSummary();
  const [tab, setTab] = useState<MessagesTab | null>(initialTab);

  useEffect(() => {
    if (tab !== null) return;
    if (summary) {
      setTab(summary.adminMessages > 0 && summary.customerMessages === 0 ? "admin" : "customers");
      return;
    }
    // Sayaç alınamazsa sayfa boş kalmasın.
    const fallback = setTimeout(() => setTab((current) => current ?? "customers"), 1500);
    return () => clearTimeout(fallback);
  }, [tab, summary]);

  const customerUnread = summary?.customerMessages ?? 0;
  const adminUnread = summary?.adminMessages ?? 0;

  return (
    <div>
      <div className="tab-nav">
        <button type="button" className={`tab-btn ${tab === "customers" ? "active" : ""}`} onClick={() => setTab("customers")}>
          <i className="fas fa-users" /> Müşteri Mesajları
          {customerUnread > 0 && <span className="badge-count">{customerUnread}</span>}
        </button>
        <button type="button" className={`tab-btn ${tab === "admin" ? "active" : ""}`} onClick={() => setTab("admin")}>
          <i className="fas fa-user-shield" /> Yönetimle Mesajlaşma
          {adminUnread > 0 && <span className="badge-count">{adminUnread}</span>}
        </button>
      </div>
      {tab === null ? (
        <div className="card">
          <div className="card-body">Yükleniyor...</div>
        </div>
      ) : tab === "customers" ? (
        <CustomerMessages initialCustomerId={initialTab === "customers" ? initialCustomerId : null} />
      ) : (
        <MessagesThread />
      )}
    </div>
  );
}
