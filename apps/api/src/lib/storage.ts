import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { env } from "../config/env";

// Tek merkezi obje deposu. Görsel/video pipeline'ları işlenmiş veriyi buraya
// verir; sürücüye göre (local disk veya AWS S3) kaydedip herkese açık URL
// döneriz. S3'e geçiş SADECE ortam değişkenleriyle olur (STORAGE_DRIVER=s3 +
// S3_* değerleri) - uygulama kodu değişmeden. Env yoksa local'de kalır, yani
// mevcut davranış birebir korunur.

let s3ClientPromise: Promise<S3Client> | null = null;

function localObjectPath(key: string): string {
  const base = path.resolve(env.UPLOADS_DIR);
  const target = path.resolve(base, key);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new Error("Geçersiz storage anahtarı");
  }
  return target;
}

function requireS3Config() {
  const { S3_BUCKET, S3_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = env;
  if (!S3_BUCKET || !S3_REGION || !AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
    throw new Error(
      "STORAGE_DRIVER=s3 ama S3_BUCKET / S3_REGION / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY eksik",
    );
  }
  return { S3_BUCKET, S3_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY };
}

// @aws-sdk/client-s3 yalnızca S3 sürücüsü aktifken (lazy) yüklenir - local'de
// hiç import edilmez, ekstra bağımlılık maliyeti yok.
async function getS3(): Promise<S3Client> {
  if (!s3ClientPromise) {
    const cfg = requireS3Config();
    s3ClientPromise = import("@aws-sdk/client-s3").then(
      ({ S3Client }) =>
        new S3Client({
          region: cfg.S3_REGION,
          credentials: { accessKeyId: cfg.AWS_ACCESS_KEY_ID, secretAccessKey: cfg.AWS_SECRET_ACCESS_KEY },
        }),
    );
  }
  return s3ClientPromise;
}

function s3PublicBase(bucket: string, region: string): string {
  return env.S3_PUBLIC_URL?.replace(/\/+$/, "") ?? `https://${bucket}.s3.${region}.amazonaws.com`;
}

function s3PublicUrl(key: string): string {
  const cfg = requireS3Config();
  return `${s3PublicBase(cfg.S3_BUCKET, cfg.S3_REGION)}/${key}`;
}

// putObject'in ürettiği anahtar biçimi: "/" ile ayrılmış, "." ile
// başlamayan güvenli segmentler (ör. "products/12/uuid.webp"). "..", boş
// segment, sorgu/fragment, ters bölü veya yüzde kodlaması içeren her şey
// reddedilir.
const SAFE_STORAGE_KEY = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

// bkz. güvenlik denetimi C1: bir URL'yi YALNIZCA bu sitenin kendi deposuna
// ait olduğu kanıtlanabiliyorsa depo anahtarına çevirir - local
// "/uploads/{key}" ya da S3 açık tabanı (S3_PUBLIC_URL veya varsayılan bucket
// adresi) altındaki "{base}/{key}". Başka host'a ait ya da beklenmeyen
// biçimdeki her URL için null döner. Eskiden S3'te HERHANGİ bir https
// URL'nin path'i bucket anahtarı sayılıp siliniyordu.
export function storedObjectKey(publicUrl: string): string | null {
  if (!publicUrl) return null;
  let key: string | null = null;
  if (publicUrl.startsWith("/uploads/")) {
    key = publicUrl.slice("/uploads/".length);
  } else if (env.STORAGE_DRIVER === "s3" && env.S3_BUCKET && env.S3_REGION) {
    const base = s3PublicBase(env.S3_BUCKET, env.S3_REGION);
    if (publicUrl.startsWith(`${base}/`)) key = publicUrl.slice(base.length + 1);
  }
  return key !== null && SAFE_STORAGE_KEY.test(key) ? key : null;
}

// URL bu sitenin deposundaki ve verilen sahiplik öneklerinden birinin
// altındaki bir obje mi (ör. "vendors/12/")? Önekler "/" ile bitmeli ki
// "vendors/1/" "vendors/12/..."yi kapsamasın.
export function isOwnedStoredObject(publicUrl: string, ownerPrefixes: readonly string[]): boolean {
  const key = storedObjectKey(publicUrl);
  return key !== null && ownerPrefixes.some((prefix) => prefix.endsWith("/") && key.startsWith(prefix));
}

// key ör. "products/12/uuid.webp" (baştaki slash olmadan). İşlenmiş dosyayı
// depoya yazar ve herkese açık URL döndürür.
export async function putObject(key: string, body: Buffer, contentType: string): Promise<string> {
  const cleanKey = key.replace(/^\/+/, "");

  if (env.STORAGE_DRIVER === "s3") {
    const cfg = requireS3Config();
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3();
    await client.send(
      new PutObjectCommand({
        Bucket: cfg.S3_BUCKET,
        Key: cleanKey,
        Body: body,
        ContentType: contentType,
        CacheControl: "public, max-age=31536000, immutable",
      }),
    );
    return s3PublicUrl(cleanKey);
  }

  // local (varsayılan): UPLOADS_DIR altına yaz, /uploads/... döndür.
  const filePath = localObjectPath(cleanKey);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, body);
  return `/uploads/${cleanKey}`;
}

// Bir objeyi (görsel/video) depodan siler - ürün görseli/videosu silinince ya
// da değişince eski dosya arkada "orphan" kalmasın diye. En iyi çaba (best
// effort): silme başarısız olsa bile çağıran isteği bozmaz. Hem eski local
// (/uploads/..) hem S3 (http) URL'lerini ele alır, böylece sürücü S3'e
// geçtikten sonra bile eski local dosyalar temizlenebilir. Bu sitenin
// deposuna ait olmayan URL'ler (başka host, beklenmeyen anahtar) sessizce
// atlanır (bkz. storedObjectKey).
export async function deleteObject(publicUrl: string): Promise<void> {
  const key = storedObjectKey(publicUrl);
  if (!key) return;
  try {
    if (publicUrl.startsWith("/uploads/")) {
      await rm(localObjectPath(key), { force: true });
      return;
    }
    const cfg = requireS3Config();
    const { DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3();
    await client.send(new DeleteObjectCommand({ Bucket: cfg.S3_BUCKET, Key: key }));
  } catch {
    /* orphan kalması kritik değil; isteği bozma */
  }
}
