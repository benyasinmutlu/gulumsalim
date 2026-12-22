"use client";

import { useUnreadSummary, type VendorUnreadSummary } from "./unread-summary-context";

// bkz. kullanıcı geri bildirimi: "bildirimler de de sıkıntı var" - rozet
// sadece panel açıldığında bir kez çekiliyordu. Artık sayılar panel
// layout'undaki UnreadSummaryProvider'dan gelir: tüm rozetler TEK isteği
// paylaşır, her sayfa geçişinde ve 30 saniyede bir yenilenir.
export default function UnreadBadge({
  kind,
  title,
  tone,
}: {
  kind: keyof VendorUnreadSummary;
  title?: string;
  tone?: "warn";
}) {
  const { summary } = useUnreadSummary();
  const count = summary?.[kind] ?? 0;
  if (count === 0) return null;
  return (
    <span className="badge-count" title={title} style={tone === "warn" ? { background: "var(--wa)" } : undefined}>
      {count}
    </span>
  );
}
