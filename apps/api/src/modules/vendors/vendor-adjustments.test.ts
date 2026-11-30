import { describe, expect, it } from "vitest";
import { planAdjustmentSettlement } from "./vendor-adjustments";

describe("planAdjustmentSettlement", () => {
  it("settles open adjustments oldest first from the payable balance", () => {
    const plan = planAdjustmentSettlement(10_000n, [
      { id: 1, amount: "25.00", settledAmount: "0.00" },
      { id: 2, amount: "40.00", settledAmount: "0.00" },
    ]);
    expect(plan.deductedKurus).toBe(6_500n);
    expect(plan.walletAfterKurus).toBe(3_500n);
    expect(plan.updates).toEqual([
      { id: 1, settledAmount: "25.00", fullySettled: true },
      { id: 2, settledAmount: "40.00", fullySettled: true },
    ]);
  });

  it("carries the remainder forward when the balance is not enough", () => {
    const plan = planAdjustmentSettlement(3_000n, [
      { id: 1, amount: "25.00", settledAmount: "0.00" },
      { id: 2, amount: "40.00", settledAmount: "0.00" },
    ]);
    expect(plan.deductedKurus).toBe(3_000n);
    expect(plan.walletAfterKurus).toBe(0n);
    expect(plan.updates).toEqual([
      { id: 1, settledAmount: "25.00", fullySettled: true },
      { id: 2, settledAmount: "5.00", fullySettled: false },
    ]);
  });

  it("continues a partially settled adjustment and never touches an empty wallet", () => {
    expect(planAdjustmentSettlement(10_000n, [{ id: 3, amount: "40.00", settledAmount: "5.00" }]).updates)
      .toEqual([{ id: 3, settledAmount: "40.00", fullySettled: true }]);
    const empty = planAdjustmentSettlement(0n, [{ id: 4, amount: "10.00", settledAmount: "0.00" }]);
    expect(empty.deductedKurus).toBe(0n);
    expect(empty.updates).toEqual([]);
  });
});
