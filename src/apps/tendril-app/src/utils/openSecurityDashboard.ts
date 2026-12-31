import { securityDashboardLink } from "../api/securityDashboard";
import { notificationsStore } from "../state/notificationsStore";
import { describeBridgeError } from "../types/api";
import { openUrl } from "./opener";

/**
 * The Security button's one action: mint a fresh one-time token for the Strix viewer dashboard and
 * open it. `openUrl` forwards the loopback port itself (see `utils/loopbackUrl.ts`), so this never
 * needs to know which local port the forward actually landed on.
 */
export async function openSecurityDashboard(): Promise<void> {
  try {
    const { port, path } = await securityDashboardLink();
    await openUrl(`http://localhost:${port}${path}`);
  } catch (e) {
    notificationsStore.notifyError(describeBridgeError(e), "Could not open the security dashboard");
  }
}
