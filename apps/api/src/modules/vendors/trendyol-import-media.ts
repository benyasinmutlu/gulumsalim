import { setTimeout as pause } from "node:timers/promises";
import { deleteUnreferencedMedia, productMediaPrefixes } from "../../lib/media-references";
import { deleteObject } from "../../lib/storage";
import { downloadPublicImage } from "../integrations/safe-feed-http";
import { saveProductImage } from "./image-upload.service";

export const MAX_TRENDYOL_IMAGE_SLOTS = 2500;

export type TrendyolImage = { color: string | null; slot: number; source: string };
export type TrendyolImageError = { color: string | null; slot: number; message: string };
type StoredImage = { url: string; variantColor: string | null; sortOrder: number };

export function trendyolImageUrl(source: string): URL | null {
  try {
    const url = new URL(source);
    if (url.origin === "https://cdn.dsmcdn.com" && !url.username && !url.password &&
        !url.hash && !url.search && /^\/[\w/-]+\.(jpe?g|png|webp)$/i.test(url.pathname)) {
      return url;
    }
  } catch {
    // Geçersiz adres satır raporunda gösterilir.
  }
  return null;
}

async function fetchImage(url: URL) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    try {
      response = await downloadPublicImage(url);
    } catch (error) {
      if (error instanceof Error && error.message === "Görsel dosyası 8 MB sınırını aşıyor") throw error;
      if (attempt === 1) throw new Error("Görsel indirilemedi veya istek zaman aşımına uğradı.");
    }
    if (response) {
      if (response.status === 200) return response;
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      if (!retryable || attempt === 1) throw new Error(`CDN, HTTP ${response.status} döndürdü.`);
    }
    await pause(350);
  }
  throw new Error("Görsel indirilemedi.");
}

async function storeImage(vendorId: number, source: string, objectKey?: string): Promise<string> {
  const url = trendyolImageUrl(source);
  if (!url) throw new Error("Trendyol CDN görsel bağlantısı geçersiz.");
  const response = await fetchImage(url);
  const { body } = response;
  const mime = body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff ? "image/jpeg"
    : body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
    : body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP" ? "image/webp"
    : null;
  if (!mime) throw new Error("İndirilen dosya JPEG, PNG veya WebP biçiminde değil.");
  try {
    return await saveProductImage(vendorId, body, mime, objectKey);
  } catch {
    throw new Error("Görsel işlenemedi veya depoya yazılamadı.");
  }
}

export async function discardTrendyolImages(images: readonly StoredImage[]): Promise<void> {
  for (const url of new Set(images.map((image) => image.url))) await deleteObject(url);
}

export function discardUncommittedTrendyolImages(vendorId: number, images: readonly StoredImage[]): Promise<void> {
  return deleteUnreferencedMedia(images.map((image) => image.url), productMediaPrefixes(vendorId));
}

export async function stageTrendyolImages(vendorId: number, slots: readonly TrendyolImage[], keys: ReadonlyMap<string, string>) {
  const cache = new Map<string, Promise<{ url: string } | { message: string }>>();
  const images: StoredImage[] = [];
  const errors: TrendyolImageError[] = [];

  function stage(source: string) {
    let pending = cache.get(source);
    if (!pending) {
      pending = storeImage(vendorId, source, keys.get(source)).then(
        (url) => ({ url }),
        (error: unknown) => ({ message: error instanceof Error ? error.message : "Görsel aktarılamadı." }),
      );
      cache.set(source, pending);
    }
    return pending;
  }

  for (let start = 0; start < slots.length; start += 2) {
    // İşçi başına en fazla iki indirme. Sonucu Excel sırasına göre yaz.
    const batch = slots.slice(start, start + 2);
    const results = await Promise.all(batch.map((image) => stage(image.source)));
    for (const [index, result] of results.entries()) {
      const { color, slot } = batch[index]!;
      if ("url" in result) images.push({ url: result.url, variantColor: color, sortOrder: start + index });
      else errors.push({ color, slot, message: result.message });
    }
  }
  return { images, errors };
}
