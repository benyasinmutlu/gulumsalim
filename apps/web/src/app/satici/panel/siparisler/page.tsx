import OrdersTable from "./orders-table";
import { parseVendorOrderFilter } from "./order-filters";

// ?status=open (panel "Gönderim bekleyen siparişler": beklemede + hazırlanıyor),
// ?status=refund_requests (iade talebi bildirimi), ?status=delivered vb. tüm
// liste filtreleri; bilinmeyen değer "Tümü" açılır. ?q= arama kutusunu doldurur.
export default async function VendorOrdersPage({ searchParams }: { searchParams: Promise<{ status?: string; q?: string }> }) {
  const { status, q } = await searchParams;
  const initialFilter = parseVendorOrderFilter(status);
  const initialSearch = q?.slice(0, 100) ?? "";
  return <OrdersTable key={`${initialFilter}:${initialSearch}`} initialFilter={initialFilter} initialSearch={initialSearch} />;
}
