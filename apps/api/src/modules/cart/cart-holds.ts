import type { Redis } from "ioredis";
import { findOwnPendingLineKeys, type OwnPendingSession } from "../orders/own-pending-orders";
import { hydrateCart, lineKey } from "./cart.service";
import type { CartLine } from "./cart.types";

// bkz. satın alma denetimi PF-3: sepet hydrate edilip session'a geri
// yazılırken (hayalet satır temizliği), kendi açık bekleyen siparişimizin
// rezerve ettiği satır SİLİNMEZ. Ek sorgu yalnız bir satır düştüğünde
// çalışır (her sepet görüntülemesinde değil); sorgu hata verirse eski
// davranışa (satırı düşür) dönülür.
export async function hydrateCartKeepingOwnHolds(
  redis: Pick<Redis, "zrange">,
  session: OwnPendingSession,
  cart: CartLine[],
  onLookupError?: (err: unknown) => void,
) {
  const hydrated = await hydrateCart(cart);
  if (hydrated.validCart.length === cart.length) return hydrated;
  let held: Set<string>;
  try {
    held = await findOwnPendingLineKeys(redis, session);
  } catch (err) {
    onLookupError?.(err);
    return hydrated;
  }
  if (!cart.some((line) => held.has(lineKey(line)))) return hydrated;
  return hydrateCart(cart, { preserveLineKeys: held });
}
