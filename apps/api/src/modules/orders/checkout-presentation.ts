import { env } from "../../config/env";

// Never construct a checkout URL from a token or execute a previously stored script.
export function hostedUrl(page: unknown, token: unknown, api = env.IYZICO_BASE_URL) {
  if (typeof page !== "string" || typeof token !== "string" || !token.trim() || token !== token.trim()) return null;
  try {
    const origin = new URL(api).origin;
    const sandbox = origin === "https://sandbox-api.iyzipay.com" ||
      (env.NODE_ENV === "test" && new URL(api).hostname === "127.0.0.1");
    const allowed = sandbox ? "https://sandbox-cpp.iyzipay.com" :
      origin === "https://api.iyzipay.com" ? "https://cpp.iyzipay.com" : null;
    const url = new URL(page);
    const tokens = url.searchParams.getAll("token");
    if (url.origin !== allowed || url.username || url.password || url.hash ||
      tokens.length !== 1 || tokens[0] !== token) return null;
    return url.href;
  } catch { return null; }
}

export function readPresentation(raw: string, token: string | null) {
  try {
    return hostedUrl(JSON.parse(raw).paymentPageUrl, token);
  } catch { return null; }
}
