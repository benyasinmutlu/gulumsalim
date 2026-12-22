"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { fetchJson } from "@/lib/client-api";

export interface VendorUnreadSummary {
  notifications: number;
  // adminMessages + customerMessages (sidebar "Mesajlar" rozeti).
  messages: number;
  adminMessages: number;
  customerMessages: number;
  pendingOrders: number;
  // Satıcının kararını ya da teslim almasını bekleyen müşteri iade talepleri.
  refundRequests: number;
}

interface UnreadSummaryContextValue {
  summary: VendorUnreadSummary | null;
  refresh: () => void;
}

const UnreadSummaryContext = createContext<UnreadSummaryContextValue>({ summary: null, refresh: () => {} });

const POLL_MS = 30_000;

// Panelin tüm rozetleri (sidebar, mobil alt menü, sayfa içi sekmeler) TEK bir
// /vendor/unread-summary isteğini paylaşır: eskiden her UnreadBadge kendi
// isteğini atıyordu (her 30 sn'de 5 paralel istek). Sayfa geçişinde ve 30
// saniyede bir yenilenir; bir sayfa okundu işaretledikten sonra refresh() çağırabilir.
export function UnreadSummaryProvider({ children }: { children: React.ReactNode }) {
  const [summary, setSummary] = useState<VendorUnreadSummary | null>(null);
  const pathname = usePathname();
  const inFlight = useRef(false);

  const refresh = useCallback(() => {
    if (inFlight.current) return;
    inFlight.current = true;
    fetchJson<VendorUnreadSummary>("/vendor/unread-summary")
      .then(setSummary)
      .catch(() => {})
      .finally(() => {
        inFlight.current = false;
      });
  }, []);

  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, POLL_MS);
    return () => clearInterval(interval);
  }, [refresh, pathname]);

  return <UnreadSummaryContext.Provider value={{ summary, refresh }}>{children}</UnreadSummaryContext.Provider>;
}

export function useUnreadSummary(): UnreadSummaryContextValue {
  return useContext(UnreadSummaryContext);
}
