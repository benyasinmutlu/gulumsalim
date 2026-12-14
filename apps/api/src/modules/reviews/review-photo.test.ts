import { expect, it } from "vitest";
import sharp from "sharp";
import { normalizeReviewPhoto, maxReviewBytes } from "./review-photo";

it("discards source metadata and bounds the stored review image",async()=>{
  const source = await sharp({create:{width:1600,height:800,channels:3,background:"red"}}).withMetadata({orientation:6}).jpeg().toBuffer();
  const output = await normalizeReviewPhoto(source,"image/jpeg");
  const meta = await sharp(Buffer.from(output,"base64")).metadata();
  expect([meta.width,meta.height,meta.format,meta.exif]).toEqual([600,1200,"webp",undefined]);
  await expect(normalizeReviewPhoto(source,"image/png")).rejects.toThrow();
});
it("rejects unsupported, oversized and corrupt photos",async()=>{
  for (const input of [Buffer.from("bad"),Buffer.alloc(maxReviewBytes+1)]) {
    await expect(normalizeReviewPhoto(input,"image/jpeg")).rejects.toThrow();
  }
  await expect(normalizeReviewPhoto(Buffer.from("<svg/>"),"image/svg+xml")).rejects.toThrow();
});
