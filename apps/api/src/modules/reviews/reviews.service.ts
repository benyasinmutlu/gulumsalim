import { deleteReview, findReviewableOrderItem, insertReview, notifyVendorOfApprovedReview, updateReviewStatus } from "./reviews.repository";
import { syncProductToIndexInBackground } from "../catalog/search-index.service";
import { isUniqueViolation } from "../../lib/pg-errors";

export class NotPurchasedError extends Error {}
export class AlreadyReviewedError extends Error {}

export async function submitReview(
  customerId: number,
  productId: number,
  data: { rating: number; comment?: string; photoWebp?:string },
) {
  const orderItem = await findReviewableOrderItem(customerId, productId);
  if (!orderItem) throw new NotPurchasedError();

  try {
    return await insertReview({
      productId,
      customerId,
      orderItemId: orderItem.id,
      rating: data.rating,
      comment: data.comment,
      ...(data.photoWebp && {photoWebp:data.photoWebp}),
    });
  } catch (err) {
    // Çift tıklama gibi bir yarış durumunda unique index bunu yakalar
    // (bkz. db/schema/catalog.ts uniq_reviews_order_item).
    // bkz. mağaza denetimi VB-12: drizzle hatayı sarar, pg kodu cause içinde.
    if (isUniqueViolation(err)) {
      throw new AlreadyReviewedError();
    }
    throw err;
  }
}

// bkz. listeleme denetimi PL-7 / mağaza denetimi VU-23: arama indeksindeki
// avgRating/reviewCount (search-index.service.ts) yalnız onaylı
// değerlendirmelerden hesaplanır; moderasyon ve silme sonrası ürün yeniden
// senkronlanır (arka planda, hata loglanır, isteği düşürmez). Satıcı
// bildirimi de onay anında gider.
export async function moderateProductReview(reviewId: number, status: "approved" | "rejected" | "pending") {
  const result = await updateReviewStatus(reviewId, status);
  if (!result) return null;
  if (result.changed) {
    syncProductToIndexInBackground(result.productId, "review moderation");
    if (status === "approved") {
      notifyVendorOfApprovedReview(result.productId).catch((err) =>
        console.warn("[reviews] onay bildirimi gönderilemedi", err instanceof Error ? err.message : err),
      );
    }
  }
  return result;
}

export async function removeProductReview(reviewId: number): Promise<boolean> {
  const deleted = await deleteReview(reviewId);
  if (!deleted) return false;
  if (deleted.status === "approved") syncProductToIndexInBackground(deleted.productId, "review deletion");
  return true;
}
