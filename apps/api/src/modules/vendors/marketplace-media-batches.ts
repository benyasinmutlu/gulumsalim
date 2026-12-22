import { randomUUID } from "node:crypto";
import { asc, eq, lt } from "drizzle-orm";
import { db } from "../../db/client";
import { marketplaceMediaBatches as batches } from "../../db/schema/catalog";
import { selectDeletableMediaUrls } from "../../lib/media-references";
import { deleteStoredObject, isOwnedStoredObject, storedObjectUrl } from "../../lib/storage";

export async function withMarketplaceMediaBatch<T>(
  vendorId: number,
  sources: readonly string[],
  run: (objectKeys: ReadonlyMap<string, string>) => Promise<T>,
): Promise<T> {
  const id = randomUUID();
  const prefix = `products/${vendorId}/marketplace-import/${id}/`;
  const keys = new Map([...new Set(sources)].map((source, index) => [source, `${prefix}${index}.webp`]));
  await db.insert(batches).values({ id, vendorId, urls: [...keys.values()].map(storedObjectUrl) });
  return db.transaction(async (tx) => {
    const [lease] = await tx.select({ id: batches.id }).from(batches).where(eq(batches.id, id)).for("update");
    if (!lease) throw new Error("Görsel aktarım kaydı bulunamadı.");
    // Hold the lease through the product commit. The reservation was committed
    // above, so a process crash releases the lock but leaves a cleanup record.
    return run(keys);
  });
}

export async function cleanMarketplaceMediaBatches(
  cutoff = new Date(Date.now() - 60 * 60 * 1000),
): Promise<number> {
  return db.transaction(async (tx) => {
    const expired = await tx.select().from(batches).where(lt(batches.createdAt, cutoff))
      .orderBy(asc(batches.createdAt)).limit(4).for("update", { skipLocked: true });
    for (const batch of expired) {
      const prefix = `products/${batch.vendorId}/marketplace-import/${batch.id}/`;
      if (batch.urls.some((url) => !isOwnedStoredObject(url, [prefix]))) {
        throw new Error("Pazaryeri görsel kaydı mevcut depolama ayarıyla eşleşmiyor.");
      }
      const unused = await selectDeletableMediaUrls(tx, batch.urls, [prefix]);
      for (const url of unused) await deleteStoredObject(url);
      await tx.delete(batches).where(eq(batches.id, batch.id));
    }
    return expired.length;
  });
}
