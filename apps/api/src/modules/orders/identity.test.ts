import { describe, expect, it } from "vitest";
import { checkoutSchema, contractPreviewSchema } from "./checkout.schemas";
import { identityError } from "../../lib/turkish-id";
describe("Kimlik kontrolü", () => {
  it("önizleme şeması kimlik bilgisi toplamaz", () => {
    expect(contractPreviewSchema.shape).not.toHaveProperty("identityNumber");
  });
  const schema = checkoutSchema;
  {
    it("iki kontrol basamağını doğrular ve eksik alanlarda Türkçe uyarır", () => {
      const field = schema.shape.identityNumber;
      for(const input of [undefined,null,"","01234567890","10000000145","10000000147","10000000156","abc"]) {
        const result=field.safeParse(input);
        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.message).toBe(identityError);
      }
      expect(field.safeParse("10000000146").success).toBe(true);
    });
  }
});
