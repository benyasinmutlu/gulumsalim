import OrdersTable from "./orders-table";

export default async function VendorOrdersPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  return <OrdersTable initialFilter={status === "processing" ? "processing" : "Tümü"} />;
}
