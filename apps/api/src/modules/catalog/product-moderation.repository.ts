import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import { adminAuditLog } from "../../db/schema/index";

// bkz. güvenlik denetimi M2: ürün durumu tek bir kolonda (products.status)
// tutulduğu için admin'in "Pasife Al"/"Reddet" kararı, satıcının kendi
// pasife alması ve bireysel üründe stok bitince otomatik pasife düşme
// birbirinden ayırt edilemiyordu - satıcı PATCH ile admin kararını geri
// alabiliyordu. Migration eklemeden, admin'in ürün durum kararları zaten
// admin_audit_log'a (action = yeni durum, entityType = "product") yazıldığı
// için o ürün için verilmiş EN SON admin durum kararı moderasyon durumu
// sayılır: "inactive" veya "rejected" ise ürün, bir admin yeniden onaylayana
// (active/pending/draft kararı verene) kadar satıcı tarafından yayına
// alınamaz.
const PRODUCT_STATUS_ACTIONS = ["draft", "pending", "active", "inactive", "rejected"];
const ADMIN_TAKEDOWN_ACTIONS = new Set(["inactive", "rejected"]);

export function isAdminTakedownAction(latestStatusAction: string | null | undefined): boolean {
  return latestStatusAction ? ADMIN_TAKEDOWN_ACTIONS.has(latestStatusAction) : false;
}

// bkz. listeleme denetimi PL-6: satıcı ürün listesi (GET /vendor/products)
// her satır için aynı kararı gösterebilsin diye isProductUnderAdminTakedown'un
// korelasyonlu SQL karşılığı. `productId` dış sorgunun ürün kimliği olmalı
// (alt sorguda niteliksiz "id" audit tablosuna bağlanır - outer() ile verin).
// admin_audit_log'ta (entity_type, entity_id) indeksi olmadığından çağıran
// taraf bunu yalnız inactive/rejected durumdaki ürünler için çalıştırmalı.
export function adminTakedownSql(productId: SQL): SQL<boolean> {
  const statusActions = sql.join(PRODUCT_STATUS_ACTIONS.map((action) => sql`${action}`), sql`, `);
  const takedownActions = sql.join([...ADMIN_TAKEDOWN_ACTIONS].map((action) => sql`${action}`), sql`, `);
  return sql<boolean>`COALESCE((SELECT ${adminAuditLog.action} IN (${takedownActions}) FROM ${adminAuditLog} WHERE ${adminAuditLog.entityType} = 'product' AND ${adminAuditLog.entityId} = ${productId} AND ${adminAuditLog.action} IN (${statusActions}) ORDER BY ${adminAuditLog.createdAt} DESC, ${adminAuditLog.id} DESC LIMIT 1), false)`;
}

export async function isProductUnderAdminTakedown(productId: number): Promise<boolean> {
  const [latest] = await db
    .select({ action: adminAuditLog.action })
    .from(adminAuditLog)
    .where(and(
      eq(adminAuditLog.entityType, "product"),
      eq(adminAuditLog.entityId, productId),
      inArray(adminAuditLog.action, PRODUCT_STATUS_ACTIONS),
    ))
    .orderBy(desc(adminAuditLog.createdAt), desc(adminAuditLog.id))
    .limit(1);
  return isAdminTakedownAction(latest?.action);
}
