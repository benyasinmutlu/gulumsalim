import { describe, expect, it } from "vitest";
import {
  AI_ENRICH_ROWS_PER_IMPORT,
  AI_ENRICH_ROWS_PER_VENDOR_PER_DAY,
  reserveBulkAiBudget,
  type AiBudgetRedis,
} from "./bulk-import-ai-budget";

function fakeRedis(): AiBudgetRedis & { values: Map<string, number> } {
  const values = new Map<string, number>();
  return {
    values,
    incrby: (async (key: string, by: number) => { const v = (values.get(key) ?? 0) + Number(by); values.set(key, v); return v; }) as AiBudgetRedis["incrby"],
    decrby: (async (key: string, by: number) => { const v = (values.get(key) ?? 0) - Number(by); values.set(key, v); return v; }) as AiBudgetRedis["decrby"],
    expire: (async () => 1) as AiBudgetRedis["expire"],
  };
}

const NOW = new Date("2026-11-30T10:00:00Z");

describe("reserveBulkAiBudget", () => {
  it("grants at most the per-import cap", async () => {
    const redis = fakeRedis();
    await expect(reserveBulkAiBudget(redis, 1, 500, NOW)).resolves.toBe(AI_ENRICH_ROWS_PER_IMPORT);
    await expect(reserveBulkAiBudget(redis, 1, 10, NOW)).resolves.toBe(10);
  });

  it("stops at the daily per-vendor cap and gives back the unused reservation", async () => {
    const redis = fakeRedis();
    let total = 0;
    for (let i = 0; i < 10; i++) total += await reserveBulkAiBudget(redis, 1, 50, NOW);
    expect(total).toBe(AI_ENRICH_ROWS_PER_VENDOR_PER_DAY);
    expect([...redis.values.values()][0]).toBe(AI_ENRICH_ROWS_PER_VENDOR_PER_DAY);
    await expect(reserveBulkAiBudget(redis, 2, 50, NOW)).resolves.toBe(50);
    await expect(reserveBulkAiBudget(redis, 1, 50, new Date("2026-12-01T10:00:00Z"))).resolves.toBe(50);
  });

  it("fails closed (no AI) when Redis is unavailable", async () => {
    const broken = {
      incrby: async () => { throw new Error("down"); },
      decrby: async () => 0,
      expire: async () => 0,
    } as unknown as AiBudgetRedis;
    await expect(reserveBulkAiBudget(broken, 1, 10, NOW)).resolves.toBe(0);
  });
});
