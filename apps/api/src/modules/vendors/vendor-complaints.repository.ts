import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { customers, vendorComplaints, vendors } from "../../db/schema/index";

// bkz. mağaza denetimi VB-18: tek bir müşteri hesabı bir rakip mağaza
// hakkında sınırsız şikayet açıp admin kuyruğunu doldurabiliyordu. Aynı
// (müşteri, mağaza) çifti için aynı anda en fazla bir açık ("pending")
// şikayet olabilir. Şema değişikliği (kısmi benzersiz indeks) yerine
// transaction'a özel advisory lock ile kontrol+ekleme sıraya sokulur.
export class DuplicateOpenComplaintError extends Error {}

export async function insertVendorComplaint(data: { vendorId: number; customerId: number; reason: string; message: string }) {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`vendor-complaint:${data.customerId}:${data.vendorId}`}, 0))`,
    );
    const [open] = await tx
      .select({ id: vendorComplaints.id })
      .from(vendorComplaints)
      .where(and(
        eq(vendorComplaints.vendorId, data.vendorId),
        eq(vendorComplaints.customerId, data.customerId),
        eq(vendorComplaints.status, "pending"),
      ))
      .limit(1);
    if (open) throw new DuplicateOpenComplaintError();
    const [row] = await tx.insert(vendorComplaints).values(data).returning();
    if (!row) throw new Error("Şikayet kaydedilemedi");
    return row;
  });
}

export async function listAllComplaints() {
  return db
    .select({
      id: vendorComplaints.id,
      vendorId: vendorComplaints.vendorId,
      vendorStoreName: vendors.storeName,
      customerName: customers.fullName,
      reason: vendorComplaints.reason,
      message: vendorComplaints.message,
      status: vendorComplaints.status,
      adminNote: vendorComplaints.adminNote,
      createdAt: vendorComplaints.createdAt,
    })
    .from(vendorComplaints)
    .innerJoin(vendors, eq(vendorComplaints.vendorId, vendors.id))
    .innerJoin(customers, eq(vendorComplaints.customerId, customers.id))
    .orderBy(desc(vendorComplaints.createdAt));
}

export async function updateComplaintStatus(id: number, status: "reviewed" | "dismissed", adminNote?: string) {
  const [row] = await db
    .update(vendorComplaints)
    .set({ status, adminNote: adminNote ?? null })
    .where(eq(vendorComplaints.id, id))
    .returning({ id: vendorComplaints.id });
  return row ?? null;
}

export async function countPendingComplaints() {
  const rows = await db.select({ id: vendorComplaints.id }).from(vendorComplaints).where(eq(vendorComplaints.status, "pending"));
  return rows.length;
}
