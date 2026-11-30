import { describe, expect, it } from "vitest";
import { addBusinessHours, isBusinessDate, lateShipmentDeadline } from "./business-hours";
import { isTurkishPublicHoliday } from "./turkish-holidays";

// Yardımcı: İstanbul yerel saatini UTC Date'e çevir (UTC+3).
const ist = (iso: string) => new Date(`${iso}+03:00`);

describe("business hours (Europe/Istanbul, weekends and TR holidays excluded)", () => {
  it("48 business hours from a Monday 10:00 ends Wednesday 10:00", () => {
    expect(lateShipmentDeadline(ist("2026-12-07T10:00:00"))).toEqual(ist("2026-12-09T10:00:00"));
  });

  it("skips the weekend: Thursday 15:00 + 48h ends Monday 15:00", () => {
    expect(lateShipmentDeadline(ist("2026-12-03T15:00:00"))).toEqual(ist("2026-12-07T15:00:00"));
  });

  it("an order paid on Saturday starts counting Monday 00:00", () => {
    expect(lateShipmentDeadline(ist("2026-12-05T13:00:00"))).toEqual(ist("2026-12-09T00:00:00"));
  });

  it("skips public holidays including arife: paid Tue 27 Oct 2026 12:00 → Mon 2 Nov 12:00", () => {
    // 27 Ekim Salı iş günü (12 saat kalır), 28 arife + 29 bayram tatil,
    // 30 Ekim Cuma 24 saat, 31 Cmt/1 Paz hafta sonu, 2 Kasım Pzt 12 saat.
    expect(lateShipmentDeadline(ist("2026-10-27T12:00:00"))).toEqual(ist("2026-11-02T12:00:00"));
  });

  it("skips religious holidays (Kurban Bayramı 2026)", () => {
    // 25 Mayıs Pzt 09:00 → 25'te 15 saat, 26-30 tatil, 31 Pazar, 1 Haziran Pzt 24, 2 Haziran Salı 9 saat
    expect(lateShipmentDeadline(ist("2026-05-25T09:00:00"))).toEqual(ist("2026-06-02T09:00:00"));
  });

  it("knows the holiday list", () => {
    expect(isTurkishPublicHoliday("2026-10-29")).toBe(true);
    expect(isTurkishPublicHoliday("2027-01-01")).toBe(true);
    expect(isTurkishPublicHoliday("2026-03-20")).toBe(true);
    expect(isTurkishPublicHoliday("2026-12-08")).toBe(false);
    expect(isBusinessDate(ist("2026-12-05T12:00:00"))).toBe(false); // Cumartesi
    expect(isBusinessDate(ist("2026-12-08T12:00:00"))).toBe(true);
  });

  it("zero hours returns the start on a business day", () => {
    const start = ist("2026-12-08T12:00:00");
    expect(addBusinessHours(start, 0)).toEqual(start);
  });
});
