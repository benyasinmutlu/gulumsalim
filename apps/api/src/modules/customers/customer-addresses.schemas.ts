import { z } from "zod";
import { shippingAddressSchema } from "../orders/checkout.schemas";

// bkz. satın alma denetimi PF-16: kayıtlı adresler ödeme formunu ön-doldurur;
// checkout ile AYNI sınırlar ve telefon doğrulaması kullanılır (aksi halde
// kayıtlı adresle ödeme sunucuda reddedilirdi).
export const addressBodySchema = shippingAddressSchema.extend({
  title: z.string().trim().max(42).optional(),
  isDefault: z.boolean().optional(),
});

export const addressIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});
