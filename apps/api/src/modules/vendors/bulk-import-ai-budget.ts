import { Redis } from "ioredis";
import { env } from "../../config/env";

// Toplu yüklemede "akıllı tamamlama" (AI) satır başına bir LLM çağrısı yapar.
// Maliyet kontrolü: tek yüklemede en fazla AI_ENRICH_ROWS_PER_IMPORT satır,
// satıcı başına günde en fazla AI_ENRICH_ROWS_PER_VENDOR_PER_DAY satır AI ile
// tamamlanır; kalan satırlar kural tabanlı tamamlanır (yükleme engellenmez).
export const AI_ENRICH_ROWS_PER_IMPORT = 50;
export const AI_ENRICH_ROWS_PER_VENDOR_PER_DAY = 200;

export const AI_BUDGET_FALLBACK_WARNING =
  "Akıllı tamamlama kotası doldu; bu satır kural tabanlı tamamlandı (yüklemede ilk 50, günde en fazla 200 ürün AI ile tamamlanır).";

export type AiBudgetRedis = Pick<Redis, "incrby" | "decrby" | "expire">;

function dayKey(vendorId: number, now: Date) {
  // Gün sınırı Türkiye saatine göre (UTC+3, yaz saati yok).
  const istanbul = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  return `ai-enrich:bulk:vendor:${vendorId}:${istanbul.toISOString().slice(0, 10)}`;
}

// İstenen satır sayısından günlük kotaya sığan kısmı ayırır ve döndürür.
// Redis erişilemezse 0 döner (AI kapalı, kural tabanlı devam: güvenli taraf).
export async function reserveBulkAiBudget(
  redis: AiBudgetRedis,
  vendorId: number,
  requested: number,
  now: Date = new Date(),
): Promise<number> {
  const wanted = Math.max(0, Math.min(requested, AI_ENRICH_ROWS_PER_IMPORT));
  if (wanted === 0) return 0;
  const key = dayKey(vendorId, now);
  try {
    const total = await redis.incrby(key, wanted);
    await redis.expire(key, 2 * 24 * 60 * 60);
    const before = total - wanted;
    const granted = Math.max(0, Math.min(wanted, AI_ENRICH_ROWS_PER_VENDOR_PER_DAY - before));
    if (granted < wanted) await redis.decrby(key, wanted - granted);
    return granted;
  } catch {
    return 0;
  }
}

let sharedRedis: Redis | null = null;
// Kota sayacı için ayrı, kısa denemeli bağlantı (BullMQ bağlantısı
// maxRetriesPerRequest:null ile Redis yokken komutu sonsuza dek bekletir).
export function bulkAiBudgetRedis(): AiBudgetRedis {
  if (!sharedRedis) {
    sharedRedis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 5_000 });
    sharedRedis.on("error", () => {});
  }
  return sharedRedis;
}
