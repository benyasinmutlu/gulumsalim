import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import type { MultipartFields } from "@fastify/multipart";
import {
  applyTrendyolStock,
  BulkImportInputError,
  detectImportColumns,
  importProductsFromCsv,
  importProductsFromFile,
  importRows,
  isBulkAiConfigured,
  parseFileToRows,
  parsePastedRows,
  publicImportErrorMessage,
  publicJobFailureMessage,
  MAX_ASYNC_IMPORT_ROWS,
  SYNC_COMMIT_ROW_LIMIT,
  type ColumnMapping,
  type ImportRow,
} from "./vendor-bulk-import.service";
import { AI_ENRICH_ROWS_PER_IMPORT, AI_ENRICH_ROWS_PER_VENDOR_PER_DAY } from "./bulk-import-ai-budget";
import { getBulkImportQueue } from "../../lib/queue/queues";
import { findVendorById } from "./vendor.repository";
import type { FastifyReply, FastifyRequest } from "fastify";

const mappingSchema = z
  .object({
    name: z.string(),
    basePrice: z.string(),
    categorySlug: z.string(),
    description: z.string(),
    brand: z.string(),
    compareAtPrice: z.string(),
    // bkz. listeleme denetimi PL-12: "İndirimli Satış Fiyatı" sütunu.
    salePrice: z.string(),
    stock: z.string(),
    sizes: z.string(),
  })
  .partial();

const pasteImportSchema = z.object({
  csvText: z.string().min(1),
  dryRun: z.boolean().optional(),
  mapping: mappingSchema.optional(),
  enrichMissing: z.boolean().optional(),
});

const stockQuantity = z.number().int().min(0).max(1_000_000);
const trendyolStockSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("draft") }),
  z.object({ mode: z.literal("bulk"), quantity: stockQuantity }),
  z.object({ mode: z.literal("variant"), quantities: z.record(z.string().regex(/^[1-9][0-9]*$/), stockQuantity) }),
]);

// Kuyruktaki işin yükü (Redis) için üst sınır.
const MAX_QUEUED_PAYLOAD_BYTES = 5 * 1024 * 1024;
const FILE_LIMITS = { fileSize: 10 * 1024 * 1024, files: 1, fields: 1, fieldSize: 128 * 1024 };

function q(query: unknown, key: string): string | undefined {
  return (query as Record<string, string | undefined> | undefined)?.[key];
}

function parseMappingParam(raw: string | undefined): ColumnMapping | undefined {
  if (!raw) return undefined;
  try {
    return mappingSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

// Trendyol dosyasıyla gelen "eksik stok" seçeneği (multipart alanı). Geçersizse
// Türkçe giriş hatası fırlatır.
function applyStockOptionsField(rows: ImportRow[], fields: MultipartFields | undefined) {
  const field = fields?.stockOptions;
  if (field === undefined) return;
  const trendyol = rows.some((row) => row.trendyol);
  if (!trendyol || Array.isArray(field) || field.type !== "field" || field.valueTruncated || typeof field.value !== "string") {
    throw new BulkImportInputError("Trendyol stok seçenekleri geçersiz.");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(field.value);
  } catch {
    throw new BulkImportInputError("Trendyol stok seçenekleri geçersiz.");
  }
  const stock = trendyolStockSchema.safeParse(parsedJson);
  if (!stock.success) throw new BulkImportInputError("Stok adedi 0 ile 1.000.000 arasında bir tam sayı olmalı.");
  applyTrendyolStock(rows, stock.data);
}

// Onaylı yükleme HTTP isteğinde mi işlensin, kuyruğa mı? (bkz. denetim I6:
// nginx 30 sn'de keser; büyük dosya, Trendyol görselleri ve gerçek AI
// tamamlama her zaman kuyrukta işlenir.)
function mustQueue(rows: ImportRow[], enrichMissing: boolean): boolean {
  return rows.length > SYNC_COMMIT_ROW_LIMIT || rows.some((row) => row.trendyol) || (enrichMissing && isBulkAiConfigured());
}

// bkz. satıcı paneli denetimi I5: iş kimliği eskiden dosya içeriğinin
// özetiydi - tamamlanmış/başarısız iş Redis'te dururken (1 sa / 24 sa) aynı
// dosyayı yeniden yüklemek ESKİ sonucu döndürüyordu. Artık her yükleme yeni
// (rastgele) bir iş; yalnız aynı içerik HÂLÂ kuyrukta/işlenirken gelen tekrar
// (çift tıklama, yeniden gönderme) BullMQ deduplication ile aynı işe bağlanır
// (deduplicate edilince queue.add mevcut işin kimliğini döndürür).
async function enqueueImport(vendorId: number, rows: ImportRow[], enrichMissing: boolean) {
  if (rows.length === 0) throw new BulkImportInputError("Dosyada satır bulunamadı");
  if (rows.length > MAX_ASYNC_IMPORT_ROWS) {
    throw new BulkImportInputError(`En fazla ${MAX_ASYNC_IMPORT_ROWS} satır yüklenebilir (dosyada ${rows.length}).`);
  }
  const serializedRows = JSON.stringify(rows);
  if (Buffer.byteLength(serializedRows, "utf8") > MAX_QUEUED_PAYLOAD_BYTES) {
    throw new BulkImportInputError("İçe aktarma verisi çok büyük (en fazla 5 MB işlenmiş veri). Dosyayı parçalara bölün.");
  }
  // Aynı dosyanın normal ve AI-zenginleştirmeli işleri aynı tekilleştirme
  // anahtarını paylaşmasın.
  const contentHash = createHash("sha256").update(`${enrichMissing ? "ai" : "plain"}:${serializedRows}`).digest("hex");
  const jobId = `bulk-${vendorId}-${createHash("sha256").update(randomUUID()).digest("hex")}`;
  const job = await getBulkImportQueue().add("import", { vendorId, rows, enrichMissing }, {
    jobId,
    deduplication: { id: `bulk-${vendorId}-${contentHash}` },
    attempts: 1,
  });
  return { jobId: job.id, total: rows.length, queued: true as const };
}

const vendorBulkImportRoutes: FastifyPluginAsync = async (app) => {
  const requireBusinessVendor = async (request: FastifyRequest, reply: FastifyReply) => {
    const vendor = await findVendorById(request.session.vendorId!);
    if (!vendor || vendor.vendorType !== "business") {
      return reply.status(403).send({ error: { message: "Toplu ürün yükleme yalnız kurumsal üyeler içindir" } });
    }
  };

  // bkz. satıcı paneli denetimi I1: satıcıya yalnız bizim Türkçe giriş
  // hatalarımız gösterilir; beklenmedik hata (ör. veritabanı) ham metniyle
  // değil, genel bir mesajla döner ve sunucu günlüğüne yazılır.
  const sendImportError = (request: FastifyRequest, reply: FastifyReply, err: unknown, fallback?: string) => {
    if (err instanceof BulkImportInputError) return reply.status(400).send({ error: { message: err.message } });
    request.log.error({ err }, "toplu ürün yükleme işlenemedi");
    return reply.status(500).send({ error: { message: publicImportErrorMessage(err, fallback) } });
  };

  // Arayüzün dürüst seçenek göstermesi için (bkz. denetim M7: canlıda AI
  // anahtarı yokken "ilk 50 ürün AI ile" vaadi yanıltıcıydı).
  app.get("/vendor/products/bulk-import/capabilities", { preHandler: [app.requireVendor, requireBusinessVendor] }, async (_request, reply) => {
    return reply.send({
      aiEnabled: isBulkAiConfigured(),
      aiRowsPerImport: AI_ENRICH_ROWS_PER_IMPORT,
      aiRowsPerDay: AI_ENRICH_ROWS_PER_VENDOR_PER_DAY,
      syncRowLimit: SYNC_COMMIT_ROW_LIMIT,
      maxRows: MAX_ASYNC_IMPORT_ROWS,
    });
  });

  // CSV / TSV / Excel(.xlsx) / JSON / JSONL. Sütunlar TR/EN takma adlarıyla
  // otomatik eşlenir; ?detect=1 dosyadaki HAM sütunları + otomatik tahmini
  // döner (frontend eşleme ekranı için, hiçbir şey eklenmez). ?mapping=<json>
  // kullanıcının seçtiği eşlemeyi (kanonik->ham başlık) uygular - böylece
  // alışılmadık sütun adları da içe aktarılabilir. ?dryRun=1 önizleme.
  // Onaylı yükleme küçükse burada işlenir (201 { results }); büyükse kuyruğa
  // alınır (202 { jobId, total, queued: true }) - bkz. denetim I6.
  app.post("/vendor/products/bulk-import", { preHandler: [app.requireVendor, requireBusinessVendor, app.csrfProtection] }, async (request, reply) => {
    let file;
    try {
      file = await request.file({ limits: FILE_LIMITS });
    } catch (err) {
      if ((err as { code?: string })?.code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.status(413).send({ error: { message: "Toplu ürün dosyası en fazla 10 MB olabilir." } });
      }
      throw err;
    }
    if (!file) {
      return reply.status(400).send({ error: { message: "Dosya bulunamadı" } });
    }
    try {
      const buffer = await file.toBuffer();
      if (q(request.query, "detect") === "1") {
        return reply.status(200).send(await detectImportColumns(buffer, file.filename));
      }
      const dryRun = q(request.query, "dryRun") === "1";
      const enrichMissing = q(request.query, "enrichMissing") === "1" && !dryRun;
      const mapping = parseMappingParam(q(request.query, "mapping"));
      if (dryRun) {
        const results = await importProductsFromFile(request.session.vendorId!, buffer, file.filename, true, mapping, false);
        return reply.status(200).send({ results, dryRun: true });
      }
      const rows = await parseFileToRows(buffer, file.filename, mapping);
      if (rows.length === 0) return reply.status(400).send({ error: { message: "Dosyada satır bulunamadı" } });
      applyStockOptionsField(rows, file.fields);
      if (mustQueue(rows, enrichMissing)) {
        return reply.status(202).send(await enqueueImport(request.session.vendorId!, rows, enrichMissing));
      }
      const results = await importRows(request.session.vendorId!, rows, enrichMissing);
      return reply.status(201).send({ results, dryRun: false });
    } catch (err) {
      if ((err as { code?: string })?.code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.status(413).send({ error: { message: "Toplu ürün dosyası en fazla 10 MB olabilir." } });
      }
      return sendImportError(request, reply, err);
    }
  });

  app.post("/vendor/products/bulk-import/paste", { preHandler: [app.requireVendor, requireBusinessVendor, app.csrfProtection] }, async (request, reply) => {
    const parsed = pasteImportSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: { message: "Geçersiz istek: yapıştırılan tablo verisi boş olamaz." } });
    }
    const { csvText, dryRun, mapping } = parsed.data;
    const enrichMissing = Boolean(parsed.data.enrichMissing && !dryRun);
    try {
      if (dryRun) {
        const results = await importProductsFromCsv(request.session.vendorId!, csvText, true, mapping, false);
        return reply.status(200).send({ results, dryRun: true });
      }
      const rows = parsePastedRows(csvText, mapping);
      if (rows.length === 0) return reply.status(400).send({ error: { message: "Yapıştırılan tabloda ürün satırı bulunamadı (ilk satır başlık olmalı)." } });
      if (mustQueue(rows, enrichMissing)) {
        return reply.status(202).send(await enqueueImport(request.session.vendorId!, rows, enrichMissing));
      }
      const results = await importRows(request.session.vendorId!, rows, enrichMissing);
      return reply.status(201).send({ results, dryRun: false });
    } catch (err) {
      return sendImportError(request, reply, err, "Veri işlenemedi. Tabloyu kontrol edip yeniden deneyin.");
    }
  });

  // ASYNC toplu içe-aktarma (yüklü dosyalar için): dosyayı parse edip kuyruğa
  // koyar, hemen jobId döner. Worker arka planda işler - HTTP isteği beklemez.
  app.post("/vendor/products/bulk-import/async", { preHandler: [app.requireVendor, requireBusinessVendor, app.csrfProtection] }, async (request, reply) => {
    let file;
    try {
      file = await request.file({ limits: FILE_LIMITS });
    } catch (err) {
      if ((err as { code?: string })?.code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.status(413).send({ error: { message: "Toplu ürün dosyası en fazla 10 MB olabilir." } });
      }
      throw err;
    }
    if (!file) return reply.status(400).send({ error: { message: "Dosya bulunamadı" } });
    try {
      const buffer = await file.toBuffer();
      const mapping = parseMappingParam(q(request.query, "mapping"));
      const enrichMissing = q(request.query, "enrichMissing") === "1";
      const rows = await parseFileToRows(buffer, file.filename, mapping);
      if (rows.length === 0) return reply.status(400).send({ error: { message: "Dosyada satır bulunamadı" } });
      applyStockOptionsField(rows, file.fields);
      return reply.status(202).send(await enqueueImport(request.session.vendorId!, rows, enrichMissing));
    } catch (err) {
      if ((err as { code?: string })?.code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.status(413).send({ error: { message: "Toplu ürün dosyası en fazla 10 MB olabilir." } });
      }
      return sendImportError(request, reply, err);
    }
  });

  // İş durumu (satıcıya özel). state: waiting|active|completed|failed; tamamlanınca sonuç döner.
  app.get("/vendor/products/bulk-import/status/:jobId", { preHandler: [app.requireVendor, requireBusinessVendor] }, async (request, reply) => {
    const { jobId } = z.object({ jobId: z.string().regex(/^bulk-\d+-[a-f0-9]{64}$/) }).parse(request.params);
    const job = await getBulkImportQueue().getJob(jobId);
    if (!job || job.data.vendorId !== request.session.vendorId) {
      return reply.status(404).send({ error: { message: "İş bulunamadı" } });
    }
    const state = await job.getState();
    return reply.send({
      jobId: job.id, state, total: job.data.rows.length,
      progress: state === "completed" ? 100 : typeof job.progress === "number" ? job.progress : 0,
      result: job.returnvalue ?? null,
      // Yalnız bilinen (Türkçe) nedenler; ham hata metni satıcıya dönmez.
      ...(state === "failed" ? { failedReason: publicJobFailureMessage(job.failedReason) } : {}),
    });
  });
};

export default vendorBulkImportRoutes;
