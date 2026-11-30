import { describe, expect, it } from "vitest";
import { renderDistanceSalesContract, type ContractVendorBlock } from "./contract-template";
import { absolutizeContractLinks, buyerContractCopy, deriveBuyerCopyFromSnapshot, HIDDEN_SELLER_ADDRESS_TEXT } from "./contract-copy";
import { contractCopyEmailBody } from "./checkout.service";

function contract(blocks: ContractVendorBlock[]) {
  return renderDistanceSalesContract({
    buyer: { fullName: "Ayşe Alıcı", phone: "05551112233", email: "ayse@example.com", city: "İstanbul", district: "Kadıköy", addressLine: "Moda Cd. 1" },
    vendorBlocks: blocks,
    subtotal: "100.00",
    shippingFee: "0.00",
    total: "100.00",
    orderNumber: "GS1",
    date: new Date("2026-11-30T10:00:00Z"),
  });
}

const individual: ContractVendorBlock = {
  vendorId: 1, legalName: "Zeynep Satıcı", storeName: "zeynep", taxId: "10000000146",
  legalAddress: "Gizli Sk. No:3 Daire 5, Üsküdar / İstanbul",
  items: [{ productNameSnapshot: "Şal", unitPrice: "100.00", quantity: 1, total: "100.00" }], lineTotal: "100.00",
};
const business: ContractVendorBlock = { ...individual, vendorId: 2, legalName: "Örnek Tekstil A.Ş.", storeName: "Örnek", taxId: "1234567890", legalAddress: "Sanayi Cd. 10, Bağcılar / İstanbul" };

describe("buyer contract copy (PF-8)", () => {
  it("prefers the stored buyer copy", () => {
    expect(buyerContractCopy({ contractBuyerCopy: "<p>kopya</p>", contractSnapshot: "<p>tam</p>" })).toBe("<p>kopya</p>");
    expect(buyerContractCopy({ contractBuyerCopy: null, contractSnapshot: null })).toBeNull();
  });

  it("derives a masked copy from a legacy full snapshot: individual TCKN masked, home address hidden", () => {
    const copy = deriveBuyerCopyFromSnapshot(contract([individual, business]));
    expect(copy).not.toContain("10000000146");
    expect(copy).toContain("100******46");
    expect(copy).not.toContain("Gizli Sk. No:3");
    expect(copy).toContain(HIDDEN_SELLER_ADDRESS_TEXT);
    // Kurumsal satıcının VKN'si ve adresi ile alıcının kendi bilgileri kalır.
    expect(copy).toContain("1234567890");
    expect(copy).toContain("Sanayi Cd. 10");
    expect(copy).toContain("Moda Cd. 1");
  });

  it("makes policy links absolute for e-mail and wraps the copy in the e-mail body", () => {
    const html = absolutizeContractLinks(`<a href="/iade-sartlari">x</a>`, "https://gulumsalim.com/");
    expect(html).toBe(`<a href="https://gulumsalim.com/iade-sartlari">x</a>`);
    const body = contractCopyEmailBody(contract([business]), "GS1", "https://gulumsalim.com/hesabim/siparisler/GS1/sozlesme");
    expect(body).toContain("MESAFELİ SATIŞ SÖZLEŞMESİ");
    expect(body).toContain("Lütfen bu e-postayı saklayın");
    expect(body).toContain("Sözleşmeyi Görüntüle");
    expect(body).not.toContain(`href="/`);
  });
});
