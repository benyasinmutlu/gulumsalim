import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// PTT kayıt yaşam döngüsü (belirsiz sonuç, bayat "registering", iade, başka
// kargoyla gönderim, fault sonrası yeniden deneme) sahte DB ile: her await
// edilen sorgu test içindeki çözücüye (resolve) gider; UPDATE'lerin SET
// değerleri kaydedilir. PTT istemcisi taklit edilir, PttError gerçektir.
type Call = { method: string; args: unknown[] };

const fake = vi.hoisted(() => {
  const state = {
    resolve: (_kind: string, _calls: Call[]): unknown => [],
  };
  function chain(kind: string, calls: Call[]): unknown {
    const proxy: unknown = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (value: unknown) => void, reject: (error: unknown) => void) => {
            try {
              resolve(state.resolve(kind, calls));
            } catch (error) {
              reject(error);
            }
          };
        }
        return (...args: unknown[]) => {
          calls.push({ method: String(prop), args });
          return proxy;
        };
      },
    });
    return proxy;
  }
  const db = {
    select: (...args: unknown[]) => chain("select", [{ method: "select", args }]),
    update: (...args: unknown[]) => chain("update", [{ method: "update", args }]),
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db),
  };
  return { state, db };
});

const ptt = vi.hoisted(() => ({
  registerShipment: vi.fn(),
  deleteByReference: vi.fn(),
  trackByReference: vi.fn(),
}));
const deliverPttShipmentItems = vi.hoisted(() => vi.fn());

vi.mock("../../db/client", () => ({ db: fake.db, pool: {} }));
vi.mock("../../config/env", () => ({
  env: { PTT_ENV: "test", PTT_CUSTOMER_ID: "123456789", PTT_PASSWORD: "secret", PTT_TIMEOUT_MS: 1000 },
}));
vi.mock("./ptt.client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ptt.client")>()),
  PttClient: class {
    registerShipment = ptt.registerShipment;
    deleteByReference = ptt.deleteByReference;
    trackByReference = ptt.trackByReference;
  },
}));
vi.mock("../vendors/delivery-confirmation", () => ({ deliverPttShipmentItems }));

import { orderItems, shipments } from "../../db/schema/index";
import { PttError, type PttTrackingResult } from "./ptt.client";
import { PTT_PENDING_TIMEOUT_MS, PTT_RETURN_MESSAGE } from "./ptt-rules";
import {
  pollPttTrackingBatch,
  PttShipmentBusyError,
  PttShipmentValidationError,
  refreshPttShipment,
  registerPttShipment,
  releasePttRegistrationIfUnused,
} from "./ptt-shipment.service";

const dialect = new PgDialect();
const NOW = new Date("2026-12-22T12:00:00.000Z");

type Row = Record<string, unknown>;
const db = {
  shipment: null as Row | null,
  items: [] as Row[],
  candidates: [] as Row[],
  updates: [] as { table: unknown; values: Row; calls: Call[] }[],
  selects: [] as Call[][],
};

function argOf(calls: Call[], method: string): unknown {
  return calls.find((call) => call.method === method)?.args[0];
}

fake.state.resolve = (kind, calls) => {
  const returning = calls.some((call) => call.method === "returning");
  if (kind === "select") {
    db.selects.push(calls);
    const from = argOf(calls, "from");
    if (from === shipments && calls.some((call) => call.method === "innerJoin")) {
      return db.shipment ? [{ shipment: db.shipment, paymentStatus: "paid", customerEmail: "c@test.invalid", vendorEmail: "v@test.invalid" }] : [];
    }
    if (from === shipments) return db.candidates;
    if (from === orderItems) return calls.some((call) => call.method === "limit") ? [{ id: 1 }] : db.items;
    return [];
  }
  const table = argOf(calls, "update");
  const values = (argOf(calls, "set") ?? {}) as Row;
  db.updates.push({ table, values, calls });
  if (table === shipments) {
    db.shipment = { ...db.shipment, ...values };
    return returning ? [db.shipment] : undefined;
  }
  return returning ? [] : undefined;
};

function shipmentRow(overrides: Row = {}): Row {
  return {
    id: 1,
    orderId: 10,
    vendorId: 7,
    status: "created",
    direction: "outbound",
    carrierName: null,
    trackingNumber: null,
    provider: "ptt",
    providerStatus: "registered",
    providerReference: "GST1",
    providerFileName: "GS1_OLD_FILE",
    providerLastError: null,
    providerAttemptCount: 1,
    providerRegisteredAt: new Date(NOW.getTime() - 60_000),
    providerLastCheckedAt: null,
    providerEvents: [],
    shippedAt: null,
    deliveredAt: null,
    senderName: "Depo Sorumlusu",
    senderPhone: "05559998877",
    senderCity: "Ankara",
    senderDistrict: "Çankaya",
    senderAddressLine: "Depo Adresi No:1",
    recipientName: "Ayşe Yılmaz",
    recipientPhone: "05551112233",
    recipientCity: "Trabzon",
    recipientDistrict: "Of",
    recipientAddressLine: "Test Mah. No:1",
    recipientZipCode: null,
    createdAt: new Date(NOW.getTime() - 86_400_000),
    updatedAt: new Date(NOW.getTime() - 60_000),
    ...overrides,
  };
}

function tracking(overrides: Partial<PttTrackingResult> = {}): PttTrackingResult {
  return { found: false, barcode: null, reference: "GST1", resultCode: -1, description: "", deliveredTo: null, events: [], ...overrides };
}

const kabul = { sequence: 1, statusId: null, description: "KABUL EDİLDİ", location: "ANKARA", date: "20/12/2026 10:00" };

function shipmentUpdates() {
  return db.updates.filter((update) => update.table === shipments).map((update) => update.values);
}

beforeEach(() => {
  vi.clearAllMocks();
  db.shipment = null;
  db.items = [];
  db.candidates = [];
  db.updates = [];
  db.selects = [];
  deliverPttShipmentItems.mockResolvedValue({ delivered: 0, skipped: 0 });
});

describe("sonucu belirsiz PTT kaydı (registration_pending)", () => {
  const pendingSince = (ms: number) => shipmentRow({
    providerStatus: "registration_pending",
    providerLastError: "PTT_TIMEOUT: PTT servisi zaman aşımına uğradı",
    providerRegisteredAt: new Date(NOW.getTime() - ms),
  });

  it("süre dolmadıysa silmeden bekler", async () => {
    db.shipment = pendingSince(PTT_PENDING_TIMEOUT_MS - 60_000);
    ptt.trackByReference.mockResolvedValue(tracking());
    await expect(refreshPttShipment(7, 1, NOW)).rejects.toBeInstanceOf(PttShipmentBusyError);
    expect(ptt.deleteByReference).not.toHaveBeenCalled();
    expect(shipmentUpdates().some((values) => "providerStatus" in values)).toBe(false);
  });

  it("2 saat sonra hâlâ görünmüyorsa referansVeriSil ile siler ve yeniden denenebilir yapar", async () => {
    db.shipment = pendingSince(PTT_PENDING_TIMEOUT_MS + 60_000);
    ptt.trackByReference.mockResolvedValue(tracking());
    ptt.deleteByReference.mockResolvedValue({ code: 1, description: "Silindi", deleted: true });
    const result = await refreshPttShipment(7, 1, NOW);
    expect(ptt.deleteByReference).toHaveBeenCalledWith("GS1_OLD_FILE", "GST1");
    expect(result.providerStatus).toBe("registration_failed");
    expect(result.providerLastError).toMatch(/^PTT_PENDING_DELETED: /);
    expect(shipmentUpdates().at(-1)).toMatchObject({ providerStatus: "registration_failed", providerRegisteredAt: null });
  });

  it("PTT kaydın olmadığını doğrularsa da yeniden denenebilir yapar", async () => {
    db.shipment = pendingSince(PTT_PENDING_TIMEOUT_MS + 60_000);
    ptt.trackByReference.mockResolvedValue(tracking());
    ptt.deleteByReference.mockResolvedValue({ code: 0, description: "Kayıt bulunamadı", deleted: false });
    const result = await refreshPttShipment(7, 1, NOW);
    expect(result.providerStatus).toBe("registration_failed");
    expect(result.providerLastError).toMatch(/^PTT_PENDING_NOT_FOUND: /);
  });

  it("silme sonucu belirsizse ya da PTT reddederse beklemede kalır", async () => {
    for (const failure of [
      new PttError("PTT servisi zaman aşımına uğradı", "PTT_TIMEOUT", true, true),
      new PttError("Kabul edilmiş gönderi silinemez", "PTT_DELETE_42"),
    ]) {
      db.shipment = pendingSince(PTT_PENDING_TIMEOUT_MS + 60_000);
      db.updates = [];
      ptt.trackByReference.mockResolvedValue(tracking());
      ptt.deleteByReference.mockRejectedValueOnce(failure);
      await expect(refreshPttShipment(7, 1, NOW)).rejects.toBeInstanceOf(PttShipmentBusyError);
      expect(db.shipment!.providerStatus).toBe("registration_pending");
      expect(String(db.shipment!.providerLastError)).toContain(`PTT_PENDING_DELETE_FAILED: ${failure.code}`);
    }
  });

  it("bu arada sorguda görünen kayıt benimsenir (çift kayıt açılmaz)", async () => {
    db.shipment = pendingSince(PTT_PENDING_TIMEOUT_MS + 60_000);
    ptt.trackByReference.mockResolvedValue(tracking({ found: true, barcode: "2750365698456", resultCode: 0 }));
    const result = await refreshPttShipment(7, 1, NOW);
    expect(result.providerStatus).toBe("registered");
    expect(result.trackingNumber).toBe("2750365698456");
    expect(ptt.deleteByReference).not.toHaveBeenCalled();
  });
});

describe("yarıda kalmış kayıt çağrısı (registering)", () => {
  it("5 dakikadan eskiyse belirsiz sayılıp referansla sorgulanır", async () => {
    db.shipment = shipmentRow({ providerStatus: "registering", providerRegisteredAt: new Date(NOW.getTime() - 10 * 60_000) });
    ptt.trackByReference.mockResolvedValue(tracking());
    await expect(refreshPttShipment(7, 1, NOW)).rejects.toBeInstanceOf(PttShipmentBusyError);
    expect(shipmentUpdates()[0]).toMatchObject({ providerStatus: "registration_pending" });
    expect(String(shipmentUpdates()[0]!.providerLastError)).toMatch(/^PTT_INTERRUPTED: /);
    expect(ptt.trackByReference).toHaveBeenCalledWith("GST1");
  });

  it("çağrı hâlâ sürüyor olabilecekse dokunmaz", async () => {
    db.shipment = shipmentRow({ providerStatus: "registering", providerRegisteredAt: new Date(NOW.getTime() - 30_000) });
    await expect(refreshPttShipment(7, 1, NOW)).rejects.toBeInstanceOf(PttShipmentBusyError);
    expect(ptt.trackByReference).not.toHaveBeenCalled();
    expect(db.updates).toHaveLength(0);
  });
});

describe("PTT takip sonucu", () => {
  it("iade edilen gönderiyi teslim saymaz, hakediş akışını çalıştırmaz ve iadeyi kaydeder", async () => {
    db.shipment = shipmentRow({ providerStatus: "tracking", providerEvents: [kabul] });
    ptt.trackByReference.mockResolvedValue(tracking({
      found: true,
      barcode: "2750365698456",
      resultCode: 0,
      deliveredTo: "DEPO SORUMLUSU",
      events: [kabul, { ...kabul, sequence: 2, description: "İADE - GÖNDERİCİYE TESLİM EDİLDİ", date: "21/12/2026 15:00" }],
    }));
    const result = await refreshPttShipment(7, 1, NOW);
    expect(result.providerStatus).toBe("tracking");
    expect(result.providerLastError).toBe(PTT_RETURN_MESSAGE);
    expect(deliverPttShipmentItems).not.toHaveBeenCalled();
  });

  it("alıcıya teslimde teslim akışını çalıştırır", async () => {
    db.shipment = shipmentRow({ providerStatus: "tracking", providerEvents: [kabul] });
    const events = [kabul, { ...kabul, sequence: 2, description: "ALICISINA TESLİM EDİLDİ", date: "21/12/2026 15:00" }];
    ptt.trackByReference.mockResolvedValue(tracking({ found: true, barcode: "2750365698456", resultCode: 0, deliveredTo: "AYŞE YILMAZ", events }));
    const result = await refreshPttShipment(7, 1, NOW);
    expect(result.providerStatus).toBe("delivered");
    expect(result.providerLastError).toBeNull();
    expect(deliverPttShipmentItems).toHaveBeenCalledWith(1, events);
  });

  it("barkodu başka kargoyla gönderilmiş kalemin takip bilgisinin üzerine yazmaz", async () => {
    db.shipment = shipmentRow({ providerStatus: "tracking", providerEvents: [kabul] });
    ptt.trackByReference.mockResolvedValue(tracking({ found: true, barcode: "2750365698456", resultCode: 0, events: [kabul] }));
    await refreshPttShipment(7, 1, NOW);
    const itemUpdate = db.updates.find((update) => update.table === orderItems)!;
    expect(itemUpdate.values).toEqual({ trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" });
    const where = dialect.sqlToQuery(argOf(itemUpdate.calls, "where") as never);
    expect(where.sql).toContain(`"order_items"."tracking_carrier" is null or "order_items"."tracking_carrier" ILIKE '%ptt%'`);
  });
});

describe("PTT ön kaydı varken başka kargoyla gönderim", () => {
  it("bütün kalemler başka kargoyla gönderildiyse ön kaydı siler ve sağlayıcı kaydını iptal eder", async () => {
    db.shipment = shipmentRow({ providerStatus: "registered", trackingNumber: "2750365698456", carrierName: "PTT Kargo" });
    db.items = [{ vendorStatus: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "ARAS-1" }];
    ptt.trackByReference.mockResolvedValue(tracking());
    ptt.deleteByReference.mockResolvedValue({ code: 1, description: "Silindi", deleted: true });
    const result = await refreshPttShipment(7, 1, NOW);
    expect(ptt.deleteByReference).toHaveBeenCalledWith("GS1_OLD_FILE", "GST1");
    expect(result).toMatchObject({ providerStatus: "cancelled", carrierName: "Aras Kargo", trackingNumber: "ARAS-1", providerLastError: null });
  });

  it("silinemezse kaydı korur, hatayı yazar ve sonraki turda yeniden dener", async () => {
    db.shipment = shipmentRow({ providerStatus: "registered" });
    db.items = [{ vendorStatus: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "ARAS-1" }];
    ptt.trackByReference.mockResolvedValue(tracking());
    ptt.deleteByReference.mockRejectedValue(new PttError("PTT servisine ulaşılamadı", "PTT_NETWORK_ERROR", true, true));
    const result = await refreshPttShipment(7, 1, NOW);
    expect(result.providerStatus).toBe("registered");
    expect(String(db.shipment!.providerLastError)).toMatch(/^PTT_RELEASE_FAILED: /);
  });

  it("PTT ile gönderilen ya da hâlâ hazırlanan kalem varsa ön kayda dokunmaz", async () => {
    for (const items of [
      [{ vendorStatus: "shipped", trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" }],
      [{ vendorStatus: "shipped", trackingCarrier: "Aras Kargo", trackingNumber: "ARAS-1" }, { vendorStatus: "processing", trackingCarrier: null, trackingNumber: null }],
    ]) {
      db.shipment = shipmentRow({ providerStatus: "registered" });
      db.items = items;
      ptt.trackByReference.mockResolvedValue(tracking());
      const result = await refreshPttShipment(7, 1, NOW);
      expect(result.providerStatus).toBe("registered");
    }
    expect(ptt.deleteByReference).not.toHaveBeenCalled();
  });
});

describe("PTT kaydı", () => {
  const pkg = { weightGrams: 850 };

  beforeEach(() => {
    // Gönderinin hazırlanmayı bekleyen kalemi (PTT paketine girecek).
    db.items = [{ id: 1, vendorStatus: "processing" }];
  });

  it("HTTP 500 SOAP fault (kesin red) gönderiyi yeniden denenebilir yapar", async () => {
    db.shipment = shipmentRow({ provider: null, providerStatus: "not_registered", providerReference: null, providerFileName: null, providerAttemptCount: 0 });
    ptt.registerShipment.mockRejectedValue(new PttError("SorguException: Alici il adi bulunamadi", "PTT_SOAP_FAULT"));
    await expect(registerPttShipment(7, 1, pkg)).rejects.toMatchObject({ code: "PTT_SOAP_FAULT" });
    expect(shipmentUpdates()[0]).toMatchObject({ providerStatus: "registering", providerReference: "GST1" });
    expect(shipmentUpdates()[0]!.providerRegisteredAt).toBeInstanceOf(Date);
    expect(shipmentUpdates().at(-1)).toMatchObject({
      providerStatus: "registration_failed",
      providerLastError: "PTT_SOAP_FAULT: SorguException: Alici il adi bulunamadi",
      providerRegisteredAt: null,
    });
  });

  it("sonucu belirsiz hatada beklemeye alır ve deneme anını korur", async () => {
    db.shipment = shipmentRow({ provider: null, providerStatus: "not_registered", providerReference: null, providerFileName: null, providerAttemptCount: 0 });
    ptt.registerShipment.mockRejectedValue(new PttError("PTT servisi HTTP 502 döndürdü", "PTT_HTTP_ERROR", true, true));
    await expect(registerPttShipment(7, 1, pkg)).rejects.toMatchObject({ unknownOutcome: true });
    const last = shipmentUpdates().at(-1)!;
    expect(last).toMatchObject({ providerStatus: "registration_pending" });
    expect("providerRegisteredAt" in last).toBe(false);
  });

  it("fault'la biten denemeden sonra aynı referansla göndermeden önce eski kaydı sorgular ve siler", async () => {
    db.shipment = shipmentRow({ providerStatus: "registration_failed", providerLastError: "PTT_SOAP_FAULT: SorguException", providerRegisteredAt: null });
    ptt.trackByReference.mockResolvedValue(tracking());
    ptt.deleteByReference.mockResolvedValue({ code: 0, description: "Kayıt bulunamadı", deleted: false });
    ptt.registerShipment.mockResolvedValue({ barcode: "2750365698456", code: 1, description: "Başarılı" });
    const result = await registerPttShipment(7, 1, pkg);
    expect(result.providerStatus).toBe("registered");
    expect(ptt.deleteByReference).toHaveBeenCalledWith("GS1_OLD_FILE", "GST1");
    expect(ptt.deleteByReference.mock.invocationCallOrder[0]!).toBeLessThan(ptt.registerShipment.mock.invocationCallOrder[0]!);
    expect(ptt.registerShipment.mock.calls[0]![0]).toMatchObject({ reference: "GST1" });
    expect(ptt.registerShipment.mock.calls[0]![0].fileName).not.toBe("GS1_OLD_FILE");
  });

  it("eski kayıt silinemezse yeni kayıt göndermez", async () => {
    db.shipment = shipmentRow({ providerStatus: "registration_failed", providerLastError: "PTT_SOAP_FAULT: SorguException", providerRegisteredAt: null });
    ptt.trackByReference.mockResolvedValue(tracking());
    ptt.deleteByReference.mockRejectedValue(new PttError("PTT servisi zaman aşımına uğradı", "PTT_TIMEOUT", true, true));
    await expect(registerPttShipment(7, 1, pkg)).rejects.toMatchObject({ code: "PTT_TIMEOUT" });
    expect(ptt.registerShipment).not.toHaveBeenCalled();
    expect(shipmentUpdates().some((values) => values.providerStatus === "registering")).toBe(false);
  });

  it("eski kayıt sorguda görünüyorsa yenisini açmadan onu benimser", async () => {
    db.shipment = shipmentRow({ providerStatus: "registration_failed", providerLastError: "PTT_SOAP_FAULT: SorguException", providerRegisteredAt: null });
    ptt.trackByReference.mockResolvedValue(tracking({ found: true, barcode: "2750365698456", resultCode: 0 }));
    const result = await registerPttShipment(7, 1, pkg);
    expect(result).toMatchObject({ providerStatus: "registered", trackingNumber: "2750365698456" });
    expect(ptt.registerShipment).not.toHaveBeenCalled();
    expect(ptt.deleteByReference).not.toHaveBeenCalled();
  });

  it("satır reddinden (kayıt oluşmadı) sonra ek PTT çağrısı yapmadan yeniden dener", async () => {
    db.shipment = shipmentRow({ providerStatus: "registration_failed", providerLastError: "PTT_REGISTER_42: Adres hatalı", providerRegisteredAt: null });
    ptt.registerShipment.mockResolvedValue({ barcode: null, code: 1, description: "Başarılı" });
    await registerPttShipment(7, 1, pkg);
    expect(ptt.trackByReference).not.toHaveBeenCalled();
    expect(ptt.deleteByReference).not.toHaveBeenCalled();
    expect(ptt.registerShipment).toHaveBeenCalledOnce();
  });
});

describe("PTT takip turu", () => {
  it("hiç sorgulanmamış kayıtları önce alır, bayat registering satırlarını da seçer", async () => {
    db.candidates = [];
    await pollPttTrackingBatch(25, NOW);
    const query = db.selects[0]!;
    const orderBy = query.find((call) => call.method === "orderBy")!;
    expect(dialect.sqlToQuery(orderBy.args[0] as never).sql).toBe(`"shipments"."provider_last_checked_at" ASC NULLS FIRST`);
    const where = dialect.sqlToQuery(argOf(query, "where") as never);
    expect(where.sql).toContain(`COALESCE("shipments"."provider_registered_at", "shipments"."updated_at") <`);
    expect(where.params).toEqual(expect.arrayContaining(["registering", "registration_pending", "registered", "tracking"]));
    // 5 dakikadan eski "registering" satırı (NOW 12:00 UTC).
    const staleBefore = where.params.find((param) => param instanceof Date) as Date | undefined;
    expect(staleBefore?.toISOString()).toBe("2026-12-22T11:55:00.000Z");
  });

  it("kimlik doğrulama reddinde turu durdurur ve hatayı döndürür", async () => {
    db.candidates = [{ id: 1, vendorId: 7 }, { id: 2, vendorId: 7 }];
    db.shipment = shipmentRow({ providerStatus: "tracking" });
    ptt.trackByReference.mockRejectedValue(new PttError("PTT takip servisi kimlik bilgilerini reddetti: Şifre hatalı", "PTT_AUTH_FAILED"));
    const result = await pollPttTrackingBatch(25, NOW);
    expect(result).toMatchObject({ checked: 1, failed: 1, authError: expect.stringContaining("Şifre hatalı") });
    expect(ptt.trackByReference).toHaveBeenCalledOnce();
  });

  it("bekleyen belirsiz kaydı hata saymaz", async () => {
    db.candidates = [{ id: 1, vendorId: 7 }];
    db.shipment = shipmentRow({ providerStatus: "registration_pending", providerRegisteredAt: new Date(NOW.getTime() - 60_000) });
    ptt.trackByReference.mockResolvedValue(tracking());
    expect(await pollPttTrackingBatch(25, NOW)).toEqual({ checked: 1, failed: 0, waiting: 1, authError: null });
  });
});

describe("bölünmüş sipariş: PTT paketi seçimi (satıcı denetimi I3)", () => {
  const pkg = { weightGrams: 850 };

  it("yalnız seçilen kalemleri PTT paketine yazar", async () => {
    db.shipment = shipmentRow({ provider: null, providerStatus: "not_registered", providerReference: null, providerFileName: null, providerAttemptCount: 0 });
    db.items = [{ id: 1, vendorStatus: "processing" }, { id: 2, vendorStatus: "pending" }];
    ptt.registerShipment.mockResolvedValue({ barcode: "2750365698456", code: 1, description: "Başarılı" });
    await registerPttShipment(7, 1, pkg, [2]);
    const itemUpdates = db.updates.filter((update) => update.table === orderItems);
    expect(itemUpdates[0]!.values).toEqual({ inPttPackage: false });
    expect(itemUpdates[1]!.values).toEqual({ inPttPackage: true });
    expect(dialect.sqlToQuery(argOf(itemUpdates[1]!.calls, "where") as never).params).toContain(2);
    // Barkod yalnız paketteki kalemlere yazılır.
    const barcodeWrite = itemUpdates.find((update) => update.values.trackingNumber === "2750365698456")!;
    expect(dialect.sqlToQuery(argOf(barcodeWrite.calls, "where") as never).sql).toContain(`"order_items"."in_ptt_package" = $`);
  });

  it("hazırlanmayı beklemeyen bir kalemi pakete almaz ve PTT'ye gitmez", async () => {
    db.shipment = shipmentRow({ provider: null, providerStatus: "not_registered", providerReference: null, providerFileName: null, providerAttemptCount: 0 });
    db.items = [{ id: 1, vendorStatus: "processing" }];
    await expect(registerPttShipment(7, 1, pkg, [99])).rejects.toBeInstanceOf(PttShipmentValidationError);
    expect(ptt.registerShipment).not.toHaveBeenCalled();
    expect(shipmentUpdates().some((values) => values.providerStatus === "registering")).toBe(false);
  });

  it("paketteki bütün kalemler iptal edilince ön kaydı PTT'den siler", async () => {
    const registered = shipmentRow({ providerStatus: "registered", status: "cancelled" });
    db.candidates = [registered];
    db.shipment = registered;
    db.items = [
      { vendorStatus: "cancelled", trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456", inPttPackage: true },
      { vendorStatus: "pending", trackingCarrier: null, trackingNumber: null, inPttPackage: false },
    ];
    ptt.deleteByReference.mockResolvedValue({ code: 1, description: "Silindi", deleted: true });
    expect(await releasePttRegistrationIfUnused(1)).toBe(true);
    expect(ptt.deleteByReference).toHaveBeenCalledWith("GS1_OLD_FILE", "GST1");
    expect(db.shipment!.providerStatus).toBe("cancelled");
  });

  it("paket kalemi hâlâ hazırlanıyorsa ön kayda dokunmaz", async () => {
    const registered = shipmentRow({ providerStatus: "registered" });
    db.candidates = [registered];
    db.shipment = registered;
    db.items = [
      { vendorStatus: "cancelled", trackingCarrier: null, trackingNumber: null, inPttPackage: true },
      { vendorStatus: "processing", trackingCarrier: null, trackingNumber: null, inPttPackage: true },
    ];
    expect(await releasePttRegistrationIfUnused(1)).toBe(false);
    expect(ptt.deleteByReference).not.toHaveBeenCalled();
  });

  it("silinemeyen ön kaydı iptal edilmiş gönderide de takip turuna alır", async () => {
    db.candidates = [];
    await pollPttTrackingBatch(25, NOW);
    const where = dialect.sqlToQuery(argOf(db.selects[0]!, "where") as never);
    expect(where.params).toEqual(expect.arrayContaining(["cancelled", "registered"]));
  });
});
