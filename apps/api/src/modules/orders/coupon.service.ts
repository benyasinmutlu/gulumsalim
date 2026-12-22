import { countCustomerRedemptions, findCouponByCode, isMemberCustomer } from "./coupon.repository";
import { revokeRewardCouponIfSourceVoid } from "./reward-coupon";
import { kurusToNumber, numberToKurus, percentOfKurus, toKurus } from "../accounting/accounting-money";

export class CouponNotFoundError extends Error {}
export class CouponExpiredError extends Error {}
export class CouponMinOrderError extends Error {
  constructor(public minOrderAmount: number) {
    super("Bu kupon için minimum sepet tutarına ulaşılmadı");
  }
}
export class CouponUsageLimitError extends Error {}
// Owner kuralı + satın alma denetimi PF-13: kuponlar yalnız üyelere özeldir
// (misafir alışverişte kupon kullanılamaz/kazanılamaz). Böylece farklı
// misafir e-postalarıyla kupon limitini sıfırlama yolu da kapanır.
export class CouponMembersOnlyError extends Error {}

export interface CouponRow {
  id: number;
  code: string;
  type: "percent" | "fixed";
  value: string;
  minOrderAmount: string | null;
  maxUsesTotal: number | null;
  maxUsesPerCustomer: number;
  usedCount: number;
  startsAt: Date | null;
  endsAt: Date | null;
  isActive: boolean;
  // Kişiye özel kupon (ödül kuponu): yalnız bu müşteri kullanabilir.
  customerId?: number | null;
  // Ödül kuponunu doğuran sipariş; tamamen iptal/iade olursa kupon geçersiz.
  sourceOrderId?: number | null;
}

// Sepet/checkout'un HER ikisi de (tam sepet ya da selectedLines ile
// daraltılmış alt küme) aynı fonksiyonu kullanır - indirim her zaman o an
// ÖDENECEK subtotal'a göre hesaplanır, asla sepetin tamamına göre değil
// (bkz. checkout.routes.ts filterCartBySelection ile aynı prensip).
export async function validateAndComputeDiscount(
  code: string,
  customerId: number | undefined,
  subtotal: number,
): Promise<{ coupon: CouponRow; discountAmount: number }> {
  if (!(await isMemberCustomer(customerId))) throw new CouponMembersOnlyError();
  const coupon = await findCouponByCode(code);
  if (!coupon || !coupon.isActive) throw new CouponNotFoundError();
  // Başkasına özel kupon, varlığı da sızdırılmadan "geçersiz" sayılır.
  if (coupon.customerId && coupon.customerId !== customerId) throw new CouponNotFoundError();
  if (coupon.sourceOrderId && (await revokeRewardCouponIfSourceVoid(coupon.id, coupon.sourceOrderId))) {
    throw new CouponNotFoundError();
  }

  const now = new Date();
  if (coupon.startsAt && coupon.startsAt > now) throw new CouponExpiredError();
  if (coupon.endsAt && coupon.endsAt < now) throw new CouponExpiredError();

  if (coupon.minOrderAmount && subtotal < Number(coupon.minOrderAmount)) {
    throw new CouponMinOrderError(Number(coupon.minOrderAmount));
  }

  if (coupon.maxUsesTotal !== null && coupon.usedCount >= coupon.maxUsesTotal) {
    throw new CouponUsageLimitError();
  }

  if (customerId) {
    const usedByCustomer = await countCustomerRedemptions(coupon.id, customerId);
    if (usedByCustomer >= coupon.maxUsesPerCustomer) throw new CouponUsageLimitError();
  }

  return { coupon, discountAmount: couponDiscountAmount(coupon, subtotal) };
}

// İndirim tam kuruşta hesaplanır: yüzde kuponda yarım kuruş yukarı yuvarlanır
// (20.70 TL'nin %5'i = 1.04 TL; float Math.round 1.03 verebiliyordu), sabit
// tutarlı kupon ara toplamı aşamaz.
export function couponDiscountAmount(coupon: Pick<CouponRow, "type" | "value">, subtotal: number): number {
  const subtotalKurus = numberToKurus(Math.max(0, subtotal));
  if (coupon.type === "percent") return kurusToNumber(percentOfKurus(subtotalKurus, coupon.value));
  const valueKurus = toKurus(coupon.value) ?? numberToKurus(Number(coupon.value));
  return kurusToNumber(valueKurus < subtotalKurus ? valueKurus : subtotalKurus);
}
