import sharp from "sharp";

export const maxReviewBytes = 5 * 1024 * 1024;
export async function normalizeReviewPhoto(buffer: Buffer, mime: string) {
  if (!buffer.length || buffer.length > maxReviewBytes || !["image/jpeg", "image/webp", "image/png"].includes(mime)) {
    throw new Error("Geçersiz fotoğraf");
  }
  const source = sharp(buffer, { failOn: "warning", limitInputPixels: 24000000 });
  const meta = await source.metadata();
  if (mime !== "image/" + meta.format || (meta.pages ?? 1) !== 1) throw new Error("Geçersiz biçim");
  const webp = await source.rotate().resize(1200,1200,{fit:"inside",withoutEnlargement:true})
    .webp({quality:80}).toBuffer();
  if (webp.length > 1024 * 1024) throw new Error("Görsel çok büyük");
  return webp.toString("base64");
}
