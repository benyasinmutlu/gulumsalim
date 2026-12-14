import type { Redis } from "ioredis";
import { listSessionTrackedOrderNumbers } from "./checkout-capacity";
import { findOwnPendingOrderLines, findResumablePendingOrder } from "./order.repository";

// bkz. satın alma denetimi PF-3: "kendi" bekleyen siparişi tanıma. Giriş
// yapmış müşteride customerId; misafirde yalnız bu oturumda açılmış
// (checkout-capacity.ts'nin Redis'te izlediği) sipariş numaraları. Başka
// birinin siparişi asla eşleşmez.
export interface OwnPendingSession {
  customerId?: number;
  sessionId?: string;
}

export async function ownPendingSubject(redis: Pick<Redis, "zrange">, session: OwnPendingSession) {
  const orderNumbers = session.sessionId ? await listSessionTrackedOrderNumbers(redis, session.sessionId) : [];
  return { customerId: session.customerId, orderNumbers };
}

// Sepet satırı anahtarları ("productId:variantId", bkz. cart.service.ts lineKey).
export async function findOwnPendingLineKeys(redis: Pick<Redis, "zrange">, session: OwnPendingSession): Promise<Set<string>> {
  const subject = await ownPendingSubject(redis, session);
  if (!subject.customerId && subject.orderNumbers.length === 0) return new Set();
  const lines = await findOwnPendingOrderLines(subject);
  return new Set(lines.map((line) => `${line.productId}:${line.variantId ?? 0}`));
}

export async function findOwnResumablePendingOrder(
  redis: Pick<Redis, "zrange">,
  session: OwnPendingSession,
  windowMs: number,
  orderNumber?: string,
  now = Date.now(),
) {
  const subject = await ownPendingSubject(redis, session);
  if (!subject.customerId && subject.orderNumbers.length === 0) return null;
  return findResumablePendingOrder(subject, new Date(now - windowMs), orderNumber);
}
