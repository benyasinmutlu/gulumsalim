import { findVendorById } from "../../../modules/vendors/vendor.repository";
import { cleanMarketplaceMediaBatches } from "../../../modules/vendors/marketplace-media-batches";
import { isVendorSessionAllowed } from "../../../plugins/vendor-access";
import { Worker, type Job } from "bullmq";
import { createQueueConnection } from "../connection";
import { QUEUE_BULK_IMPORT, type BulkImportJobData } from "../queues";
import { BULK_IMPORT_VENDOR_NOT_ALLOWED, importRows } from "../../../modules/vendors/vendor-bulk-import.service";

// Toplu içe-aktarma worker'ı (in-process, app boot'ta başlatılır). Kuyruğa
// düşen işleri sırayla işler; DB insert'leri burada olur, HTTP isteği beklemez.
// concurrency=2: aynı anda en fazla 2 iş (DB'yi boğmadan makul paralellik).
let worker: Worker<BulkImportJobData> | null = null;

let cleanupTimer: ReturnType<typeof setInterval> | undefined;
let cleanupRun: Promise<void> | undefined;

function sweep() {
  if (!cleanupRun) {
    cleanupRun = cleanMarketplaceMediaBatches().then(() => undefined).catch((error: unknown) => {
      console.error("[bulk-import] Görsel temizliği yeniden denenecek:", error instanceof Error ? error.name : "Error");
    }).finally(() => { cleanupRun = undefined; });
  }
}

export function startBulkImportWorker(): Worker<BulkImportJobData> {
  if (worker) return worker;
  worker = new Worker<BulkImportJobData>(
    QUEUE_BULK_IMPORT,
    async (job: Job<BulkImportJobData>) => {
      const { vendorId, rows, enrichMissing } = job.data;
      const vendor = await findVendorById(vendorId);
      if (vendor?.vendorType !== "business" || !isVendorSessionAllowed(vendor.status) || vendor.status === "suspended") {
        throw new Error(BULK_IMPORT_VENDOR_NOT_ALLOWED);
      }
      await job.updateProgress(0);
      let lastProgress = 0;
      const results = await importRows(vendorId, rows, enrichMissing === true, async (processed) => {
        const progress = Math.floor(processed * 100 / rows.length);
        if (progress > lastProgress) {
          await job.updateProgress(progress);
          lastProgress = progress;
        }
      });
      const created = results.filter((r) => r.status === "created").length;
      const skipped = results.filter((r) => r.status === "skipped").length;
      return { total: results.length, created, skipped, results };
    },
    { connection: createQueueConnection(), concurrency: 2 },
  );

  worker.on("ready", () => console.info("[bulk-import worker] ready"));
  worker.on("error", (error) => console.error("[bulk-import worker] Redis error:", error.name));
  worker.on("failed", (job, err) => {
    // Basit hata logu (pino app logger'ı worker kapsamında yok - stderr yeter).
    console.error(`[bulk-import worker] job ${job?.id} başarısız:`, err?.message);
  });

  sweep();
  cleanupTimer = setInterval(sweep, 60_000);
  cleanupTimer.unref();
  return worker;
}

export async function stopBulkImportWorker(): Promise<void> {
  clearInterval(cleanupTimer);
  await cleanupRun;
  if (worker) {
    await worker.close();
    worker = null;
  }
}
