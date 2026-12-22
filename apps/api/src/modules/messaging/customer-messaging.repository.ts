import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { customers, customerVendorMessages, orderItems, orders, vendors } from "../../db/schema/index";
import { createNotification } from "../notifications/notifications.repository";
import { createCustomerNotification } from "../notifications/customer-notifications.repository";

// vendor/messages.php "Müşteri Mesajları" sekmesinin karşılığı -
// messaging.repository.ts'deki admin<->satıcı desenin aynısı, tek fark
// thread anahtarının (vendorId, customerId) çifti olması.

// bkz. satıcı denetimi I6: satıcı konuşmayı sildiğinde yalnız KENDİ
// görünümünden gizlenir (hidden_for_vendor); müşterinin kopyası kalır.
// Satıcı tarafındaki tüm okumalar (liste, konuşma, okunmamış sayısı) gizli
// satırları atlar. Müşteri sonra yeniden yazarsa yeni mesajlar görünür.
const visibleToVendor = eq(customerVendorMessages.hiddenForVendor, false);

export async function listConversationsForVendor(vendorId: number) {
  return db
    .select({
      customerId: customerVendorMessages.customerId,
      customerName: customers.fullName,
      // COUNT(*) Postgres'ten bigint (metin) gelir: sayıya çevrilmezse istemci
      // toplarken "0" + "12" = "012" birleştirir.
      unreadCount: sql<number>`COUNT(*) FILTER (WHERE ${customerVendorMessages.sender} = 'customer' AND ${customerVendorMessages.isRead} = false)`.mapWith(Number),
      lastMessage: sql<string>`(array_agg(${customerVendorMessages.message} ORDER BY ${customerVendorMessages.createdAt} DESC))[1]`,
      lastMessageAt: sql<string>`MAX(${customerVendorMessages.createdAt})`,
    })
    .from(customerVendorMessages)
    .innerJoin(customers, eq(customerVendorMessages.customerId, customers.id))
    .where(and(eq(customerVendorMessages.vendorId, vendorId), visibleToVendor))
    .groupBy(customerVendorMessages.customerId, customers.fullName)
    .orderBy(desc(sql`MAX(${customerVendorMessages.createdAt})`));
}

export async function listConversationsForCustomer(customerId: number) {
  return db
    .select({
      vendorId: customerVendorMessages.vendorId,
      vendorStoreName: vendors.storeName,
      vendorStoreSlug: vendors.storeSlug,
      vendorLogo: vendors.logo,
      unreadCount: sql<number>`COUNT(*) FILTER (WHERE ${customerVendorMessages.sender} = 'vendor' AND ${customerVendorMessages.isRead} = false)`.mapWith(Number),
      lastMessage: sql<string>`(array_agg(${customerVendorMessages.message} ORDER BY ${customerVendorMessages.createdAt} DESC))[1]`,
      lastMessageAt: sql<string>`MAX(${customerVendorMessages.createdAt})`,
    })
    .from(customerVendorMessages)
    .innerJoin(vendors, eq(customerVendorMessages.vendorId, vendors.id))
    .where(eq(customerVendorMessages.customerId, customerId))
    .groupBy(customerVendorMessages.vendorId, vendors.storeName, vendors.storeSlug, vendors.logo)
    .orderBy(desc(sql`MAX(${customerVendorMessages.createdAt})`));
}

// viewer="vendor": satıcının gizlediği satırlar dönmez.
export async function listThread(vendorId: number, customerId: number, viewer: "vendor" | "customer") {
  return db
    .select()
    .from(customerVendorMessages)
    .where(and(
      eq(customerVendorMessages.vendorId, vendorId),
      eq(customerVendorMessages.customerId, customerId),
      viewer === "vendor" ? visibleToVendor : undefined,
    ))
    .orderBy(asc(customerVendorMessages.createdAt));
}

// Yalnız mesajı yazar. Bildirimler (notifyVendorOfCustomerMessage /
// notifyCustomerOfVendorMessage) çağıran route'ta en-iyi-çaba yürür: mesaj
// commit edildikten sonra bildirim hatası isteği 500'e çevirmemeli (aksi
// halde müşteri/satıcı tekrar gönderip çift mesaj yazıyordu).
export async function sendMessage(vendorId: number, customerId: number, sender: "customer" | "vendor", message: string) {
  const [row] = await db.insert(customerVendorMessages).values({ vendorId, customerId, sender, message }).returning();
  return row!;
}

// Bildirim linkleri doğrudan ilgili sekme/konuşmayı açar.
export function vendorCustomerThreadLink(customerId: number): string {
  return `/satici/panel/mesajlar?tab=customers&customer=${customerId}`;
}

export function customerVendorThreadLink(vendorId: number): string {
  return `/hesabim/mesajlarim?vendorId=${vendorId}`;
}

export async function notifyVendorOfCustomerMessage(vendorId: number, customerId: number, message: string) {
  await createNotification(vendorId, "customer_message", "Müşteriden Yeni Mesaj", message.slice(0, 120), vendorCustomerThreadLink(customerId));
}

// bkz. satıcı denetimi: satıcı yanıt verdiğinde müşteri haberdar olmuyordu.
export async function notifyCustomerOfVendorMessage(vendorId: number, customerId: number, message: string) {
  const [vendor] = await db.select({ storeName: vendors.storeName }).from(vendors).where(eq(vendors.id, vendorId)).limit(1);
  const preview = message.slice(0, 120);
  await createCustomerNotification(
    customerId,
    "vendor_message",
    "Satıcıdan Yeni Mesaj",
    vendor?.storeName ? `${vendor.storeName}: ${preview}` : preview,
    customerVendorThreadLink(vendorId),
  );
}

// bkz. satıcı denetimi I6: satıcı herhangi bir müşteri id'sine mesaj
// atabiliyordu. Satıcı yalnız (a) zaten konuşması olan (gizlenmiş olsa da)
// ya da (b) kendisinden ödenmiş sipariş vermiş bir müşteriye yazabilir.
export interface VendorCustomerRelationship {
  hasThread: boolean;
  hasPaidOrder: boolean;
}

export async function findVendorCustomerRelationship(vendorId: number, customerId: number): Promise<VendorCustomerRelationship> {
  const [thread] = await db
    .select({ id: customerVendorMessages.id })
    .from(customerVendorMessages)
    .where(and(eq(customerVendorMessages.vendorId, vendorId), eq(customerVendorMessages.customerId, customerId)))
    .limit(1);
  if (thread) return { hasThread: true, hasPaidOrder: false };
  const [order] = await db
    .select({ id: orderItems.id })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(eq(orderItems.vendorId, vendorId), eq(orders.customerId, customerId), eq(orders.paymentStatus, "paid")))
    .limit(1);
  return { hasThread: false, hasPaidOrder: Boolean(order) };
}

// SAF karar (birim testi: customer-messaging.rules.test.ts):
//   - "allowed": yazabilir,
//   - "suspended_new_thread": askıdaki satıcı yalnız MEVCUT konuşmayı yanıtlayabilir,
//   - "not_found": ilişki yok (müşterinin varlığı sızdırılmaz, 404).
export type VendorMessageDecision = "allowed" | "suspended_new_thread" | "not_found";

export function decideVendorMessage(relationship: VendorCustomerRelationship, suspended: boolean): VendorMessageDecision {
  if (relationship.hasThread) return "allowed";
  if (!relationship.hasPaidOrder) return "not_found";
  return suspended ? "suspended_new_thread" : "allowed";
}

export async function markThreadRead(vendorId: number, customerId: number, readerSender: "customer" | "vendor") {
  const otherSender = readerSender === "customer" ? "vendor" : "customer";
  await db
    .update(customerVendorMessages)
    .set({ isRead: true })
    .where(
      and(
        eq(customerVendorMessages.vendorId, vendorId),
        eq(customerVendorMessages.customerId, customerId),
        eq(customerVendorMessages.sender, otherSender),
        ne(customerVendorMessages.isRead, true),
      ),
    );
}

// bkz. kullanıcı isteği: "buradaki mesajlar silinebilsin" -
// hesabım/mesajlarım sayfasında bir satıcıyla olan tüm konuşma silinebilir
// (tek tek mesaj değil - vendor tarafında hâlâ görünür kalması karışıklık
// yaratmasın diye iki yönlü, konuşmanın tamamı kaldırılır). Yalnız MÜŞTERİ
// tarafı kullanır; satıcı tarafı hideConversationForVendor'dır.
export async function deleteConversation(vendorId: number, customerId: number) {
  await db.delete(customerVendorMessages).where(and(eq(customerVendorMessages.vendorId, vendorId), eq(customerVendorMessages.customerId, customerId)));
}

// bkz. satıcı denetimi I6: satıcının "sil"i müşterinin kopyasını yok
// etmez; konuşma yalnız satıcının görünümünden gizlenir.
export async function hideConversationForVendor(vendorId: number, customerId: number) {
  await db
    .update(customerVendorMessages)
    .set({ hiddenForVendor: true })
    .where(and(
      eq(customerVendorMessages.vendorId, vendorId),
      eq(customerVendorMessages.customerId, customerId),
      visibleToVendor,
    ));
}

export async function countUnreadCustomerMessagesForVendor(vendorId: number) {
  const [row] = await db
    .select({ count: sql<number>`COUNT(*)`.mapWith(Number) })
    .from(customerVendorMessages)
    .where(and(
      eq(customerVendorMessages.vendorId, vendorId),
      eq(customerVendorMessages.sender, "customer"),
      eq(customerVendorMessages.isRead, false),
      visibleToVendor,
    ));
  return Number(row?.count ?? 0);
}
