import { pool } from "../db/client";

// bkz. satıcı paneli denetimi C1 (KRİTİK): varyantı olan bir ürün, kanal
// eşlemesinde varyant seçilmeden ürün seviyesinde eşlenebiliyordu. Bu
// listing'ler ürün stoğuna (varyantlı üründe hep 0) bağlıydı: mutabakat o
// barkoda 0 stok itiyor, kanal siparişleri stoktan düşülmüyordu.
//
// Kod düzeltmesi (API + mutabakat) bu listing'lere artık stok GÖNDERMEZ ve
// panel satıcıdan varyant seçmesini ister. Bu betik mevcut hatalı kayıtları
// raporlar; --apply verilirse güvenli onarımı uygular:
//   1) listing barkodu ürünün TEK bir varyantının barkoduyla (ya da SKU'suyla)
//      birebir eşleşiyorsa ve o varyant o kanalda zaten eşli değilse, listing o
//      varyanta bağlanır (stok gönderimi bir sonraki mutabakatta düzelir);
//   2) diğerleri durdurulur (enabled=false) ve hata mesajı yazılır - satıcı
//      panelde doğru varyantı seçip yeniden etkinleştirir.
// Ayrıca ürüne ait olmayan bir varyanta bağlı listing'ler de durdurulur.
//
// Kullanım (varsayılan yalnız rapor, hiçbir şey yazmaz):
//   npx tsx src/scripts/repair-channel-listings.ts            # kuru çalışma
//   npx tsx src/scripts/repair-channel-listings.ts --apply    # onarımı uygula

interface BadListing {
  id: string;
  channel: string;
  product_id: string;
  variant_id: string | null;
  external_barcode: string;
  enabled: boolean;
  vendor_id: string;
  product_name: string;
  kind: "needs_variant" | "foreign_variant";
  match_ids: string[] | null;
}

const NEEDS_VARIANT_MESSAGE = "Varyant (beden/renk) seçilmeden yapılmış eşleme durduruldu; panelden doğru seçeneği seçip yeniden etkinleştirin.";
const FOREIGN_VARIANT_MESSAGE = "Eşlemedeki varyant bu ürüne ait değil; eşleme durduruldu. Panelden doğru seçeneği seçin.";

async function main() {
  const apply = process.argv.includes("--apply");
  const { rows } = await pool.query<BadListing>(`
    SELECT cl.id, cl.channel, cl.product_id, cl.variant_id, cl.external_barcode, cl.enabled,
           p.vendor_id, p.name AS product_name,
           CASE WHEN cl.variant_id IS NULL THEN 'needs_variant' ELSE 'foreign_variant' END AS kind,
           (SELECT array_agg(v.id ORDER BY v.id) FROM product_variants v
             WHERE v.product_id = cl.product_id
               AND (v.barcode = cl.external_barcode OR v.sku = cl.external_barcode)) AS match_ids
    FROM channel_listings cl
    JOIN products p ON p.id = cl.product_id
    WHERE (cl.variant_id IS NULL AND EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = cl.product_id))
       OR (cl.variant_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM product_variants v WHERE v.id = cl.variant_id AND v.product_id = cl.product_id))
    ORDER BY cl.id
  `);

  const report: Record<string, unknown>[] = [];
  for (const listing of rows) {
    const matches = listing.match_ids ?? [];
    const candidate = listing.kind === "needs_variant" && matches.length === 1 ? matches[0]! : null;
    let action: "assign_variant" | "disable" = candidate ? "assign_variant" : "disable";
    if (candidate) {
      const { rows: taken } = await pool.query(
        "SELECT 1 FROM channel_listings WHERE channel = $1 AND product_id = $2 AND variant_id = $3 AND id <> $4 LIMIT 1",
        [listing.channel, listing.product_id, candidate, listing.id],
      );
      if (taken.length > 0) action = "disable";
    }
    report.push({
      listingId: Number(listing.id),
      vendorId: Number(listing.vendor_id),
      channel: listing.channel,
      productId: Number(listing.product_id),
      productName: listing.product_name,
      barcode: listing.external_barcode,
      problem: listing.kind,
      action,
      ...(action === "assign_variant" ? { variantId: Number(candidate) } : {}),
    });
    if (!apply) continue;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Varyant seçilmeden kuyruğa girmiş (ürün stoğuna göre 0) olaylar iptal.
      await client.query(
        "UPDATE stock_sync_outbox SET status = 'error', claim_token = NULL, last_error = $1, processed_at = now() WHERE listing_id = $2 AND status IN ('pending', 'processing')",
        ["Hatalı eşleme onarımı: eski stok olayı iptal edildi.", listing.id],
      );
      if (action === "assign_variant") {
        await client.query(
          "UPDATE channel_listings SET variant_id = $1, sync_status = 'pending', sync_error = NULL, updated_at = now() WHERE id = $2 AND variant_id IS NULL",
          [candidate, listing.id],
        );
        // Seçilen varyantın güncel stoğu (1 adet güvenlik tamponuyla) kuyruğa.
        await client.query(
          "INSERT INTO stock_sync_outbox (listing_id, target_stock) SELECT $1, GREATEST(v.stock - 1, 0) FROM product_variants v WHERE v.id = $2",
          [listing.id, candidate],
        );
      } else {
        await client.query(
          "UPDATE channel_listings SET enabled = false, sync_status = 'error', sync_error = $1, updated_at = now() WHERE id = $2",
          [listing.kind === "needs_variant" ? NEEDS_VARIANT_MESSAGE : FOREIGN_VARIANT_MESSAGE, listing.id],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  process.stdout.write(`${JSON.stringify({ mode: apply ? "apply" : "dry-run", count: report.length, listings: report }, null, 2)}\n`);
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
