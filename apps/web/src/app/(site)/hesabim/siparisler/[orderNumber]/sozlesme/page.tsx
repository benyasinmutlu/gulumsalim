import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { apiFetchJson, ApiError } from "@/lib/api";

interface Props {
  params: Promise<{ orderNumber: string }>;
}

export const metadata: Metadata = {
  title: "Sözleşmem | Gülüm Şalım",
  robots: { index: false, follow: false },
};

interface ContractCopy {
  orderNumber: string;
  html: string;
}

async function getContract(orderNumber: string): Promise<ContractCopy | null> {
  try {
    return await apiFetchJson<ContractCopy>(`/orders/${encodeURIComponent(orderNumber)}/contract`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

// bkz. satın alma denetimi PF-8: siparişte onaylanan Mesafeli Satış Sözleşmesi
// ve Ön Bilgilendirme Formu'nun alıcı kopyası (sunucuda üretilmiş, kaçışlı HTML).
export default async function OrderContractPage({ params }: Props) {
  const { orderNumber } = await params;
  const contract = await getContract(orderNumber);
  if (!contract) notFound();
  return (
    <div className="form-card order-contract-copy">
      <p>
        <Link href={`/hesabim/siparisler/${encodeURIComponent(orderNumber)}`}>← Sipariş detayına dön</Link>
      </p>
      <div className="legal-content" dangerouslySetInnerHTML={{ __html: contract.html }} />
    </div>
  );
}
