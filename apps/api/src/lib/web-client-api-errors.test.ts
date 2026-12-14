import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

// bkz. mağaza UI denetimi VU-14: web istemcisi (apps/web/src/lib/client-api.ts)
// API'nin Zod `details`'ini ve hatanın ait olduğu alanı ClientApiError'da
// korur. Web paketinde test koşucusu olmadığı için burada doğrulanır; yol
// çalışma anında çözülür ki api tsc'si (rootDir: src) web dosyasını almasın.
interface ClientApiErrorShape extends Error {
  status: number;
  code?: string;
  details?: unknown;
  field?: string;
}
interface WebClientApiModule {
  firstValidationError(details: unknown): { field?: string; message: string } | null;
  mutateJson<T>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown): Promise<T>;
  fetchJson<T>(path: string): Promise<T>;
  ClientApiError: new (...args: never[]) => ClientApiErrorShape;
}
const WEB_CLIENT_API = fileURLToPath(new URL("../../../web/src/lib/client-api.ts", import.meta.url));
async function loadClientApi(): Promise<WebClientApiModule> {
  return (await import(/* @vite-ignore */ WEB_CLIENT_API)) as WebClientApiModule;
}

function jsonResponse(status: number, body: unknown) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web ClientApiError validation details", () => {
  it("returns the first field error together with its field name", async () => {
    const { firstValidationError } = await loadClientApi();
    expect(
      firstValidationError({ formErrors: [], fieldErrors: { storeName: ["Too small: expected string to have >=2 characters"] } }),
    ).toEqual({ field: "storeName", message: "Too small: expected string to have >=2 characters" });
  });

  it("falls back to an object-level refine message, then to nothing", async () => {
    const { firstValidationError } = await loadClientApi();
    expect(firstValidationError({ formErrors: ["Şifreler eşleşmiyor"], fieldErrors: {} })).toEqual({ message: "Şifreler eşleşmiyor" });
    expect(firstValidationError({ formErrors: [], fieldErrors: { a: [] } })).toBeNull();
    expect(firstValidationError(undefined)).toBeNull();
  });

  it("keeps details and field on errors thrown by mutateJson and fetchJson", async () => {
    const details = { formErrors: [], fieldErrors: { storeSlug: ["Invalid string: must match pattern /^[a-z0-9-]+$/"] } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "t" }))
      .mockResolvedValueOnce(jsonResponse(400, { error: { message: "Geçersiz istek", details } }))
      .mockResolvedValueOnce(jsonResponse(404, { error: { message: "Bulunamadı", code: "not_found" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { mutateJson, fetchJson, ClientApiError } = await loadClientApi();

    const mutateError = await mutateJson("/vendor/auth/me", "PATCH", { storeSlug: "X" }).catch((err: unknown) => err);
    expect(mutateError).toBeInstanceOf(ClientApiError);
    expect(mutateError).toMatchObject({
      status: 400,
      message: "Invalid string: must match pattern /^[a-z0-9-]+$/",
      field: "storeSlug",
      details,
    });

    const fetchError = await fetchJson("/vendors/yok").catch((err: unknown) => err);
    expect(fetchError).toMatchObject({ status: 404, message: "Bulunamadı", code: "not_found", field: undefined });
  });
});
