import { reindexVendorProducts } from "../catalog/search-index.service";
import { notifyVendorActivated } from "../notifications/vendor-activation-notification.service";
import { findVendorById } from "../vendors/vendor.repository";
import { deleteVendorIfNoBusinessHistory, updateVendorStatus } from "./admin-vendors.repository";

const ACTION_STATUS = {
  approve: "active",
  activate: "active",
  suspend: "suspended",
  ban: "banned",
} as const;

export class VendorNotFoundError extends Error {}
export class VendorHasBusinessHistoryError extends Error {}
export class VendorProfileIncompleteError extends Error {}
export class VendorStatusChangedError extends Error {}
// bkz. mağaza denetimi VB-15: "activate" kendi isteğiyle kapatılmış (closed)
// ya da henüz onaylanmamış (pending) bir hesabı canlandırabiliyordu; kapalı
// bir hesap önce askıya alınıp sonra aktifleştirilerek de aynı sonuca
// ulaşılabiliyordu.
export class VendorActionNotAllowedError extends Error {}

const ACTIVATABLE_STATUSES = ["suspended", "banned"] as const;

// bkz. kullanıcı isteği: "vergi/tckn no'su email'i telefon no'su adresi
// olmayan satıcılar satış yapamaz" - satıcı "active" duruma SADECE bu dört
// alan tamamsa geçebilir. Zaten "active" olan (bu kısıttan önce onaylanmış)
// satıcılar burada geriye dönük durdurulmaz - sadece yeni onay/aktivasyon
// anında uygulanır (bkz. satici panel dashboard'undaki tamamlama uyarısı).
async function assertVendorReadyToSell(vendorId: number) {
  const vendor = await findVendorById(vendorId);
  if (!vendor) throw new VendorNotFoundError();
  if (!vendor.taxId || !vendor.phone || !vendor.legalAddress || !vendor.emailVerifiedAt) {
    throw new VendorProfileIncompleteError();
  }
}

// Postgres tarafında satıcı durumu değiştiğinde ürünlerinin sitede
// görünürlüğünü ayrıca senkronize etmeye gerek yok - katalog sorguları
// (bkz. catalog.repository.ts) her zaman canlı olarak vendors.status='active'
// şartını arıyor. Ama Meilisearch denormalize bir kopya olduğundan
// (arama indeksindeki `visible` alanı) bunu elle güncellemek gerekiyor.
export async function applyVendorAction(vendorId: number, action: keyof typeof ACTION_STATUS) {
  const before = await findVendorById(vendorId);
  if (!before) throw new VendorNotFoundError();
  if (action === "activate" && !(ACTIVATABLE_STATUSES as readonly string[]).includes(before.status)) {
    throw new VendorActionNotAllowedError("Yalnızca askıya alınmış veya yasaklanmış satıcılar yeniden aktif edilebilir");
  }
  if ((action === "suspend" || action === "ban") && before.status === "closed") {
    throw new VendorActionNotAllowedError("Kendi isteğiyle kapatılmış bir satıcı hesabının durumu değiştirilemez");
  }
  if (ACTION_STATUS[action] === "active") await assertVendorReadyToSell(vendorId);
  const expectedStatus = action === "approve"
    ? "pending"
    : action === "activate"
      ? ACTIVATABLE_STATUSES
      : (["pending", "active", "suspended", "banned"] as const);
  const updated = await updateVendorStatus(vendorId, ACTION_STATUS[action], expectedStatus);
  if (!updated) {
    if (action === "approve") throw new VendorStatusChangedError();
    // Ön kontrol ile koşullu UPDATE arasında durum değişti (ya da satır yok).
    const current = await findVendorById(vendorId);
    if (!current) throw new VendorNotFoundError();
    throw new VendorStatusChangedError();
  }
  if (action === "approve") await notifyVendorActivated(updated);
  reindexVendorProducts(vendorId).catch(() => {});
  return updated;
}

export async function removeVendor(vendorId: number) {
  const result = await deleteVendorIfNoBusinessHistory(vendorId);
  if (result.status === "not_found") throw new VendorNotFoundError();
  if (result.status === "has_business_history") throw new VendorHasBusinessHistoryError();
  return result.mediaUrls;
}
