// bkz. mağaza denetimi VB-11: satıcı, müşterinin teslimat adresi/telefonu
// ve sipariş notunu yalnız kalemi gerçekten hazırlayıp kargolarken görür.
// Teslim edilmiş, iptal edilmiş ya da iade edilmiş kalemlerde bu kişisel
// veriler panel listesinde artık dönmez (KVKK veri minimizasyonu; müşteri
// e-postası ise satıcı DTO'larından tamamen çıkarıldı - PTT'ye sunucu
// tarafında gider).
export const CONTACT_VISIBLE_ITEM_STATUSES = ["pending", "processing", "shipped"] as const;

export function redactClosedOrderContact<T extends { vendorStatus: string; shippingAddress: unknown; orderNote: string | null }>(
  row: T,
): Omit<T, "shippingAddress" | "orderNote"> & { shippingAddress: T["shippingAddress"] | null; orderNote: string | null } {
  if (CONTACT_VISIBLE_ITEM_STATUSES.some(status => status === row.vendorStatus)) return row;
  return { ...row, shippingAddress: null, orderNote: null };
}
