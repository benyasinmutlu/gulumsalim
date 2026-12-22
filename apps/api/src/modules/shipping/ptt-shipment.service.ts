import { and, asc, eq, exists, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../../db/client";
import { customers, orderItems, orders, productVariants, products, shipments, vendors } from "../../db/schema/index";
import { env } from "../../config/env";
import { PttClient, PttError, type PttPackage, type PttTrackingResult } from "./ptt.client";
import { deliverPttShipmentItems } from "../vendors/delivery-confirmation";
import {
  combinePackageRows,
  isPendingRegistrationExpired,
  isStaleRegistering,
  PTT_PENDING_TIMEOUT_MS,
  PTT_RETURN_MESSAGE,
  PTT_STALE_REGISTERING_MS,
  pttTrackingOutcome,
  shouldReleasePttRegistration,
} from "./ptt-rules";

export class PttNotConfiguredError extends Error {}
export class PttShipmentNotFoundError extends Error {}
export class PttShipmentBusyError extends Error {}
export class PttShipmentValidationError extends Error {}

type ShipmentRow = typeof shipments.$inferSelect;

// bkz. mağaza denetimi VB-5.
const SHIPMENT_CLOSED_STATUSES: Array<ShipmentRow["status"]> = ["cancelled", "delivered"];
const PTT_REGISTRABLE_ITEM_STATUSES: Array<(typeof orderItems.$inferSelect)["vendorStatus"]> = ["pending", "processing"];
const INACTIVE_ITEM_STATUSES: Array<(typeof orderItems.$inferSelect)["vendorStatus"]> = ["cancelled", "refunded"];
const PENDING_TIMEOUT_HOURS = PTT_PENDING_TIMEOUT_MS / (60 * 60 * 1000);

function toPttError(error: unknown): PttError {
  return error instanceof PttError ? error : new PttError("PTT işlemi tamamlanamadı", "PTT_UNKNOWN", true, true);
}

function configuredClient(): PttClient {
  if (!env.PTT_CUSTOMER_ID || !env.PTT_PASSWORD) throw new PttNotConfiguredError("PTT entegrasyonu yapılandırılmamış");
  return new PttClient({
    environment: env.PTT_ENV,
    customerId: env.PTT_CUSTOMER_ID,
    password: env.PTT_PASSWORD,
    timeoutMs: env.PTT_TIMEOUT_MS,
  });
}

function pttReference(shipmentId: number): string {
  return `GS${env.PTT_ENV === "test" ? "T" : "P"}${shipmentId}`;
}

function registrationReference(existingReference: string | null, shipmentId: number): string {
  // PTT kabul ekibi tire gibi noktalama işaretlerinin kabul sırasında sorun
  // çıkarabildiğini doğruladı. Eski başarısız kayıtların referansını yeniden
  // kullanırken de yalnız ASCII harf/rakam bırakarak aynı kurala uyarız.
  const normalized = existingReference?.replace(/[^A-Za-z0-9]/g, "");
  return normalized || pttReference(shipmentId);
}

function uniqueFileName(shipmentId: number): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const entropy = randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
  return `GS${shipmentId}_${stamp}_${entropy}`.slice(0, 50);
}

function publicShipment(row: ShipmentRow) {
  return {
    id: row.id,
    carrierName: row.carrierName,
    trackingNumber: row.trackingNumber,
    provider: row.provider,
    providerStatus: row.providerStatus,
    providerReference: row.providerReference,
    providerLastError: row.providerLastError,
    providerAttemptCount: row.providerAttemptCount,
    providerRegisteredAt: row.providerRegisteredAt,
    providerLastCheckedAt: row.providerLastCheckedAt,
    providerEvents: row.providerEvents,
  };
}

async function loadShipment(vendorId: number, shipmentId: number) {
  const [row] = await db
    .select({
      shipment: shipments,
      paymentStatus: orders.paymentStatus,
      customerEmail: customers.email,
      vendorEmail: vendors.email,
    })
    .from(shipments)
    .innerJoin(orders, eq(shipments.orderId, orders.id))
    .innerJoin(customers, eq(orders.customerId, customers.id))
    .innerJoin(vendors, eq(shipments.vendorId, vendors.id))
    .where(and(eq(shipments.id, shipmentId), eq(shipments.vendorId, vendorId)))
    .limit(1);
  if (!row || row.paymentStatus !== "paid") throw new PttShipmentNotFoundError();
  return row;
}

// Pakete yalnız satıcının PTT kaydına koyduğu, hâlâ hazırlanmayı bekleyen
// kalemler girer: iptal edilmiş ya da başka kargoyla gönderilmiş kalemin
// ağırlığı pakete eklenmez. Ağırlık toplanır, desi toplam hacimden hesaplanır
// (formül: ptt-rules.ts combinePackageRows).
async function derivePackage(shipmentId: number, orderItemIds: readonly number[]): Promise<PttPackage | null> {
  if (orderItemIds.length === 0) return null;
  const rows = await db
    .select({
      quantity: orderItems.quantity,
      productWeight: products.weightGrams,
      productWidth: products.widthCm,
      productHeight: products.heightCm,
      productLength: products.lengthCm,
      variantWeight: productVariants.weightGrams,
      variantWidth: productVariants.widthCm,
      variantHeight: productVariants.heightCm,
      variantLength: productVariants.lengthCm,
    })
    .from(orderItems)
    .innerJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(productVariants, eq(orderItems.variantId, productVariants.id))
    .where(and(
      eq(orderItems.shipmentId, shipmentId),
      inArray(orderItems.id, [...orderItemIds]),
      notInArray(orderItems.vendorStatus, INACTIVE_ITEM_STATUSES),
    ));
  return combinePackageRows(rows.map((row) => ({
    quantity: row.quantity,
    weightGrams: row.variantWeight ?? row.productWeight,
    widthCm: row.variantWidth ?? row.productWidth,
    heightCm: row.variantHeight ?? row.productHeight,
    lengthCm: row.variantLength ?? row.productLength,
  })));
}

function validateAddress(row: Awaited<ReturnType<typeof loadShipment>>): void {
  const s = row.shipment;
  const missing = [
    [s.senderName, "satıcı gönderici adı"],
    [s.senderPhone, "satıcı telefonu"],
    [s.senderCity, "satıcı ili"],
    [s.senderDistrict, "satıcı ilçesi"],
    [s.senderAddressLine, "satıcı gönderim adresi"],
    [s.recipientName, "alıcı adı"],
    [s.recipientPhone, "alıcı telefonu"],
    [s.recipientCity, "alıcı ili"],
    [s.recipientDistrict, "alıcı ilçesi"],
    [s.recipientAddressLine, "alıcı adresi"],
  ].filter(([value]) => !value).map(([, label]) => label);
  if (missing.length > 0) {
    throw new PttShipmentValidationError(`PTT kaydı için eksik alanlar: ${missing.join(", ")}`);
  }
}

// bkz. mağaza denetimi VB-4: sender* alanları ödeme anında (markOrderPaid)
// satıcının o anki kargo profilinden BİR KEZ kopyalanıyordu. Profilini
// sonradan dolduran/düzelten satıcı, o siparişler için PTT barkodunu hiçbir
// zaman alamıyordu ("eksik alanlar: satıcı gönderici adı..."). Henüz PTT'ye
// kaydedilmemiş (not_registered/registration_failed) gönderilerde anlık
// görüntü, satıcının GÜNCEL profilindeki dolu alanlarla tazelenir; boş profil
// alanı mevcut değerin üzerine yazılmaz.
async function refreshSenderSnapshot(
  vendorId: number,
  row: Awaited<ReturnType<typeof loadShipment>>,
): Promise<Awaited<ReturnType<typeof loadShipment>>> {
  if (!["not_registered", "registration_failed"].includes(row.shipment.providerStatus)) return row;
  const [profile] = await db
    .select({
      shippingContactName: vendors.shippingContactName,
      shippingContactPhone: vendors.shippingContactPhone,
      shippingCity: vendors.shippingCity,
      shippingDistrict: vendors.shippingDistrict,
      shippingAddressLine: vendors.shippingAddressLine,
    })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1);
  if (!profile) return row;

  const patch: Partial<Pick<typeof shipments.$inferInsert,
    "senderName" | "senderPhone" | "senderCity" | "senderDistrict" | "senderAddressLine">> = {};
  const fields = [
    ["senderName", profile.shippingContactName],
    ["senderPhone", profile.shippingContactPhone],
    ["senderCity", profile.shippingCity],
    ["senderDistrict", profile.shippingDistrict],
    ["senderAddressLine", profile.shippingAddressLine],
  ] as const;
  for (const [key, value] of fields) {
    const trimmed = value?.trim();
    if (trimmed && trimmed !== row.shipment[key]) patch[key] = trimmed;
  }
  if (Object.keys(patch).length === 0) return row;

  const [updated] = await db
    .update(shipments)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(
      eq(shipments.id, row.shipment.id),
      eq(shipments.vendorId, vendorId),
      inArray(shipments.providerStatus, ["not_registered", "registration_failed"]),
    ))
    .returning();
  return updated ? { ...row, shipment: updated } : row;
}

function isPendingStatus(value: string): boolean {
  return value === "registering" || value === "registration_pending";
}

// Takip sonucu gönderiye yazılır (durum kuralı: ptt-rules.ts
// pttTrackingOutcome). İade görünen gönderi teslim sayılmaz; durum
// "tracking" kalır ve providerLastError satıcı/admin ekranında iadeyi
// gösterir. onlyFrom verilirse yalnız o durumlardaki satır güncellenir.
async function saveTracking(shipmentId: number, result: PttTrackingResult, onlyFrom?: string[]): Promise<ShipmentRow | null> {
  const outcome = pttTrackingOutcome(result);
  const [updated] = await db
    .update(shipments)
    .set({
      ...(result.barcode ? { trackingNumber: result.barcode, carrierName: "PTT Kargo" } : {}),
      providerStatus: outcome.providerStatus,
      providerLastError: outcome.returned ? PTT_RETURN_MESSAGE : null,
      providerLastCheckedAt: new Date(),
      providerEvents: result.events,
      updatedAt: new Date(),
    })
    .where(and(eq(shipments.id, shipmentId), onlyFrom ? inArray(shipments.providerStatus, onlyFrom) : undefined))
    .returning();
  return updated ?? null;
}

// PTT barkodu yalnız PTT paketindeki kalemlere yazılır; pakete girmemiş ya da
// başka bir kargoyla gönderilmiş kalemin takip bilgisi ezilmez.
async function writeBarcodeToItems(shipmentId: number, barcode: string) {
  await db
    .update(orderItems)
    .set({ trackingCarrier: "PTT Kargo", trackingNumber: barcode })
    .where(and(
      eq(orderItems.shipmentId, shipmentId),
      eq(orderItems.inPttPackage, true),
      or(isNull(orderItems.trackingCarrier), sql`${orderItems.trackingCarrier} ILIKE '%ptt%'`),
    ));
}

async function recordProviderError(shipmentId: number, expectedStatus: string, message: string) {
  await db
    .update(shipments)
    .set({ providerLastError: message.slice(0, 500) })
    .where(and(eq(shipments.id, shipmentId), eq(shipments.providerStatus, expectedStatus)));
}

// Sonucu belirsiz denemenin süresi doldu ve referans sorgusu kaydı hâlâ
// göstermiyor: kayıt (varsa) referansVeriSil ile silinir. PTT silmeyi ya da
// kaydın olmadığını doğrularsa gönderi registration_failed olur: aynı
// referansla yeniden kayıt artık ikinci bir canlı kayıt açamaz, satıcı
// kalemi iptal edebilir ya da başka kargoyla gönderebilir. Silme sonucu
// belirsizse ya da PTT silmeyi reddederse gönderi beklemede kalır.
async function expirePendingRegistration(client: PttClient, shipment: ShipmentRow): Promise<ShipmentRow> {
  if (!shipment.providerFileName || !shipment.providerReference) {
    throw new PttShipmentBusyError("PTT kaydının dosya adı bilinmediği için silinemiyor; yönetici incelemesi gerekiyor");
  }
  let deleted: boolean;
  try {
    deleted = (await client.deleteByReference(shipment.providerFileName, shipment.providerReference)).deleted;
  } catch (error) {
    const pttError = toPttError(error);
    await recordProviderError(
      shipment.id,
      "registration_pending",
      `PTT_PENDING_DELETE_FAILED: ${pttError.code}: ${pttError.message}. Kayıt ${PENDING_TIMEOUT_HOURS} saattir sorguda görünmüyor ve PTT'den silinemedi; çift kayıt oluşmaması için beklemede, bir sonraki takip turunda yeniden denenecek.`,
    );
    throw new PttShipmentBusyError("Sonucu belirsiz PTT kaydı silinemedi; çift kayıt oluşmaması için beklemede kalıyor");
  }
  const [failed] = await db
    .update(shipments)
    .set({
      providerStatus: "registration_failed",
      providerRegisteredAt: null,
      providerLastError: deleted
        ? `PTT_PENDING_DELETED: Sonucu belirsiz kalan PTT kaydı ${PENDING_TIMEOUT_HOURS} saat içinde sorguda görünmedi ve PTT'den silindi. Yeniden PTT barkodu oluşturabilir ya da ürünü başka kargoyla gönderebilirsiniz.`
        : `PTT_PENDING_NOT_FOUND: PTT bu referansla bir kayıt olmadığını doğruladı. Yeniden PTT barkodu oluşturabilir ya da ürünü başka kargoyla gönderebilirsiniz.`,
      updatedAt: new Date(),
    })
    .where(and(eq(shipments.id, shipment.id), eq(shipments.providerStatus, "registration_pending")))
    .returning();
  return failed ?? shipment;
}

// Satıcı PTT ön kaydı açıp (registered, PTT henüz kabul etmedi) ürünü başka
// bir kargoyla gönderdiyse ön kayıt PTT'den silinir ve sağlayıcı kaydı
// "cancelled" olur; gönderinin taşıyıcı/takip bilgisi satıcının girdiğine
// döner. Koşul: ptt-rules.ts shouldReleasePttRegistration. Silme başarısız
// ya da belirsizse kayıt "registered" kalır ve sonraki takip turunda yeniden
// denenir; bu sırada kalemin teslimi zaten satıcının beyan ettiği kargoya
// göre (müşteri onayı / otomatik onay) yürür (bkz. delivery-rules.ts
// isPttTrackedShipment).
async function releaseRegistrationIfShippedElsewhere(client: PttClient, shipment: ShipmentRow): Promise<ShipmentRow | null> {
  if (shipment.providerStatus !== "registered") return null;
  if (Array.isArray(shipment.providerEvents) && shipment.providerEvents.length > 0) return null;
  if (!shipment.providerFileName || !shipment.providerReference) return null;
  const items = await db
    .select({
      vendorStatus: orderItems.vendorStatus,
      trackingCarrier: orderItems.trackingCarrier,
      trackingNumber: orderItems.trackingNumber,
      inPttPackage: orderItems.inPttPackage,
    })
    .from(orderItems)
    .where(eq(orderItems.shipmentId, shipment.id));
  if (!shouldReleasePttRegistration(items)) return null;
  try {
    await client.deleteByReference(shipment.providerFileName, shipment.providerReference);
  } catch (error) {
    const pttError = toPttError(error);
    await recordProviderError(
      shipment.id,
      "registered",
      `PTT_RELEASE_FAILED: Ürün başka kargoyla gönderildi ancak PTT ön kaydı silinemedi (${pttError.code}: ${pttError.message}); sonraki takip turunda yeniden denenecek.`,
    );
    return null;
  }
  const shippedWith = items.find((item) => item.trackingCarrier && item.trackingNumber && item.vendorStatus !== "cancelled");
  const [cancelled] = await db
    .update(shipments)
    .set({
      providerStatus: "cancelled",
      providerLastError: null,
      ...(shippedWith ? { carrierName: shippedWith.trackingCarrier, trackingNumber: shippedWith.trackingNumber } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(shipments.id, shipment.id), eq(shipments.providerStatus, "registered")))
    .returning();
  return cancelled ?? null;
}

// SOAP fault kesin red sayılır (bkz. ptt.client.ts interpret). Yine de
// PTT'nin kaydı oluşturup ardından fault döndürmüş olma ihtimaline karşı,
// fault'la biten bir denemeden sonra AYNI referansla yeniden göndermeden önce
// önceki deneme referansla sorgulanır (bulunursa benimsenir) ve dosya adıyla
// silinir. PTT silmeyi ya da kaydın olmadığını doğrulamazsa yeni kayıt
// gönderilmez (hata satıcıya döner, gönderi registration_failed kalır).
function priorAttemptNeedsCleanup(shipment: ShipmentRow): boolean {
  return shipment.providerStatus === "registration_failed"
    && Boolean(shipment.providerFileName && shipment.providerReference)
    && Boolean(shipment.providerLastError?.startsWith("PTT_SOAP_FAULT"));
}

async function cleanUpPriorAttempt(client: PttClient, shipment: ShipmentRow): Promise<ShipmentRow | null> {
  const prior = await client.trackByReference(shipment.providerReference!);
  if (prior.found) {
    const adopted = await saveTracking(shipment.id, prior, ["registration_failed"]);
    if (!adopted) throw new PttShipmentBusyError("Gönderi başka bir işlem tarafından güncellendi");
    if (prior.barcode) await writeBarcodeToItems(shipment.id, prior.barcode);
    return adopted;
  }
  await client.deleteByReference(shipment.providerFileName!, shipment.providerReference!);
  return null;
}

// orderItemIds: PTT paketine girecek kalemler (bölünmüş sipariş: satıcı yalnız
// gönderdiği kalemleri seçer). Verilmezse gönderinin hazırlanmayı bekleyen
// tüm kalemleri. Yalnız bu kalemler PTT teslimiyle kargoya verildi/teslim
// edildi sayılır (order_items.in_ptt_package, claim ile aynı transaction'da yazılır).
export async function registerPttShipment(
  vendorId: number,
  shipmentId: number,
  packageOverride?: PttPackage,
  orderItemIds?: readonly number[],
) {
  const client = configuredClient();
  const loaded = await loadShipment(vendorId, shipmentId);
  if (loaded.shipment.provider === "ptt" && ["registered", "tracking", "delivered"].includes(loaded.shipment.providerStatus)) {
    return publicShipment(loaded.shipment);
  }
  if (isPendingStatus(loaded.shipment.providerStatus)) {
    throw new PttShipmentBusyError("PTT kaydının sonucu uzlaştırılıyor; yeni kayıt gönderilmedi");
  }
  // bkz. mağaza denetimi VB-5: iptal edilmiş/teslim edilmiş gönderiler veya
  // hiçbir kalemi hâlâ hazırlanmayı beklemeyen gönderiler için platformun PTT
  // sözleşmesi üzerinden ön kabul (barkod) açılmaz.
  if (SHIPMENT_CLOSED_STATUSES.includes(loaded.shipment.status)) {
    throw new PttShipmentValidationError("İptal edilmiş veya teslim edilmiş bir gönderi PTT'ye kaydedilemez");
  }
  const openItems = await db
    .select({ id: orderItems.id })
    .from(orderItems)
    .where(and(eq(orderItems.shipmentId, shipmentId), inArray(orderItems.vendorStatus, PTT_REGISTRABLE_ITEM_STATUSES)));
  if (openItems.length === 0) {
    throw new PttShipmentValidationError(
      "PTT kaydı yalnız beklemede veya hazırlanıyor durumunda kalemi olan gönderiler için oluşturulabilir",
    );
  }
  const openIds = new Set(openItems.map((item) => item.id));
  const packageItemIds = orderItemIds && orderItemIds.length > 0 ? [...new Set(orderItemIds)] : [...openIds];
  if (packageItemIds.some((id) => !openIds.has(id))) {
    throw new PttShipmentValidationError("Seçilen ürünlerden biri bu gönderide hazırlanmayı beklemiyor (iptal edilmiş ya da kargoya verilmiş). Sayfayı yenileyip tekrar seçin.");
  }
  // bkz. mağaza denetimi VB-4: doğrulamadan ÖNCE gönderici bilgisi satıcının
  // güncel kargo profiliyle tazelenir, sonrası tazelenmiş satırla devam eder.
  const existing = await refreshSenderSnapshot(vendorId, loaded);
  validateAddress(existing);

  const packageData = packageOverride ?? await derivePackage(shipmentId, packageItemIds);
  if (!packageData?.weightGrams) {
    throw new PttShipmentValidationError("Ürün ağırlığı eksik. Ürüne gram bilgisi girin veya paket ağırlığını belirtin.");
  }
  if (priorAttemptNeedsCleanup(existing.shipment)) {
    const adopted = await cleanUpPriorAttempt(client, existing.shipment);
    if (adopted) return publicShipment(adopted);
  }
  // Yeniden deneme AYNI müşteri referansını kullanır (registrationReference);
  // yalnız dosya adı her denemede yenidir. Önceki denemenin PTT'de canlı
  // kalmış olabileceği her yol (belirsiz sonuç, fault) yeniden göndermeden
  // önce referansla uzlaştırılıp silinir (bkz. expirePendingRegistration,
  // cleanUpPriorAttempt); bu yüzden bir yeniden deneme ikinci canlı kayıt açmaz.
  const reference = registrationReference(existing.shipment.providerReference, shipmentId);
  const fileName = uniqueFileName(shipmentId);
  const attemptStartedAt = new Date();
  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
    .update(shipments)
    .set({
      provider: "ptt",
      providerStatus: "registering",
      providerReference: reference,
      providerFileName: fileName,
      providerLastError: null,
      providerAttemptCount: existing.shipment.providerAttemptCount + 1,
      // registering/registration_pending iken denemenin başladığı an
      // (bekleme süresi ve bayat "registering" tespiti, bkz. ptt-rules.ts).
      providerRegisteredAt: attemptStartedAt,
      updatedAt: attemptStartedAt,
    })
    .where(and(
      eq(shipments.id, shipmentId),
      eq(shipments.vendorId, vendorId),
      inArray(shipments.providerStatus, ["not_registered", "registration_failed"]),
      // bkz. mağaza denetimi VB-5: yukarıdaki ön kontrol ile bu claim
      // arasında gönderi kapanmışsa/kalemler iptal edilmişse kayıt açılmaz.
      notInArray(shipments.status, SHIPMENT_CLOSED_STATUSES),
      exists(
        db
          .select({ id: orderItems.id })
          .from(orderItems)
          .where(and(eq(orderItems.shipmentId, shipmentId), inArray(orderItems.vendorStatus, PTT_REGISTRABLE_ITEM_STATUSES))),
      ),
    ))
    .returning();
    if (!row) return null;
    // PTT paketi: bu denemenin kalemleri (önceki denemenin seçimi ezilir).
    await tx.update(orderItems).set({ inPttPackage: false }).where(eq(orderItems.shipmentId, shipmentId));
    await tx
      .update(orderItems)
      .set({ inPttPackage: true })
      .where(and(eq(orderItems.shipmentId, shipmentId), inArray(orderItems.id, packageItemIds)));
    return row;
  });
  if (!claimed) throw new PttShipmentBusyError("Gönderi başka bir işlem tarafından kaydediliyor");

  try {
    const registration = await client.registerShipment({
      fileName,
      reference,
      recipient: {
        name: existing.shipment.recipientName,
        phone: existing.shipment.recipientPhone,
        email: existing.customerEmail,
        city: existing.shipment.recipientCity,
        district: existing.shipment.recipientDistrict,
        address: existing.shipment.recipientAddressLine,
        postalCode: existing.shipment.recipientZipCode ?? undefined,
      },
      sender: {
        name: existing.shipment.senderName!,
        phone: existing.shipment.senderPhone!,
        email: existing.vendorEmail,
        city: existing.shipment.senderCity!,
        district: existing.shipment.senderDistrict!,
        address: existing.shipment.senderAddressLine!,
      },
      package: packageData,
    });

    const updated = await db.transaction(async (tx) => {
      const [shipment] = await tx
        .update(shipments)
        .set({
          carrierName: "PTT Kargo",
          ...(registration.barcode ? { trackingNumber: registration.barcode } : {}),
          providerStatus: "registered",
          providerLastError: null,
          providerRegisteredAt: new Date(),
          providerLastCheckedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(shipments.id, shipmentId), eq(shipments.providerStatus, "registering")))
        .returning();
      if (!shipment) throw new PttShipmentBusyError("PTT sonucu kaydedilirken gönderi durumu değişti");
      if (registration.barcode) {
        await tx
          .update(orderItems)
          .set({ trackingCarrier: "PTT Kargo", trackingNumber: registration.barcode })
          .where(and(
            eq(orderItems.shipmentId, shipmentId),
            eq(orderItems.inPttPackage, true),
            or(isNull(orderItems.trackingCarrier), sql`${orderItems.trackingCarrier} ILIKE '%ptt%'`),
          ));
      }
      return shipment;
    });
    return publicShipment(updated);
  } catch (error) {
    const pttError = toPttError(error);
    await db
      .update(shipments)
      .set({
        providerStatus: pttError.unknownOutcome ? "registration_pending" : "registration_failed",
        providerLastError: `${pttError.code}: ${pttError.message}`.slice(0, 500),
        ...(pttError.unknownOutcome ? {} : { providerRegisteredAt: null }),
        updatedAt: new Date(),
      })
      .where(and(eq(shipments.id, shipmentId), eq(shipments.providerStatus, "registering")));
    throw pttError;
  }
}

export async function refreshPttShipment(vendorId: number, shipmentId: number, now = new Date()) {
  const existing = await loadShipment(vendorId, shipmentId);
  if (existing.shipment.provider !== "ptt" || !existing.shipment.providerReference) {
    throw new PttShipmentValidationError("Bu gönderi henüz PTT'ye kaydedilmemiş");
  }
  const client = configuredClient();
  let shipment = existing.shipment;
  if (shipment.providerStatus === "registering") {
    // kabulEkle2 çağrısı sürerken sorgulanmaz (sonuç yazımıyla yarışır).
    // Süreç çağrı ortasında öldüyse satır sonsuza dek "registering"
    // kalırdı: bayat deneme sonucu belirsiz sayılır ve referansla uzlaştırılır.
    if (!isStaleRegistering(shipment, now)) throw new PttShipmentBusyError("PTT kaydı sürüyor");
    const [moved] = await db
      .update(shipments)
      .set({
        providerStatus: "registration_pending",
        providerLastError: "PTT_INTERRUPTED: PTT kayıt çağrısı yarıda kaldı; sonuç referansla doğrulanıyor.",
        updatedAt: now,
      })
      .where(and(eq(shipments.id, shipmentId), eq(shipments.providerStatus, "registering")))
      .returning();
    if (!moved) throw new PttShipmentBusyError("Gönderi başka bir işlem tarafından güncellendi");
    shipment = moved;
  }
  // bkz. mağaza denetimi VB-17: trackingNumber satıcının elle yazdığı bir
  // değer olabilir (yazım hatası ya da BAŞKA bir satıcının PTT barkodu -
  // platform kimlik bilgileriyle o gönderinin hareketleri bu satıcıya
  // dönüyor, bu gönderiyi "teslim edildi" yapabiliyordu). PTT'ye bizim
  // kaydettiğimiz gönderiler her zaman kendi müşteri referansımızla izlenir.
  const result = await client.trackByReference(shipment.providerReference!);
  if (!result.found) {
    await db.update(shipments).set({ providerLastCheckedAt: now }).where(eq(shipments.id, shipmentId));
    if (shipment.providerStatus === "registration_pending") {
      if (!isPendingRegistrationExpired(shipment, now)) {
        throw new PttShipmentBusyError("PTT kaydı henüz sorguda görünmüyor; çift kayıt oluşturmamak için bekleniyor");
      }
      return publicShipment(await expirePendingRegistration(client, shipment));
    }
    const released = await releaseRegistrationIfShippedElsewhere(client, shipment);
    return publicShipment(released ?? shipment);
  }
  const saved = await saveTracking(shipmentId, result);
  if (!saved) throw new PttShipmentNotFoundError();
  let updated = saved;
  if (result.barcode) await writeBarcodeToItems(shipmentId, result.barcode);
  // Owner kararı (2026-12-15): PTT barkodlu gönderide teslimi satıcı değil
  // PTT işaretler. PTT teslim ettiğinde gönderinin "shipped" kalemleri PTT
  // teslim tarihiyle, satıcının eski "teslim edildi" yoluyla AYNI hakediş/
  // muhasebe/bildirim akışından geçer (bkz. vendors/delivery-confirmation.ts).
  // Tekrar çalışması güvenlidir; yarıda kalırsa hakediş turundaki tarama
  // (syncPttDeliveredShipments) saklanan hareketlerle tamamlar, bu yüzden
  // buradaki hata takip sonucunu geri almaz.
  if (updated.providerStatus === "delivered") {
    await deliverPttShipmentItems(shipmentId, result.events).catch(() => undefined);
  } else if (updated.providerStatus === "registered") {
    updated = (await releaseRegistrationIfShippedElsewhere(client, updated)) ?? updated;
  }
  return publicShipment(updated);
}

export interface PttPollResult {
  checked: number;
  failed: number;
  // Sonucu belirsiz kaydın PTT sorgusunda görünmesi bekleniyor (hata değil).
  waiting: number;
  // PTT kimlik bilgilerini reddetti: tur durduruldu (aynı şifreyle kalan
  // gönderileri sorgulamak hesabı kilitletebilir). Scheduler error loglar.
  authError: string | null;
}

// Scheduler doğrudan vendor yetkisi kullanmaz; yalnız daha önce PTT'ye
// kaydedilmiş shipment'ları sınırlı batch ile sorgular. Bir kaydın hatası
// diğerlerini durdurmaz (kimlik doğrulama reddi hariç) ve hiçbir zaman
// kabulEkle2'yi otomatik tekrarlamaz. Bayat "registering" satırları da
// (süreç çağrı ortasında öldü) seçilir. Hiç sorgulanmamış satırlar
// (providerLastCheckedAt NULL) önce gelir: Postgres ASC sıralamada NULL'ları
// sona koyar, yeni kayıtlar eski kayıtların arkasında aç kalırdı.
export async function pollPttTrackingBatch(limit = 25, now = new Date()): Promise<PttPollResult> {
  if (!env.PTT_CUSTOMER_ID || !env.PTT_PASSWORD) return { checked: 0, failed: 0, waiting: 0, authError: null };
  const staleRegisteringBefore = new Date(now.getTime() - PTT_STALE_REGISTERING_MS);
  const candidates = await db
    .select({ id: shipments.id, vendorId: shipments.vendorId })
    .from(shipments)
    .where(and(
      eq(shipments.provider, "ptt"),
      isNotNull(shipments.providerReference),
      or(
        inArray(shipments.providerStatus, ["registration_pending", "registered", "tracking"]),
        and(
          eq(shipments.providerStatus, "registering"),
          lt(sql`COALESCE(${shipments.providerRegisteredAt}, ${shipments.updatedAt})`, staleRegisteringBefore),
        ),
      ),
      // bkz. mağaza denetimi VB-5: iptal edilmiş/teslim edilmiş gönderiler
      // sonsuza dek sorgulanıp 25'lik batch bütçesini tüketmesin. İstisna:
      // tüm kalemleri iptal edilmiş ama PTT ön kaydı henüz silinemeyen gönderi
      // (silme her turda yeniden denenir, bkz. releasePttRegistrationIfUnused).
      or(
        notInArray(shipments.status, SHIPMENT_CLOSED_STATUSES),
        and(eq(shipments.status, "cancelled"), eq(shipments.providerStatus, "registered")),
      ),
    ))
    .orderBy(sql`${shipments.providerLastCheckedAt} ASC NULLS FIRST`, asc(shipments.id))
    .limit(limit);
  let checked = 0;
  let failed = 0;
  let waiting = 0;
  for (const candidate of candidates) {
    checked += 1;
    try {
      await refreshPttShipment(candidate.vendorId, candidate.id, now);
    } catch (error) {
      if (error instanceof PttShipmentBusyError) {
        waiting += 1;
        continue;
      }
      failed += 1;
      if (error instanceof PttError && error.code === "PTT_AUTH_FAILED") {
        return { checked, failed, waiting, authError: error.message };
      }
    }
  }
  return { checked, failed, waiting, authError: null };
}

// bkz. satıcı denetimi I3 (2026-12-22): satıcı/admin iptali ya da başka
// kargoyla gönderim gönderinin PTT ön kaydını boşa çıkardıysa (paketteki her
// kalem iptal edildi ya da PTT dışı kargoyla gönderildi; kural:
// ptt-rules.ts shouldReleasePttRegistration) ön kayıt hemen referansVeriSil
// ile PTT'den silinir. Commit'ten sonra en iyi çabayla çağrılır: PTT
// yapılandırılmamışsa ya da silme başarısızsa takip turu yeniden dener
// (iptal edilmiş gönderinin "registered" ön kaydı da tura dahildir).
export async function releasePttRegistrationIfUnused(shipmentId: number): Promise<boolean> {
  if (!env.PTT_CUSTOMER_ID || !env.PTT_PASSWORD) return false;
  const [shipment] = await db.select().from(shipments).where(eq(shipments.id, shipmentId)).limit(1);
  if (!shipment || shipment.provider !== "ptt" || shipment.providerStatus !== "registered") return false;
  const released = await releaseRegistrationIfShippedElsewhere(configuredClient(), shipment);
  return released !== null;
}
