"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { fetchJson } from "@/lib/client-api";

interface UnreadSummary {
  pendingOrders: number;
  pendingVendors: number;
  unreadVendorMessages: number;
  unreadContactMessages: number;
  pendingPayouts: number;
  pendingReviews: number;
  pendingBanners: number;
  pendingComplaints: number;
  unreadSiteFeedback: number;
  // Para iadesi admin onayı bekleyen talepler + incelenmemiş eşleşmeyen ödemeler.
  refundAttention: number;
  orphanedPayments: number;
  // Satıcının günlerdir yanıtlamadığı müşteri iade talepleri (refundAttention içinde).
  staleVendorRefunds: number;
  // Takılan PTT gönderileri (satıcı denetimi I4).
  pttAttention: number;
}

const POLL_MS = 30_000;

// bkz. satici/panel/unread-badge.tsx - aynı donuk rozet sorunu admin
// tarafında da vardı, her sayfa geçişinde ve 30 saniyede bir yenilenir.
export default function AdminUnreadBadge({ kind, title }: { kind: keyof UnreadSummary; title?: string }) {
  const [count, setCount] = useState(0);
  const pathname = usePathname();

  useEffect(() => {
    let cancelled = false;
    function load() {
      fetchJson<UnreadSummary>("/admin/unread-summary")
        .then((summary) => {
          if (!cancelled) setCount(summary[kind]);
        })
        .catch(() => {});
    }
    load();
    const interval = setInterval(load, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [kind, pathname]);

  if (count === 0) return null;
  return <span className="badge-count" title={title}>{count}</span>;
}
