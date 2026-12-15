import { z } from "zod";

const scopeEnum = z.enum(["all", "category", "vendor", "product"]);
const typeEnum = z.enum(["percent", "free_shipping"]);
const atMostTwoDecimals = (value: number) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8;

const campaignFieldSchemas = {
    name: z.string().trim().min(2).max(120),
    type: typeEnum,
    scope: scopeEnum,
    scopeId: z.coerce.number().int().positive().nullable().optional(),
    value: z.coerce.number().finite().min(0).max(100).refine(atMostTwoDecimals, "En fazla 2 ondalık basamak kullanılabilir"),
    minOrderAmount: z.coerce.number().finite().positive().max(99_999_999.99).refine(atMostTwoDecimals, "En fazla 2 ondalık basamak kullanılabilir").nullable().optional(),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    isActive: z.coerce.boolean(),
    // İndirimi kim karşılar. Admin açıkça seçmezse kapsama göre belirlenir
    // (bkz. defaultCampaignFundedBy).
    fundedBy: z.enum(["vendor", "platform"]),
};

type CampaignScope = z.infer<typeof scopeEnum>;

// İş kuralı: yalnız mağaza kampanyası (scope 'vendor', mağazayla anlaşmalı)
// satıcı finansmanlıdır; tüm site/kategori/ürün kampanyalarını admin aksini
// seçmedikçe platform karşılar. Web formu da aynı varsayılanı gösterir.
export function defaultCampaignFundedBy(scope: CampaignScope): "vendor" | "platform" {
  return scope === "vendor" ? "vendor" : "platform";
}

const campaignFields = z.object({
  ...campaignFieldSchemas,
  scope: campaignFieldSchemas.scope.default("all"),
  value: campaignFieldSchemas.value.default(0),
  isActive: campaignFieldSchemas.isActive.default(true),
  fundedBy: campaignFieldSchemas.fundedBy.optional(),
});

function validateCompleteCampaign(input: z.infer<typeof campaignFields>, ctx: z.RefinementCtx) {
    if (input.scope === "all" && input.scopeId != null) {
      ctx.addIssue({ code: "custom", message: "Tüm ürünler kapsamında hedef seçilemez", path: ["scopeId"] });
    }
    if (input.scope !== "all" && input.scopeId == null) {
      ctx.addIssue({ code: "custom", message: "Seçilen kapsam için hedef gerekli", path: ["scopeId"] });
    }
    if (input.type === "percent" && input.value <= 0) {
      ctx.addIssue({ code: "custom", message: "Yüzde kampanyada oran 0'dan büyük olmalı", path: ["value"] });
    }
    if (input.type === "free_shipping" && input.value !== 0) {
      ctx.addIssue({ code: "custom", message: "Ücretsiz kargo kampanyasında oran 0 olmalı", path: ["value"] });
    }
    if (input.startsAt && input.endsAt && input.endsAt <= input.startsAt) {
      ctx.addIssue({ code: "custom", message: "Bitiş başlangıçtan sonra olmalı", path: ["endsAt"] });
    }
}

export const campaignInputSchema = campaignFields
  .superRefine(validateCompleteCampaign)
  .transform((input) => ({ ...input, fundedBy: input.fundedBy ?? defaultCampaignFundedBy(input.scope) }));
export const createCampaignSchema = campaignInputSchema;
// Zod 4 preserves defaults through `.partial()`. Build the patch schema from
// the non-defaulted field definitions so omitted fields cannot silently reset
// an existing campaign during PATCH.
export const updateCampaignSchema = z.object(campaignFieldSchemas).partial().refine((input) => Object.keys(input).length > 0, {
  message: "En az bir alan güncellenmeli",
});
export const campaignIdParamsSchema = z.object({ id: z.coerce.number().int().positive() });
