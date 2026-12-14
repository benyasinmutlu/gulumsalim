import { describe, expect, it } from "vitest";
import { resolveOrderItemVariantLabel } from "./order.repository";

// bkz. satın alma denetimi PF-12: COALESCE(snapshot, canlı varyant).
describe("resolveOrderItemVariantLabel", () => {
  it("prefers the purchase-time snapshot over the live variant", () => {
    expect(resolveOrderItemVariantLabel("M / Siyah", "L", "Beyaz")).toBe("M / Siyah");
  });

  it("falls back to the live variant for items created before the snapshot column", () => {
    expect(resolveOrderItemVariantLabel(null, "L", "Beyaz")).toBe("L / Beyaz");
    expect(resolveOrderItemVariantLabel("  ", "L", null)).toBe("L");
  });

  it("returns null when neither exists", () => {
    expect(resolveOrderItemVariantLabel(null, null, " ")).toBeNull();
  });
});
