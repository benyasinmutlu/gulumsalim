import type { ProductBadge } from "./types";

export function productBadgeLabel(badge: ProductBadge) {
  if (badge.kind === "new") return "Yeni Ürün";
  if (badge.kind === "low_stock") return "Sınırlı Stok";
  return badge.rank ? `En Çok Satan · ${badge.rank}.` : "En Çok Satan";
}
