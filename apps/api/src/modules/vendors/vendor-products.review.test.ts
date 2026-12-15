import { describe, expect, it } from "vitest";
import {
  canonicalText,
  isPriceChangeBeyondLimit,
  moderatedChangeReasons,
  PRODUCT_RE_REVIEW_PENDING_MESSAGE,
  reReviewResponseFields,
  reReviewStatus,
  type ModeratedProductSnapshot,
} from "./vendor-products.review";

// bkz. vendor-products.review.ts - bireysel satıcıda değişiklik sonrası yeniden onay.
const approvedBag: ModeratedProductSnapshot = {
  status: "active",
  name: "Kahverengi deri çanta",
  slug: "kahverengi-deri-canta",
  brand: "Markasız",
  categoryId: 12,
  description: "Az kullanılmış, temiz.",
  attributes: { Renk: "Kahverengi", Materyal: "Deri" },
  condition: "very_good",
  isSecondHand: true,
  hasDefect: false,
  defectDescription: null,
  basePrice: "150.00",
  compareAtPrice: null,
};

describe("moderatedChangeReasons", () => {
  it("flags the counterfeit-rename abuse (name + brand + 10x price)", () => {
    expect(moderatedChangeReasons(approvedBag, { name: "Louis Vuitton Neverfull", brand: "Louis Vuitton", basePrice: 1500 })).toEqual([
      "name",
      "brand",
      "price",
    ]);
  });

  it.each([
    ["name", { name: "Siyah deri çanta" }],
    ["brand", { brand: "Gucci" }],
    ["category", { categoryId: 13 }],
    ["description", { description: "Orijinal, faturalı." }],
    ["attributes", { attributes: { Renk: "Siyah", Materyal: "Deri" } }],
    ["attributes", { attributes: { Renk: "Kahverengi" } }],
    ["condition", { condition: "new_with_tags" }],
    ["second_hand", { isSecondHand: false }],
    ["defect", { hasDefect: true, defectDescription: "Köşede çizik" }],
    ["slug", { slug: "orijinal-lv-canta" }],
  ] as const)("flags a %s change", (reason, patch) => {
    expect(moderatedChangeReasons(approvedBag, patch)).toEqual([reason]);
  });

  it("flags hiding a disclosed defect and editing its description", () => {
    const defective = { ...approvedBag, hasDefect: true, defectDescription: "Sapta yıpranma" };
    expect(moderatedChangeReasons(defective, { hasDefect: false })).toEqual(["defect"]);
    expect(moderatedChangeReasons(defective, { hasDefect: true, defectDescription: "Kusursuz" })).toEqual(["defect"]);
    expect(moderatedChangeReasons(defective, { hasDefect: true, defectDescription: "  sapta   YIPRANMA " })).toEqual([]);
  });

  it("ignores the unchanged fields the edit form re-sends on every save", () => {
    expect(
      moderatedChangeReasons(approvedBag, {
        name: "  kahverengi   DERİ çanta ",
        brand: "markasız",
        categoryId: 12,
        description: "Az kullanılmış,​ temiz.",
        attributes: { Materyal: "Deri", Renk: "Kahverengi" },
        condition: "very_good",
        isSecondHand: true,
        hasDefect: false,
        basePrice: 150,
        compareAtPrice: null,
      }),
    ).toEqual([]);
  });

  it("does not moderate stock, shipping or size-chart only edits (no moderated keys)", () => {
    expect(moderatedChangeReasons(approvedBag, {})).toEqual([]);
  });

  it("applies the 30% price limit in both directions, inclusive", () => {
    expect(moderatedChangeReasons(approvedBag, { basePrice: 195 })).toEqual([]); // +%30 tam
    expect(moderatedChangeReasons(approvedBag, { basePrice: 195.01 })).toEqual(["price"]);
    expect(moderatedChangeReasons(approvedBag, { basePrice: 105 })).toEqual([]); // -%30 tam
    expect(moderatedChangeReasons(approvedBag, { basePrice: 104.99 })).toEqual(["price"]);
    expect(moderatedChangeReasons(approvedBag, { basePrice: 160 })).toEqual([]);
  });

  it("moderates a strike-through price only when it moves more than 30% from the reviewed reference", () => {
    // Referans: eski fiyat yoksa mevcut satış fiyatı (150).
    expect(moderatedChangeReasons(approvedBag, { basePrice: 120, compareAtPrice: 150 })).toEqual([]);
    expect(moderatedChangeReasons(approvedBag, { compareAtPrice: 195 })).toEqual([]);
    expect(moderatedChangeReasons(approvedBag, { compareAtPrice: 750 })).toEqual(["compare_at_price"]);
    // Referans: mevcut eski fiyat (200).
    const discounted = { ...approvedBag, basePrice: "150.00", compareAtPrice: "200.00" };
    expect(moderatedChangeReasons(discounted, { compareAtPrice: 260 })).toEqual([]);
    expect(moderatedChangeReasons(discounted, { compareAtPrice: 260.01 })).toEqual(["compare_at_price"]);
    // İndirimi kaldırmak yeni bir iddia eklemez.
    expect(moderatedChangeReasons(discounted, { compareAtPrice: null })).toEqual([]);
  });
});

describe("isPriceChangeBeyondLimit", () => {
  it("compares in whole cents so float rounding does not move the boundary", () => {
    expect(isPriceChangeBeyondLimit("0.10", 0.13)).toBe(false);
    expect(isPriceChangeBeyondLimit("0.10", 0.14)).toBe(true);
    expect(isPriceChangeBeyondLimit("99.99", 129.98)).toBe(false);
    expect(isPriceChangeBeyondLimit("99.99", 129.99)).toBe(true);
  });
});

describe("reReviewStatus", () => {
  const reasons = ["name"] as const;

  it("sends an approved, live individual product back to pending", () => {
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "active", reasons })).toBe("pending");
  });

  it("leaves business sellers untouched", () => {
    expect(reReviewStatus({ vendorType: "business", currentStatus: "active", reasons })).toBeNull();
    expect(reReviewStatus({ vendorType: undefined, currentStatus: "active", reasons })).toBeNull();
  });

  it("does nothing without a moderated change", () => {
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "active", reasons: [] })).toBeNull();
  });

  it("treats an image reorder (no reasons) as live", () => {
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "active", reasons: [] })).toBeNull();
  });

  it("treats added, replaced or deleted media as moderated", () => {
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "active", reasons: ["images"] })).toBe("pending");
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "active", reasons: ["video"] })).toBe("pending");
  });

  it("keeps a seller-paused product hidden but closes the unreviewed reactivation path", () => {
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "inactive", reasons })).toBe("draft");
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "active", requestedStatus: "inactive", reasons })).toBe("draft");
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "active", requestedStatus: "draft", reasons })).toBe("draft");
    expect(reReviewStatus({ vendorType: "individual", currentStatus: "inactive", requestedStatus: "active", reasons })).toBe("pending");
  });

  it("does not touch products that are not live/approved", () => {
    for (const currentStatus of ["draft", "pending", "rejected"] as const) {
      expect(reReviewStatus({ vendorType: "individual", currentStatus, reasons })).toBeNull();
    }
  });
});

describe("reReviewResponseFields", () => {
  it("carries the seller-facing message only when re-review happened", () => {
    expect(reReviewResponseFields(null)).toEqual({ reReviewRequired: false });
    expect(reReviewResponseFields("pending")).toEqual({
      reReviewRequired: true,
      reReviewStatus: "pending",
      reReviewMessage: PRODUCT_RE_REVIEW_PENDING_MESSAGE,
    });
    expect(PRODUCT_RE_REVIEW_PENDING_MESSAGE).toBe("Ürününüz yapılan değişiklik nedeniyle yeniden onaya gönderildi.");
  });
});

describe("canonicalText", () => {
  it("normalizes case (tr-TR), whitespace and invisible characters", () => {
    expect(canonicalText("  İPEK​  Şal ")).toBe("ipek şal");
    expect(canonicalText(null)).toBe("");
  });
});
