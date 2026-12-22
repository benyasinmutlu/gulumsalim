import Fastify, { type FastifyInstance } from "fastify";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Owner kararı (2026-12-15) teslim kuralları: satıcı teslim işaretleyemez
// (409), PTT teslimi PTT tarihiyle ve tek kez kredilenir, müşteri onayı
// sahiplik/durum denetimli, otomatik onay N günlük eşikle çalışır. DB burada
// sahte: kalem durumu bellekteki haritada tutulur ve markDeliveredAndCreditEarning'in
// "WHERE vendor_status = 'shipped'" koşullu UPDATE'i taklit edilir. Gerçek SQL
// davranışı delivery-rules.integration.test.ts'de (CI) doğrulanır.
const fake = vi.hoisted(() => {
  const state = {
    selectResults: [] as unknown[][],
    queries: [] as { method: string; args: unknown[] }[][],
    itemStatus: new Map<number, string>(),
    lockedOrderId: 0,
    earnings: [] as Record<string, unknown>[],
    events: [] as Record<string, unknown>[],
    transactions: 0,
    // PTT teslim ettiğinde hiç kargoya verilmemiş kalemleri "shipped" yapan UPDATE.
    shippedMarks: [] as { ids: number[]; values: Record<string, unknown> }[],
  };
  function chain(calls: { method: string; args: unknown[] }[]): unknown {
    const proxy: unknown = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then") return (resolve: (value: unknown) => void) => resolve(state.selectResults.shift() ?? []);
        return (...args: unknown[]) => {
          calls.push({ method: String(prop), args });
          return proxy;
        };
      },
    });
    return proxy;
  }
  const tx = {
    update: () => {
      let values: Record<string, unknown> = {};
      const builder = {
        set: (v: Record<string, unknown>) => {
          values = v;
          return builder;
        },
        where: () => builder,
        returning: async () => {
          if (values.vendorStatus === "shipped") {
            const ids = [...state.itemStatus.entries()]
              .filter(([, status]) => status === "pending" || status === "processing")
              .map(([itemId]) => itemId);
            for (const itemId of ids) state.itemStatus.set(itemId, "shipped");
            state.shippedMarks.push({ ids, values });
            return ids.map((itemId) => ({ id: itemId }));
          }
          const id = state.lockedOrderId;
          if (state.itemStatus.get(id) !== "shipped") return [];
          state.itemStatus.set(id, "delivered");
          return [{ id, orderId: id, productId: 1, shipmentId: 900, vendorStatus: "delivered", deliveredAt: values.deliveredAt, commissionRate: "10.00", campaignDiscount: "0.00", paidAmount: "100.00" }];
        },
      };
      return builder;
    },
    insert: () => ({
      values: async (v: Record<string, unknown>) => {
        state.earnings.push(v);
      },
    }),
  };
  const db = {
    select: (...args: unknown[]) => {
      const calls = [{ method: "select", args }];
      state.queries.push(calls);
      return chain(calls);
    },
    selectDistinct: (...args: unknown[]) => {
      const calls = [{ method: "selectDistinct", args }];
      state.queries.push(calls);
      return chain(calls);
    },
    transaction: async (callback: (t: unknown) => Promise<unknown>) => {
      state.transactions += 1;
      return callback(tx);
    },
  };
  return { state, db };
});

const mocks = vi.hoisted(() => ({
  findVendorOrderItem: vi.fn(),
  findPaidOrderItemForAction: vi.fn(),
  createCustomerNotification: vi.fn(),
}));

vi.mock("../../db/client", () => ({ db: fake.db, pool: {} }));
vi.mock("./vendor-orders.repository", () => ({
  findVendorOrderItem: mocks.findVendorOrderItem,
  findPaidOrderItemForAction: mocks.findPaidOrderItemForAction,
  updateVendorOrderItemStatus: vi.fn(),
  correctVendorOrderItemTracking: vi.fn(),
  countVendorOrders: vi.fn(),
  findVendorOrderItemDto: vi.fn(),
  TrackingCorrectionNotAllowedError: class extends Error {},
  ShipmentProviderRegisteredError: class extends Error {},
  getInvoiceRecipient: vi.fn(),
  decideVendorRefund: vi.fn(),
  InvalidRefundStateError: class extends Error {},
  listVendorOrderItems: vi.fn(),
  listVendorRefunds: vi.fn(),
  markRefundReceivedByVendor: vi.fn(),
  RefundNotFoundError: class extends Error {},
}));
vi.mock("../orders/order.repository", () => ({
  lockOrderRow: vi.fn(async (_tx: unknown, orderId: number) => {
    fake.state.lockedOrderId = orderId;
    return { id: orderId, paymentStatus: "paid" };
  }),
  recomputeOrderStatus: vi.fn(),
}));
vi.mock("../orders/shipment.repository", () => ({ syncShipmentAfterItemStatusChange: vi.fn() }));
vi.mock("../accounting/accounting-outbox.repository", () => ({
  enqueueAccountingEventTx: vi.fn(async (_tx: unknown, event: Record<string, unknown>) => {
    fake.state.events.push(event);
  }),
}));
vi.mock("../notifications/customer-notifications.repository", () => ({ createCustomerNotification: mocks.createCustomerNotification }));
vi.mock("../auth/auth.repository", () => ({ findCustomerById: vi.fn().mockResolvedValue(null) }));
vi.mock("../orders/cancellation-notifications", () => ({ notifyCustomerItemCancelled: vi.fn() }));
vi.mock("../shipping/ptt-shipment.service", () => ({ releasePttRegistrationIfUnused: vi.fn().mockResolvedValue(false) }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn() }));

import { lockOrderRow, recomputeOrderStatus } from "../orders/order.repository";
import { syncShipmentAfterItemStatusChange } from "../orders/shipment.repository";
import vendorOrdersRoutes from "./vendor-orders.routes";
import { deliverOrderItem, SellerDeliveryNotAllowedError, transitionOrderItemStatus } from "./vendor-orders.service";
import {
  autoConfirmShippedItems,
  confirmDeliveryByCustomer,
  DeliveryItemNotFoundError,
  DeliveryNotAllowedError,
  deliverPttShipmentItems,
} from "./delivery-confirmation";

const dialect = new PgDialect();

function item(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    orderId: id,
    orderNumber: `GS-${id}`,
    customerId: 50,
    vendorId: 7,
    productId: 1,
    variantId: null,
    productNameSnapshot: "Şal",
    unitPrice: "100.00",
    quantity: 1,
    total: "100.00",
    vendorStatus: fake.state.itemStatus.get(id) ?? "shipped",
    trackingCarrier: "Aras Kargo",
    trackingNumber: "TRK1",
    shippedAt: new Date("2026-12-01T10:00:00Z"),
    shipmentId: 900,
    productSlug: "sal",
    productImage: null,
    shipmentProvider: null as string | null,
    shipmentProviderStatus: "not_registered" as string | null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.state.selectResults = [];
  fake.state.queries = [];
  fake.state.itemStatus = new Map();
  fake.state.earnings = [];
  fake.state.events = [];
  fake.state.transactions = 0;
  fake.state.shippedMarks = [];
  mocks.createCustomerNotification.mockResolvedValue(undefined);
  mocks.findPaidOrderItemForAction.mockImplementation(async (id: number) => item(id));
});

async function buildVendorApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(vendorOrdersRoutes);
  await app.ready();
  return app;
}

describe("satıcı teslim işaretleyemez", () => {
  it("PTT ile takip edilen kalemde 409 ve PTT açıklaması döner", async () => {
    fake.state.itemStatus.set(10, "shipped");
    mocks.findVendorOrderItem.mockResolvedValue(item(10, { shipmentProvider: "ptt", shipmentProviderStatus: "tracking" }));
    const app = await buildVendorApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/orders/10", payload: { status: "delivered" } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain("PTT");
    expect(fake.state.transactions).toBe(0);
    await app.close();
  });

  it("diğer kargolarda 409 ve müşteri onayı / 10 gün açıklaması döner", async () => {
    fake.state.itemStatus.set(11, "shipped");
    mocks.findVendorOrderItem.mockResolvedValue(item(11));
    const app = await buildVendorApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/orders/11", payload: { status: "delivered" } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain("Teslim aldım");
    expect(response.json().error.message).toContain("10 gün");
    expect(fake.state.transactions).toBe(0);
    expect(fake.state.earnings).toHaveLength(0);
    await app.close();
  });

  it("servis doğrudan çağrılsa da reddeder", async () => {
    mocks.findVendorOrderItem.mockResolvedValue(item(12));
    await expect(transitionOrderItemStatus(7, 12, "delivered")).rejects.toBeInstanceOf(SellerDeliveryNotAllowedError);
  });
});

describe("PTT teslimi", () => {
  const events = [
    { sequence: 1, statusId: "1", description: "Kabul Edildi", location: "ANKARA", date: "05/12/2026 10:00" },
    { sequence: 2, statusId: "9", description: "Alıcısına Teslim Edildi", location: "İSTANBUL", date: "09/12/2026 14:35" },
  ];

  it("gönderinin kargodaki her kalemini PTT tarihiyle teslim eder, ikinci tur kredi yazmaz", async () => {
    fake.state.itemStatus.set(21, "shipped");
    fake.state.itemStatus.set(22, "shipped");
    const shippedRows = [{ id: 21, vendorStatus: "shipped" }, { id: 22, vendorStatus: "shipped" }];
    fake.state.selectResults.push([{ provider: "ptt", providerStatus: "delivered", providerEvents: events }], shippedRows);
    const first = await deliverPttShipmentItems(900, events, new Date("2026-12-15T09:00:00Z"));
    expect(first).toEqual({ delivered: 2, skipped: 0 });
    expect(fake.state.earnings).toHaveLength(2);
    expect(fake.state.earnings.map((e) => e.orderItemId)).toEqual([21, 22]);
    const payload = fake.state.events[0]!.payload as { deliveredAt: string };
    expect(payload.deliveredAt).toBe("2026-12-09T11:35:00.000Z");
    expect(mocks.createCustomerNotification).toHaveBeenCalledTimes(2);

    // Takip ikinci kez çalışır (ör. eşzamanlı iki instance aynı listeyi okudu).
    fake.state.selectResults.push([{ provider: "ptt", providerStatus: "delivered", providerEvents: events }], shippedRows);
    const second = await deliverPttShipmentItems(900, events, new Date("2026-12-15T09:00:00Z"));
    expect(second).toEqual({ delivered: 0, skipped: 2 });
    expect(fake.state.earnings).toHaveLength(2);
    expect(fake.state.events).toHaveLength(2);
    expect(mocks.createCustomerNotification).toHaveBeenCalledTimes(2);
    expect(fake.state.shippedMarks).toHaveLength(0);
  });

  it("satıcının hiç kargoya vermediği kalemi PTT kabul anıyla kargoya verir, sonra teslim eder", async () => {
    fake.state.itemStatus.set(24, "processing");
    fake.state.itemStatus.set(25, "shipped");
    fake.state.selectResults.push(
      [{ orderId: 24, provider: "ptt", providerStatus: "delivered", providerEvents: events, trackingNumber: "2750365698456" }],
      [{ id: 24, vendorStatus: "processing" }, { id: 25, vendorStatus: "shipped" }],
    );
    const result = await deliverPttShipmentItems(900, events, new Date("2026-12-15T09:00:00Z"));
    expect(result).toEqual({ delivered: 2, skipped: 0 });

    expect(fake.state.shippedMarks).toHaveLength(1);
    const mark = fake.state.shippedMarks[0]!;
    expect(mark.ids).toEqual([24]);
    expect(mark.values).toMatchObject({ vendorStatus: "shipped", trackingCarrier: "PTT Kargo", trackingNumber: "2750365698456" });
    // "Kabul Edildi" 05/12/2026 10:00 İstanbul = 07:00 UTC.
    expect((mark.values.shippedAt as Date).toISOString()).toBe("2026-12-05T07:00:00.000Z");
    expect(lockOrderRow).toHaveBeenCalledWith(expect.anything(), 24);
    expect(recomputeOrderStatus).toHaveBeenCalledWith(expect.anything(), 24);
    expect(syncShipmentAfterItemStatusChange).toHaveBeenCalledWith(expect.anything(), 900, "shipped");

    expect(fake.state.earnings.map((e) => e.orderItemId)).toEqual([24, 25]);
    const payload = fake.state.events[0]!.payload as { deliveredAt: string };
    expect(payload.deliveredAt).toBe("2026-12-09T11:35:00.000Z");
  });

  it("yalnız PTT paketindeki ve başka kargoyla gönderilmemiş kalemleri seçer (bölünmüş sipariş)", async () => {
    fake.state.itemStatus.set(26, "shipped");
    fake.state.selectResults.push([{ provider: "ptt", providerStatus: "delivered", providerEvents: events }], [{ id: 26, vendorStatus: "shipped" }]);
    await deliverPttShipmentItems(900, events, new Date("2026-12-15T09:00:00Z"));
    const where = fake.state.queries[1]!.find((call) => call.method === "where")!;
    const query = dialect.sqlToQuery(where.args[0] as never);
    expect(query.sql).toContain(`"order_items"."in_ptt_package" = $`);
    expect(query.sql).toContain(`"order_items"."tracking_carrier" ILIKE '%ptt%'`);
    expect(query.params).toEqual(expect.arrayContaining([true, "pending", "processing"]));
  });

  it("PTT henüz teslim etmediyse kalemlere dokunmaz", async () => {
    fake.state.selectResults.push([{ provider: "ptt", providerStatus: "tracking", providerEvents: [] }]);
    expect(await deliverPttShipmentItems(900, [])).toEqual({ delivered: 0, skipped: 0 });
    expect(fake.state.transactions).toBe(0);
  });

  it("satırda yarışta kaybeden UPDATE kredi yazmaz", async () => {
    fake.state.itemStatus.set(23, "delivered");
    mocks.findPaidOrderItemForAction.mockResolvedValueOnce(item(23, { vendorStatus: "shipped" }));
    await expect(deliverOrderItem(23, { source: "ptt" })).rejects.toThrow();
    expect(fake.state.earnings).toHaveLength(0);
    expect(mocks.createCustomerNotification).not.toHaveBeenCalled();
  });
});

describe("müşterinin 'Teslim aldım' onayı", () => {
  it("başka siparişin kalemini bulunamadı sayar", async () => {
    fake.state.itemStatus.set(31, "shipped");
    await expect(confirmDeliveryByCustomer("GS-999", 31)).rejects.toBeInstanceOf(DeliveryItemNotFoundError);
    mocks.findPaidOrderItemForAction.mockResolvedValueOnce(null);
    await expect(confirmDeliveryByCustomer("GS-31", 31)).rejects.toBeInstanceOf(DeliveryItemNotFoundError);
    expect(fake.state.transactions).toBe(0);
  });

  it("kargoda olmayan ya da PTT ile takip edilen kalemi reddeder", async () => {
    fake.state.itemStatus.set(32, "processing");
    await expect(confirmDeliveryByCustomer("GS-32", 32)).rejects.toBeInstanceOf(DeliveryNotAllowedError);
    fake.state.itemStatus.set(33, "shipped");
    mocks.findPaidOrderItemForAction.mockResolvedValueOnce(item(33, { shipmentProvider: "ptt", shipmentProviderStatus: "registered", trackingCarrier: "PTT Kargo" }));
    await expect(confirmDeliveryByCustomer("GS-33", 33)).rejects.toThrow(/PTT/);
    mocks.findPaidOrderItemForAction.mockResolvedValueOnce(item(33, { shipmentProvider: "ptt", shipmentProviderStatus: "tracking", trackingCarrier: "Aras Kargo" }));
    await expect(confirmDeliveryByCustomer("GS-33", 33)).rejects.toThrow(/PTT/);
    expect(fake.state.transactions).toBe(0);
  });

  it("PTT paketine girmemiş kalemi PTT gönderiyi taşırken de teslim alabilir", async () => {
    fake.state.itemStatus.set(36, "shipped");
    mocks.findPaidOrderItemForAction.mockResolvedValueOnce(item(36, { shipmentProvider: "ptt", shipmentProviderStatus: "tracking", trackingCarrier: "Aras Kargo", inPttPackage: false }));
    const updated = await confirmDeliveryByCustomer("GS-36", 36);
    expect(updated.vendorStatus).toBe("delivered");
  });

  it("PTT ön kaydı kabul edilmeden başka kargoyla gönderilen kalemi teslim alabilir", async () => {
    fake.state.itemStatus.set(35, "shipped");
    mocks.findPaidOrderItemForAction.mockResolvedValueOnce(item(35, { shipmentProvider: "ptt", shipmentProviderStatus: "registered", trackingCarrier: "Aras Kargo" }));
    const updated = await confirmDeliveryByCustomer("GS-35", 35);
    expect(updated.vendorStatus).toBe("delivered");
    expect(fake.state.earnings).toHaveLength(1);
  });

  it("kargodaki kalemi şimdi teslim eder; ikinci tıklama 409 olur", async () => {
    fake.state.itemStatus.set(34, "shipped");
    const before = Date.now();
    const updated = await confirmDeliveryByCustomer("GS-34", 34);
    expect(updated.vendorStatus).toBe("delivered");
    expect((updated.deliveredAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(fake.state.earnings).toHaveLength(1);
    await expect(confirmDeliveryByCustomer("GS-34", 34)).rejects.toBeInstanceOf(DeliveryNotAllowedError);
    expect(fake.state.earnings).toHaveLength(1);
  });
});

describe("otomatik teslim", () => {
  it("yalnız N günden eski, PTT ile takip edilmeyen kargodaki kalemleri seçer ve şimdi teslim eder", async () => {
    const now = new Date("2026-12-15T09:00:00.000Z");
    fake.state.itemStatus.set(41, "shipped");
    fake.state.selectResults.push([{ id: 41 }]);
    const result = await autoConfirmShippedItems(now, { days: 10 });
    expect(result).toEqual({ confirmed: 1, skipped: 0, failed: 0 });
    expect(fake.state.earnings).toHaveLength(1);
    const payload = fake.state.events[0]!.payload as { deliveredAt: string };
    expect(payload.deliveredAt).toBe(now.toISOString());
    expect(mocks.createCustomerNotification.mock.calls[0]![3]).toContain("10 gün");

    const where = fake.state.queries[0]!.find((call) => call.method === "where")!;
    const query = dialect.sqlToQuery(where.args[0] as never);
    expect(query.sql).toContain("COALESCE(\"order_items\".\"shipped_at\", \"shipments\".\"shipped_at\", \"orders\".\"paid_at\", \"orders\".\"created_at\") <=");
    expect(query.sql).toContain("\"shipments\".\"provider_status\" not in");
    expect(query.params).toContain("shipped");
    expect(query.params).toContain("paid");
    expect(query.params).toEqual(expect.arrayContaining(["registered", "tracking", "delivered"]));
    // PTT ön kaydı (registered) varken başka kargoyla gönderilen kalem otomatik onaya girer.
    expect(query.sql).toContain("\"order_items\".\"tracking_carrier\" NOT ILIKE '%ptt%'");
    // PTT paketine girmemiş kalem (bölünmüş sipariş) PTT teslimini beklemez.
    expect(query.sql).toContain("\"order_items\".\"in_ptt_package\" = $");
    const cutoff = query.params.find((p) => p instanceof Date || (typeof p === "string" && p.startsWith("2026-12-05")));
    expect(cutoff instanceof Date ? cutoff.toISOString() : cutoff).toMatch(/^2026-12-05T09:00:00/);
  });

  it("eşzamanlı onaylanmış kalemi atlar, kredi yazmaz", async () => {
    fake.state.itemStatus.set(42, "delivered");
    fake.state.selectResults.push([{ id: 42 }]);
    const result = await autoConfirmShippedItems(new Date(), { days: 10 });
    expect(result).toEqual({ confirmed: 0, skipped: 1, failed: 0 });
    expect(fake.state.earnings).toHaveLength(0);
  });
});
