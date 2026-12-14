import type { ProductCondition } from "@/lib/types";

export interface ListingDraft {
  step: number;
  name: string;
  slug: string;
  categoryId: number | "";
  condition: ProductCondition | "";
  brand: string;
  description: string;
  basePrice: string;
  compareAtPrice: string;
  facts: Record<string, string>;
  files: File[];
  video: File | null;
  hasDefect: boolean;
  defectDescription: string;
  defectFile: File | null;
  dimensions: [string, string, string, string];
}

function draftStore<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("gulumsalim-listing-drafts", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("drafts");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("drafts", mode);
      const request = operation(transaction.objectStore("drafts"));
      transaction.oncomplete = () => { db.close(); resolve(request.result); };
      transaction.onabort = () => { db.close(); reject(transaction.error ?? request.error); };
    };
  });
}

export function readListingDraft(vendorId: number): Promise<ListingDraft | undefined> {
  return draftStore("readonly", (store) => store.get(vendorId));
}

export function saveListingDraft(vendorId: number, draft: ListingDraft) {
  return draftStore("readwrite", (store) => store.put(draft, vendorId));
}

export function clearListingDraft(vendorId: number) {
  return draftStore("readwrite", (store) => store.delete(vendorId));
}
