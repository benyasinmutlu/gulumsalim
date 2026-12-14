import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "../db/client";
import {
  categories,
  collections,
  customers,
  homepageSections,
  orderRefunds,
  pages,
  productImages,
  products,
  promoBannerImages,
  promoBanners,
  settings,
  sliders,
  vendorSocialPosts,
  vendorStoreSlides,
  vendors,
} from "../db/schema/index";
import { deleteObject, isOwnedStoredObject } from "./storage";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

// bkz. güvenlik denetimi C1: depodaki bir dosyayı silmeden önce, o URL'yi
// tutan BAŞKA bir satır kalmadığından emin olmak için taranan kolonlar.
// Yeni bir görsel/video kolonu eklenirse buraya da eklenmeli.
// URL'yi birebir (tek değer olarak) tutan kolonlar:
export const EXACT_MEDIA_COLUMNS: readonly AnyPgColumn[] = [
  productImages.url,
  products.videoUrl,
  categories.image,
  collections.coverImage,
  sliders.image,
  promoBanners.image,
  promoBannerImages.image,
  customers.avatarUrl,
  vendors.logo,
  vendors.coverImage,
  vendorStoreSlides.image,
  vendorSocialPosts.image,
];

// URL'yi bir metnin/JSON'un İÇİNDE taşıyabilen kolonlar (CMS HTML'i, site
// ayarları, anasayfa bölüm config'i, iade fotoğrafı listesi):
export const EMBEDDING_MEDIA_COLUMNS: readonly AnyPgColumn[] = [
  pages.content,
  settings.value,
  homepageSections.config,
  orderRefunds.photos,
];

// Satıcının yükleme uçlarının yazdığı önekler (bkz. vendor-auth.routes.ts
// logo/kapak, vendor-store-content.routes.ts slayt/sosyal görsel). Satıcı
// banner'ları admin banner'larıyla AYNI "site/promo-banners/" klasörüne
// yüklendiği için o önek sahiplik kanıtı değildir; orada koruma referans
// kontrolüdür.
export function vendorMediaPrefixes(vendorId: number): string[] {
  return [`vendors/${vendorId}/`, "site/promo-banners/"];
}

// bkz. vendor-store-content.routes.ts /vendor/social-posts/upload-image -
// sosyal gönderi kapak görseli yalnızca bu önekle yüklenir.
export function socialPostImagePrefixes(vendorId: number): string[] {
  return [`vendors/${vendorId}/social/`];
}

// bkz. image-upload.service.ts (products/{vendorId}) ve video yükleme
// (videos/{vendorId}) - feed'den gelen harici görsel URL'leri bu öneklere
// hiçbir zaman uymaz, dolayısıyla silinmez.
export function productMediaPrefixes(vendorId: number): string[] {
  return [`products/${vendorId}/`, `videos/${vendorId}/`];
}

export function buildMediaReferenceQuery(urls: readonly string[]): SQL {
  const candidates = sql.join(urls.map((url) => sql`(${url}::text)`), sql`, `);
  const checks = [
    ...EXACT_MEDIA_COLUMNS.map((column) => sql`exists (select 1 from ${column.table} where ${column} = u.url)`),
    ...EMBEDDING_MEDIA_COLUMNS.map((column) => sql`exists (select 1 from ${column.table} where strpos(${column}::text, u.url) > 0)`),
  ];
  return sql`select u.url from (values ${candidates}) as u(url) where ${sql.join(checks, sql` or `)}`;
}

// Verilen URL'lerden hâlâ en az bir satırın referans verdiklerini döner.
// Çağıran, kendi satırlarını sildikten SONRA (aynı transaction içinde de
// olabilir) çağırmalı ki kalan her referans "başka bir satır" olsun.
export async function findReferencedMediaUrls(executor: Executor, urls: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(urls.filter((url) => url.length > 0))];
  if (unique.length === 0) return new Set();
  const result = await executor.execute<{ url: string }>(buildMediaReferenceQuery(unique));
  return new Set(result.rows.map((row) => row.url));
}

// Silinmesi güvenli olan URL'ler: (1) bu sitenin deposunda, sahibin
// önekleri altında bir obje VE (2) artık hiçbir satır tarafından referans
// verilmiyor. Diğer her şey (başka satıcının/ürünün dosyası, harici URL,
// hâlâ kullanılan görsel) atlanır - en kötü durumda dosya orphan kalır,
// asla başkasının dosyası silinmez.
export async function selectDeletableMediaUrls(
  executor: Executor,
  urls: readonly (string | null | undefined)[],
  ownerPrefixes: readonly string[],
): Promise<string[]> {
  const owned = [...new Set(urls.filter((url): url is string => typeof url === "string" && isOwnedStoredObject(url, ownerPrefixes)))];
  if (owned.length === 0) return [];
  const referenced = await findReferencedMediaUrls(executor, owned);
  return owned.filter((url) => !referenced.has(url));
}

// Satırı zaten silinmiş medyayı (ör. tek ürün görseli) güvenli biçimde
// depodan kaldırır. En iyi çaba: hata isteği bozmaz.
export async function deleteUnreferencedMedia(urls: readonly (string | null | undefined)[], ownerPrefixes: readonly string[]): Promise<void> {
  const deletable = await selectDeletableMediaUrls(db, urls, ownerPrefixes);
  await Promise.all(deletable.map((url) => deleteObject(url)));
}
