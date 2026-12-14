import { beforeEach, describe, expect, it, vi } from "vitest";

const repository = vi.hoisted(() => ({
  pendingByCustomer: new Map<number, number>(),
  pendingOrderNumbers: new Set<string>(),
}));

vi.mock("./order.repository", () => ({
  countPendingOrdersForCustomer: vi.fn(async (customerId: number) => repository.pendingByCustomer.get(customerId) ?? 0),
  countPendingOrdersByNumber: vi.fn(async (orderNumbers: string[]) => orderNumbers.filter((n) => repository.pendingOrderNumbers.has(n)).length),
}));

import {
  assertPendingOrderCapacity,
  MAX_OPEN_PENDING_ORDERS,
  MAX_OPEN_PENDING_ORDERS_PER_IP,
  pendingOrderTrackingKeys,
  TooManyPendingOrdersError,
  trackPendingOrder,
} from "./checkout-capacity";

// Sorted-set komutlarının bellek içi karşılığı (yalnızca kullanılanlar).
function fakeRedis() {
  const sets = new Map<string, Map<string, number>>();
  const sorted = (key: string) => [...(sets.get(key) ?? new Map()).entries()].sort((a, b) => a[1] - b[1]);
  const slice = (items: [string, number][], start: number, stop: number) => {
    const len = items.length;
    const from = start < 0 ? Math.max(0, len + start) : start;
    const to = stop < 0 ? len + stop : Math.min(stop, len - 1);
    return from > to ? [] : items.slice(from, to + 1);
  };
  return {
    sets,
    async zadd(key: string, score: number, member: string) {
      if (!sets.has(key)) sets.set(key, new Map());
      sets.get(key)!.set(member, score);
      return 1;
    },
    async zrange(key: string, start: number, stop: number) {
      return slice(sorted(key), start, stop).map(([member]) => member);
    },
    async zremrangebyscore(key: string, min: number, max: number) {
      for (const [member, score] of sorted(key)) if (score >= min && score <= max) sets.get(key)!.delete(member);
      return 0;
    },
    async zremrangebyrank(key: string, start: number, stop: number) {
      for (const [member] of slice(sorted(key), start, stop)) sets.get(key)!.delete(member);
      return 0;
    },
    async expire() {
      return 1;
    },
  };
}

type FakeRedis = ReturnType<typeof fakeRedis>;
const asRedis = (redis: FakeRedis) => redis as unknown as Parameters<typeof assertPendingOrderCapacity>[0];

// bkz. güvenlik denetimi H2: bekleyen (stok rezerve eden) sipariş sınırı.
describe("pending order capacity", () => {
  let redis: FakeRedis;
  const subjects = { ip: "203.0.113.7", sessionId: "sess-a" };

  beforeEach(() => {
    redis = fakeRedis();
    repository.pendingByCustomer.clear();
    repository.pendingOrderNumbers.clear();
  });

  async function openOrder(orderNumber: string, who = subjects) {
    await assertPendingOrderCapacity(asRedis(redis), 1, who);
    await trackPendingOrder(asRedis(redis), orderNumber, who);
    repository.pendingOrderNumbers.add(orderNumber);
  }

  it("blocks a customer (or guest email) that already has the maximum open pending orders", async () => {
    repository.pendingByCustomer.set(42, MAX_OPEN_PENDING_ORDERS);
    await expect(assertPendingOrderCapacity(asRedis(redis), 42, {})).rejects.toBeInstanceOf(TooManyPendingOrdersError);
    repository.pendingByCustomer.set(42, MAX_OPEN_PENDING_ORDERS - 1);
    await expect(assertPendingOrderCapacity(asRedis(redis), 42, {})).resolves.toBeUndefined();
  });

  it("caps open pending orders per IP even when every order uses a new guest email", async () => {
    for (let index = 0; index < MAX_OPEN_PENDING_ORDERS_PER_IP; index += 1) {
      await openOrder(`GS${index}`, { ip: subjects.ip, sessionId: `fresh-session-${index}` });
    }
    await expect(
      assertPendingOrderCapacity(asRedis(redis), 1, { ip: subjects.ip, sessionId: "another-fresh-session" }),
    ).rejects.toBeInstanceOf(TooManyPendingOrdersError);
    // başka bir IP/oturum etkilenmez
    await expect(assertPendingOrderCapacity(asRedis(redis), 1, { ip: "198.51.100.1", sessionId: "other" })).resolves.toBeUndefined();
  });

  it("lets several shoppers behind one shared (CGNAT) IP keep checking out", async () => {
    for (let index = 0; index < MAX_OPEN_PENDING_ORDERS; index += 1) {
      await openOrder(`GS${index}`, { ip: subjects.ip, sessionId: `shopper-${index}` });
    }
    await expect(
      assertPendingOrderCapacity(asRedis(redis), 1, { ip: subjects.ip, sessionId: "next-shopper" }),
    ).resolves.toBeUndefined();
  });

  it("caps open pending orders per session across IP changes", async () => {
    for (let index = 0; index < MAX_OPEN_PENDING_ORDERS; index += 1) {
      await openOrder(`GS${index}`, { ip: `198.51.100.${index}`, sessionId: "sess-a" });
    }
    await expect(assertPendingOrderCapacity(asRedis(redis), 1, { ip: "192.0.2.1", sessionId: "sess-a" })).rejects.toBeInstanceOf(
      TooManyPendingOrdersError,
    );
  });

  it("frees capacity once tracked orders are paid or failed", async () => {
    for (let index = 0; index < MAX_OPEN_PENDING_ORDERS; index += 1) await openOrder(`GS${index}`);
    await expect(assertPendingOrderCapacity(asRedis(redis), 1, subjects)).rejects.toBeInstanceOf(TooManyPendingOrdersError);
    repository.pendingOrderNumbers.delete("GS0");
    await expect(assertPendingOrderCapacity(asRedis(redis), 1, subjects)).resolves.toBeUndefined();
  });

  it("does not store raw IPs or session ids in Redis keys", () => {
    const keys = pendingOrderTrackingKeys(subjects);
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key).not.toContain(subjects.ip);
      expect(key).not.toContain(subjects.sessionId);
    }
  });
});
