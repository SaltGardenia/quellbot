/**
 * Who counts as an operator of this deployment.
 *
 * Two sources, deliberately. `ADMIN_LOGINS` is the deployment's own allowlist
 * and answers before an account row exists; `accounts.role = 'admin'` is
 * durable and survives a change to the env var. Either is enough.
 *
 * This was the same expression written out at six call sites. One function, so
 * that a change to what "admin" means cannot land in five of them and miss the
 * sixth.
 */
export function isAdminLogin(
  adminLogins: ReadonlySet<string>,
  tenant: { isAdmin(login: string): boolean },
  login: string,
): boolean {
  return adminLogins.has(login.toLowerCase()) || tenant.isAdmin(login);
}
