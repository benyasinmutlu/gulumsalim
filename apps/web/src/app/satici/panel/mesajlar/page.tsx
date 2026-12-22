import MessagesTabs, { type MessagesTab } from "./messages-tabs";

// Bildirim linkleri doğrudan doğru sekmeyi/konuşmayı açar:
// /satici/panel/mesajlar?tab=admin, ?tab=customers&customer=<müşteri id>.
// Aynı sayfadayken başka bir bildirime tıklanınca bileşen yeniden kurulsun
// diye key parametrelere bağlıdır.
export default async function VendorMessagesPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; customer?: string }>;
}) {
  const { tab, customer } = await searchParams;
  const initialTab: MessagesTab | null = tab === "admin" || tab === "customers" ? tab : null;
  const customerId = Number(customer);
  const initialCustomerId = Number.isInteger(customerId) && customerId > 0 ? customerId : null;
  return (
    <MessagesTabs key={`${initialTab ?? "auto"}-${initialCustomerId ?? ""}`} initialTab={initialTab} initialCustomerId={initialCustomerId} />
  );
}
