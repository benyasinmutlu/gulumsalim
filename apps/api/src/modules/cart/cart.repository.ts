import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { productImages, products, productVariants, vendors } from "../../db/schema/index";

function selectProductsForCart(productIds: number[]) {
  return db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      basePrice: products.basePrice,
      packageUnits: products.packageUnits,
      status: products.status,
      vendorId: products.vendorId,
      categoryId: products.categoryId,
      storeName: vendors.storeName,
      storeSlug: vendors.storeSlug,
      compareAtPrice: products.compareAtPrice,
      vendorStatus: vendors.status,
      freeShipping: products.freeShipping,
      stock: products.stock,
      // bkz. satın alma denetimi PF-5: varyantlı bir ürün varyantsız satırla
      // (basePrice + bayat ürün stoğu) satın alınamasın.
      hasVariants: sql<boolean>`exists (select 1 from ${productVariants} where ${productVariants.productId} = ${products.id})`,
    })
    .from(products)
    .innerJoin(vendors, eq(products.vendorId, vendors.id))
    .where(inArray(products.id, productIds));
}

type CartProductRow = Omit<Awaited<ReturnType<typeof selectProductsForCart>>[number], "hasVariants" | "packageUnits" | "storeSlug" | "compareAtPrice"> & {
  storeSlug?: string; compareAtPrice?: string | null;
  packageUnits?: number;
  // Eski test fikstürleri/çağıranlar için opsiyonel; yoksa "varyant yok" sayılır.
  hasVariants?: boolean;
};

export async function fetchProductsForCart(productIds: number[]): Promise<CartProductRow[]> {
  if (productIds.length === 0) return [];
  return selectProductsForCart(productIds);
}

export async function fetchVariantsForCart(variantIds: number[]) {
  if (variantIds.length === 0) return [];
  return db
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      priceOverride: productVariants.priceOverride,
      stock: productVariants.stock,
      size: productVariants.size,
      color: productVariants.color,
    })
    .from(productVariants)
    .where(inArray(productVariants.id, variantIds));
}

export async function fetchPrimaryImages(productIds: number[]) {
  if (productIds.length === 0) return [];
  return db
    .select({ productId: productImages.productId, url: productImages.url })
    .from(productImages)
    .where(and(inArray(productImages.productId, productIds), eq(productImages.isPrimary, true)));
}
