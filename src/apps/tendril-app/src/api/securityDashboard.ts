import { bridge } from "./bridge";

/** Port and path+query of a fresh one-time link to the Strix viewer dashboard; see `routes/security.rs`. */
export interface SecurityDashboardLink {
  port: number;
  path: string;
}

/** Mints a fresh one-time access link to the Strix viewer dashboard. */
export const securityDashboardLink = (): Promise<SecurityDashboardLink> =>
  bridge.securityRequest<SecurityDashboardLink>("GET", "/api/security/dashboard-link");
