import { and, count, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { billingProfiles, customers, customerAddresses } from "../../db/schema/index";

// Müşteri başına kayıtlı adres / fatura profili sayısında bir tavan yoktu;
// tek bir hesap sınırsız satır yazıp tabloyu ve ödeme sayfasındaki
// listeleri şişirebiliyordu. Tavan yalnız YENİ satıra uygulanır - mevcut
// bir satırın güncellenmesi (fatura profilinde aynı başlık) serbesttir.
export const MAX_ADDRESSES_PER_CUSTOMER = 20;
export const MAX_BILLING_PROFILES_PER_CUSTOMER = 10;

export class CustomerRecordLimitError extends Error {}

type BillingProfileInput = Pick<typeof billingProfiles.$inferInsert, "title" | "details" | "isDefault">;

interface AddressInput {
  fullName: string;
  phone: string;
  city: string;
  district: string;
  addressLine: string;
  zipCode?: string;
  isDefault?: boolean;
}

export async function listAddressesByCustomer(customerId: number) {
  return db
    .select()
    .from(customerAddresses)
    .where(eq(customerAddresses.customerId, customerId))
    .orderBy(customerAddresses.isDefault, customerAddresses.createdAt);
}

// isDefault=true seçildiğinde diğer adreslerin default bayrağı aynı
// transaction içinde temizlenir - aynı anda birden fazla varsayılan adres
// asla oluşamaz.
export async function createAddress(customerId: number, input: AddressInput) {
  return db.transaction(async (tx) => {
    await tx.select({id:customers.id}).from(customers).where(eq(customers.id, customerId)).for("update");
    // Müşteri satırı kilitli olduğu için eşzamanlı iki istek sayımı birlikte atlayamaz.
    const [existing] = await tx.select({ total: count() }).from(customerAddresses).where(eq(customerAddresses.customerId, customerId));
    if ((existing?.total ?? 0) >= MAX_ADDRESSES_PER_CUSTOMER) {
      throw new CustomerRecordLimitError(`En fazla ${MAX_ADDRESSES_PER_CUSTOMER} adres kaydedebilirsiniz. Yeni adres eklemek için önce kullanmadığınız bir adresi silin.`);
    }
    if (input.isDefault) {
      await tx.update(customerAddresses).set({ isDefault: false }).where(eq(customerAddresses.customerId, customerId));
    }
    const [row] = await tx
      .insert(customerAddresses)
      .values({ customerId, ...input })
      .returning();
    return row;
  });
}

// Aynı başlıkla kaydedilen profil mevcut satırı günceller (unique
// customer_id+title); yeni başlık ise tavana takılabilir.
export async function upsertBillingProfile(customerId: number, input: BillingProfileInput) {
  return db.transaction(async (tx) => {
    await tx.select({id:customers.id}).from(customers).where(eq(customers.id, customerId)).for("update");
    const existing = await tx.select({ title: billingProfiles.title }).from(billingProfiles).where(eq(billingProfiles.customerId, customerId));
    if (!existing.some((row) => row.title === input.title) && existing.length >= MAX_BILLING_PROFILES_PER_CUSTOMER) {
      throw new CustomerRecordLimitError(`En fazla ${MAX_BILLING_PROFILES_PER_CUSTOMER} fatura bilgisi kaydedebilirsiniz. Yeni bir tane eklemek için önce kullanmadığınızı silin.`);
    }
    if (input.isDefault) await tx.update(billingProfiles).set({ isDefault: false }).where(eq(billingProfiles.customerId, customerId));
    const [row] = await tx.insert(billingProfiles).values({ ...input, customerId })
      .onConflictDoUpdate({ target: [billingProfiles.customerId, billingProfiles.title], set: input }).returning();
    return row;
  });
}

export async function updateAddress(customerId: number, addressId: number, input: AddressInput) {
  return db.transaction(async (tx) => {
    await tx.select({id:customers.id}).from(customers).where(eq(customers.id, customerId)).for("update");
    const [owned] = await tx.select({id: customerAddresses.id}).from(customerAddresses)
      .where(and(eq(customerAddresses.customerId,customerId),eq(customerAddresses.id,addressId))).for("update");
    if (!owned) return null;
    if (input.isDefault) await tx.update(customerAddresses).set({ isDefault: false }).where(eq(customerAddresses.customerId, customerId));
    const [row] = await tx
      .update(customerAddresses)
      .set(input)
      .where(and(eq(customerAddresses.id, addressId), eq(customerAddresses.customerId, customerId)))
      .returning();
    return row ?? null;
  });
}

export async function deleteAddress(customerId: number, addressId: number) {
  const rows = await db
    .delete(customerAddresses)
    .where(and(eq(customerAddresses.id, addressId), eq(customerAddresses.customerId, customerId)))
    .returning();
  return rows.length > 0;
}
