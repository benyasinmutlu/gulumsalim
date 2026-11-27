import { describe, expect, it } from "vitest";
import { maskPersonName, toTitleCaseTr } from "./name-case";

// bkz. mağaza denetimi VB-11.
describe("maskPersonName", () => {
  it("keeps the first name and the surname initial", () => {
    expect(maskPersonName("Ayşe Yılmaz")).toBe("Ayşe Y.");
    expect(maskPersonName("  Ayşe   Nur  Yılmaz ")).toBe("Ayşe Y.");
    expect(maskPersonName("ali ıšık")).toBe("ali I.");
    expect(maskPersonName("Zeynep İnce")).toBe("Zeynep İ.");
  });

  it("handles single-word and empty names", () => {
    expect(maskPersonName("Ayşe")).toBe("Ayşe");
    expect(maskPersonName("")).toBe("");
    expect(maskPersonName(null)).toBe("");
  });
});

describe("toTitleCaseTr", () => {
  it("title-cases a fully lowercase Turkish name", () => {
    expect(toTitleCaseTr("zeynep sümengen")).toBe("Zeynep Sümengen");
  });

  it("handles the Turkish dotted/dotless I pair correctly", () => {
    expect(toTitleCaseTr("ışık İLKER")).toBe("Işık İlker");
  });

  it("preserves multiple internal spaces", () => {
    expect(toTitleCaseTr("ali  veli")).toBe("Ali  Veli");
  });

  it("leaves an already title-cased name unchanged", () => {
    expect(toTitleCaseTr("Ahmet Yılmaz")).toBe("Ahmet Yılmaz");
  });
});
