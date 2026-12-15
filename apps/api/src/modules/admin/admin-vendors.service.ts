import { reindexVendorProducts } from "../catalog/search-index.service";
import { notifyVendorActivated } from "../notifications/vendor-activation-notification.service";
import { findVendorById, updateVendorProfile } from "../vendors/vendor.repository";
import { isAcceptableVendorTaxId } from "../../lib/tckn";
import { createNotification } from "../notifications/notifications.repository";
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

export class InvalidVendorTaxIdError extends Error {}

const ADMIN_LEGAL_IDENTITY_FIELDS = ["storeName", "fullName", "taxId", "taxOffice", "legalAddress", "legalCity", "legalDistrict"] as const;
type LegalIdentityInput = Partial<Record<(typeof ADMIN_LEGAL_IDENTITY_FIELDS)[number], string>>;

// bkz. mağaza denetimi VB-6: satıcının panelden değiştiremediği yasal kimlik
// alanlarının admin düzeltmesi. Yalnız gerçekten değişen alanlar yazılır ve
// döndürülür (denetim kaydı bunları listeler); satıcıya güvenlik bildirimi
// gider; mağaza adı arama indeksinde de durduğu için ürünler yeniden indekslenir.
export async function updateVendorLegalIdentity(vendorId: number, input: LegalIdentityInput) {
  const before = await findVendorById(vendorId);
  if (!before) throw new VendorNotFoundError();
  const changes: LegalIdentityInput = {};
  for (const field of ADMIN_LEGAL_IDENTITY_FIELDS) {
    const value = input[field];
    if (value !== undefined && value !== (before[field] ?? "")) changes[field] = value;
  }
  if (changes.taxId !== undefined && !isAcceptableVendorTaxId(before.vendorType, changes.taxId)) {
    throw new InvalidVendorTaxIdError();
  }
  const changedFields = Object.keys(changes) as (keyof LegalIdentityInput)[];
  if (changedFields.length === 0) return { before, updated: before, changedFields };

  const updated = await updateVendorProfile(vendorId, changes);
  createNotification(
    vendorId,
    "security",
    "Yasal kimlik bilgileriniz güncellendi",
    "Mağazanızın sözleşmelerde kullanılan kimlik bilgileri yönetici tarafından güncellendi. Bu işlem size ait değilse destek ekibimizle iletişime geçin.",
    "/satici/panel/ayarlar",
  ).catch(() => {});
  if (changes.storeName !== undefined) reindexVendorProducts(vendorId).catch(() => {});
  return { before, updated, changedFields };
}

export async function removeVendor(vendorId: number) {
  const result = await deleteVendorIfNoBusinessHistory(vendorId);
  if (result.status === "not_found") throw new VendorNotFoundError();
  if (result.status === "has_business_history") throw new VendorHasBusinessHistoryError();
  return result.mediaUrls;
}
