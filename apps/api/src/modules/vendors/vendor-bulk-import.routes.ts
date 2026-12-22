import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import {
  applyTrendyolStock,
  detectImportColumns,
  importProductsFromCsv,
  importProductsFromFile,
  parseFileToRows,
  MAX_ASYNC_IMPORT_ROWS,
  type ColumnMapping,
} from "./vendor-bulk-import.service";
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

const vendorBulkImportRoutes: FastifyPluginAsync = async (app) => {
  const requireBusinessVendor = async (request: FastifyRequest, reply: FastifyReply) => {
    const vendor = await findVendorById(request.session.vendorId!);
    if (!vendor || vendor.vendorType !== "business") {
      return reply.status(403).send({ error: { message: "Toplu ürün yükleme yalnız kurumsal üyeler içindir" } });
    }
  };
  // CSV / TSV / Excel(.xlsx) / JSON / JSONL. Sütunlar TR/EN takma adlarıyla
  // otomatik eşlenir; ?detect=1 dosyadaki HAM sütunları + otomatik tahmini
  // döner (frontend eşleme ekranı için, hiçbir şey eklenmez). ?mapping=<json>
  // kullanıcının seçtiği eşlemeyi (kanonik->ham başlık) uygular - böylece
  // alışılmadık sütun adları da içe aktarılabilir. ?dryRun=1 önizleme.
  app.post("/vendor/products/bulk-import", { preHandler: [app.requireVendor, requireBusinessVendor, app.csrfProtection] }, async (request, reply) => {
    const file = await request.file({ limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    if (!file) {
      return reply.status(400).send({ error: { message: "Dosya bulunamadı" } });
    }
    const buffer = await file.toBuffer();
    try {
      if (q(request.query, "detect") === "1") {
        return reply.status(200).send(await detectImportColumns(buffer, file.filename));
      }
      const dryRun = q(request.query, "dryRun") === "1";
      const enrichMissing = q(request.query, "enrichMissing") === "1" && !dryRun;
      const mapping = parseMappingParam(q(request.query, "mapping"));
      const results = await importProductsFromFile(request.session.vendorId!, buffer, file.filename, dryRun, mapping, enrichMissing);
      return reply.status(dryRun ? 200 : 201).send({ results, dryRun });
    } catch (err) {
      return reply.status(400).send({ error: { message: err instanceof Error ? err.message : "Dosya işlenemedi" } });
    }
  });

  app.post("/vendor/products/bulk-import/paste", { preHandler: [app.requireVendor, requireBusinessVendor, app.csrfProtection] }, async (request, reply) => {
    const parsed = pasteImportSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: { message: "Geçersiz istek: yapıştırılan tablo verisi boş olamaz." } });
    }
    const { csvText, dryRun, mapping, enrichMissing } = parsed.data;
    try {
      const results = await importProductsFromCsv(request.session.vendorId!, csvText, dryRun ?? false, mapping, Boolean(enrichMissing && !dryRun));
      return reply.status(dryRun ? 200 : 201).send({ results, dryRun: dryRun ?? false });
    } catch (err) {
      return reply.status(400).send({ error: { message: err instanceof Error ? err.message : "Veri işlenemedi" } });
    }
  });

  // ASYNC toplu içe-aktarma (yüklü dosyalar için): dosyayı parse edip kuyruğa
  // koyar, hemen jobId döner. Worker arka planda işler - HTTP isteği beklemez.
  app.post("/vendor/products/bulk-import/async", { preHandler: [app.requireVendor, requireBusinessVendor, app.csrfProtection] }, async (request, reply) => {
    const file = await request.file({ limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 1, fieldSize: 128 * 1024 } });
    if (!file) return reply.status(400).send({ error: { message: "Dosya bulunamadı" } });
    const buffer = await file.toBuffer();
    try {
      const mapping = parseMappingParam(q(request.query, "mapping"));
      const enrichMissing = q(request.query, "enrichMissing") === "1";
      const rows = await parseFileToRows(buffer, file.filename, mapping);
      if (rows.length === 0) return reply.status(400).send({ error: { message: "Dosyada satır bulunamadı" } });
      if (rows.length > MAX_ASYNC_IMPORT_ROWS)
        return reply.status(400).send({ error: { message: `En fazla ${MAX_ASYNC_IMPORT_ROWS} satır yüklenebilir (dosyada ${rows.length}).` } });
      const trendyol = rows.some((row) => row.trendyol);
      const field = file.fields.stockOptions;
      if (field !== undefined) {
        if (!trendyol || Array.isArray(field) || field.type !== "field" ||
            field.valueTruncated || typeof field.value !== "string") {
          return reply.status(400).send({ error: { message: "Trendyol stok seçenekleri geçersiz." } });
        }
        const stock = trendyolStockSchema.safeParse(JSON.parse(field.value));
        if (!stock.success) {
          return reply.status(400).send({ error: { message: "Stok adedi 0 ile 1.000.000 arasında bir tam sayı olmalı." } });
        }
        applyTrendyolStock(rows, stock.data);
      }
      const serializedRows = JSON.stringify(rows);
      const payloadBytes = Buffer.byteLength(serializedRows, "utf8");
      if (payloadBytes > 5 * 1024 * 1024) {
        return reply.status(400).send({ error: { message: "İçe aktarma verisi çok büyük (en fazla 5 MB işlenmiş veri). Dosyayı parçalara bölün." } });
      }
      // Aynı dosyanın normal ve AI-zenginleştirmeli işleri aynı BullMQ jobId'yi
      // paylaşmasın; aksi halde önceki tamamlanmış sonuç yanlışlıkla dönebilir.
      const contentHash = createHash("sha256").update(`${enrichMissing ? "ai" : "plain"}:${serializedRows}`).digest("hex");
      const vendorId = request.session.vendorId!;
      const deduplicationId = `bulk-${vendorId}-${contentHash}`;
      // Aktif tekrarlar aynı işi izler. Tamamlanan Trendyol işi yeniden yüklenirse
      // başarısız modeller yeniden denenir, kaydedilen modeller DB'de atlanır.
      const jobId = trendyol ? `bulk-${vendorId}-${createHash("sha256").update(randomUUID()).digest("hex")}` : deduplicationId;
      const job = await getBulkImportQueue().add("import", { vendorId, rows, enrichMissing }, {
        jobId, ...(trendyol ? { deduplication: { id: deduplicationId } } : {}),
      });
      return reply.status(202).send({ jobId: job.id, total: rows.length });
    } catch (err) {
      return reply.status(400).send({ error: { message: err instanceof Error ? err.message : "Dosya işlenemedi" } });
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
    });
  });
};

export default vendorBulkImportRoutes;
