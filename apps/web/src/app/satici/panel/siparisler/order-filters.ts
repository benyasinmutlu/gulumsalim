import type { VendorOrderFilter } from "@/lib/types";

// Satıcı sipariş listesi filtreleri (API: vendor-orders.list.ts ile aynı).
// Sunucu bileşeni (page.tsx) de kullandığı için "use client" dosyasından ayrı.
export const VENDOR_ORDER_FILTERS: readonly VendorOrderFilter[] = [
  "all",
  "open",
  "pending",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
  "refunded",
  "refund_requests",
  "overdue",
];

export function parseVendorOrderFilter(value: string | undefined): VendorOrderFilter {
  return (VENDOR_ORDER_FILTERS as readonly string[]).includes(value ?? "") ? (value as VendorOrderFilter) : "all";
}
