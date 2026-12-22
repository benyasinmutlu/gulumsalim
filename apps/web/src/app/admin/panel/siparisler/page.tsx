import OrdersTable from "./orders-table";

// ?attention=ptt: PTT takibi takılan siparişler (admin rozetinden gelinir).
export default async function AdminOrdersPage({ searchParams }: { searchParams: Promise<{ attention?: string }> }) {
  const { attention } = await searchParams;
  return <OrdersTable initialFilter={attention === "ptt" ? "ptt_attention" : "Tümü"} />;
}
