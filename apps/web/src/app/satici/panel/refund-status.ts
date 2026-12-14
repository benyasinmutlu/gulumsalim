import type { VendorRefund } from "@/lib/types";

// Siparişler ve Finans sayfalarının ortak iade durumu etiketleri.
// bkz. mağaza UI denetimi VU-2: Finans sayfası yalnız 3 durumu tanıyordu ve
// "item_received"/"refunding"/"refunded" satırında çöküyordu.
export const REFUND_STATUS_LABEL: Record<VendorRefund["status"], string> = {
  pending: "İade Bekliyor (karar sizde)",
  approved: "Onaylandı, kargo bekleniyor",
  rejected: "İade Reddedildi",
  item_received: "Ürün Teslim Alındı",
  refunding: "Para İadesi Kontrol Ediliyor",
  refunded: "Para İade Edildi",
};

export const REFUND_STATUS_CLASS: Record<VendorRefund["status"], string> = {
  pending: "warn",
  approved: "info",
  rejected: "danger",
  item_received: "purple",
  refunding: "warn",
  refunded: "success",
};

// API'ye ileride yeni bir durum eklenirse sayfa çökmez, ham değer gösterilir.
export function refundStatusBadge(status: string): { cls: string; label: string } {
  const known = status as VendorRefund["status"];
  return {
    cls: REFUND_STATUS_CLASS[known] ?? "muted",
    label: REFUND_STATUS_LABEL[known] ?? status,
  };
}
