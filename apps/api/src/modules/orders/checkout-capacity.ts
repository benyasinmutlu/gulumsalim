import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { countPendingOrdersByNumber, countPendingOrdersForCustomer } from "./order.repository";

// bkz. güvenlik denetimi H2: stok, ödemesi henüz yapılmamış ("pending")
// sipariş oluşturulurken rezerve edilir ve ancak reconcile turunda (15 dk
// bayatlık + 5 dk aralık) serbest kalır. Misafir checkout'u giriş
// gerektirmediği için bir betik rastgele e-postalarla art arda bekleyen
// sipariş açıp tüm stoğu kilitleyebiliyordu. Aynı anda açık bekleyen
// sipariş sayısı müşteri (= misafir e-postası, çünkü misafir kaydı e-postaya
// bağlı), IP ve oturum başına sınırlanır. Stok rezervasyonu ve reconcile
// zamanlaması DEĞİŞMEDİ.
export const MAX_OPEN_PENDING_ORDERS = 3;
// IP sınırı daha gevşek: mobil operatörlerin CGNAT'ı ve ofis/okul ağları
// çok sayıda gerçek müşteriyi tek IP arkasında toplar. Botu asıl
// oturum ve müşteri (misafir e-postası) sınırları durdurur; IP sınırı yalnız
// her istekte yeni oturum + yeni e-posta kullanan betiğe karşı tavan koyar.
export const MAX_OPEN_PENDING_ORDERS_PER_IP = 10;

// IP/oturum için siparişlerde kolon olmadığından (migration yok) son
// açılan sipariş numaraları Redis'te tutulur; durumları her kontrolde
// DB'den okunur, yani ödenen/başarısız olanlar sayılmaz. Bekleyen bir
// sipariş reconcile birikse bile bu pencereden çok önce kapanır.
const TRACK_WINDOW_SECONDS = 6 * 60 * 60;
const TRACK_MAX_ENTRIES = 50;

export class TooManyPendingOrdersError extends Error {}

export interface CheckoutSubjects {
  ip?: string;
  sessionId?: string;
}

type TrackingRedis = Pick<Redis, "zadd" | "zrange" | "zremrangebyscore" | "zremrangebyrank" | "expire">;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function trackingTargets(subjects: CheckoutSubjects): { key: string; max: number }[] {
  const targets: { key: string; max: number }[] = [];
  if (subjects.ip) targets.push({ key: `checkout-open:ip:${hash(subjects.ip)}`, max: MAX_OPEN_PENDING_ORDERS_PER_IP });
  if (subjects.sessionId) targets.push({ key: `checkout-open:session:${hash(subjects.sessionId)}`, max: MAX_OPEN_PENDING_ORDERS });
  return targets;
}

export function pendingOrderTrackingKeys(subjects: CheckoutSubjects): string[] {
  return trackingTargets(subjects).map((target) => target.key);
}

export async function assertPendingOrderCapacity(
  redis: TrackingRedis,
  customerId: number,
  subjects: CheckoutSubjects,
): Promise<void> {
  if ((await countPendingOrdersForCustomer(customerId)) >= MAX_OPEN_PENDING_ORDERS) {
    throw new TooManyPendingOrdersError();
  }
  const cutoff = Date.now() - TRACK_WINDOW_SECONDS * 1000;
  for (const { key, max } of trackingTargets(subjects)) {
    await redis.zremrangebyscore(key, 0, cutoff);
    const orderNumbers = await redis.zrange(key, -TRACK_MAX_ENTRIES, -1);
    if (orderNumbers.length < max) continue;
    if ((await countPendingOrdersByNumber(orderNumbers)) >= max) {
      throw new TooManyPendingOrdersError();
    }
  }
}

export async function trackPendingOrder(redis: TrackingRedis, orderNumber: string, subjects: CheckoutSubjects): Promise<void> {
  const now = Date.now();
  for (const key of pendingOrderTrackingKeys(subjects)) {
    await redis.zadd(key, now, orderNumber);
    await redis.zremrangebyrank(key, 0, -(TRACK_MAX_ENTRIES + 1));
    await redis.expire(key, TRACK_WINDOW_SECONDS);
  }
}

// bkz. satın alma denetimi PF-3: bu oturumda açılmış son sipariş numaraları
// (misafirin "kendi" bekleyen siparişini tanımak için; durum DB'den okunur).
export async function listSessionTrackedOrderNumbers(redis: Pick<Redis, "zrange">, sessionId: string): Promise<string[]> {
  const [key] = pendingOrderTrackingKeys({ sessionId });
  if (!key) return [];
  return redis.zrange(key, -TRACK_MAX_ENTRIES, -1);
}
