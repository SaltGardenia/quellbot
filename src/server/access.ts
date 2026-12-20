/**
 * Who this instance serves, and who may sign in to manage it.
 *
 * An instance serves a fixed set of GitHub owners: ALLOWED_OWNERS, or when
 * that is unset the one account that owns the GitHub App (read from the App's
 * own metadata). Each owner that installs the App is an installation account,
 * with its own settings. A person may manage an installation account when it
 * is their own personal account, or when they are a member of the
 * organisation. Membership is asked of GitHub with that organisation's
 * installation token and remembered for a few minutes.
 *
 * Every lookup fails closed: when GitHub cannot be asked, an owner is not
 * served and a person gets no account, rather than the other way round.
 */
import { getApp, isOrgMember, listInstallations } from '../adapters/github/app-auth.ts';
import type { Clock, InstallationAccount, InstallationClients, InstanceAccess } from '../ports/index.ts';
import { logger } from '../shared/log.ts';

const log = logger('access');

/** What access needs to know from GitHub. A seam, so tests answer it locally. */
export interface AccessDirectory {
  /** The login of the account that owns the GitHub App. */
  appOwner(): Promise<string>;
  /** Every installation of the App. */
  installations(): Promise<InstallationAccount[]>;
  /** Whether `user` is a member of `org`, whose installation is `installationId`. */
  isOrgMember(installationId: number, org: string, user: string): Promise<boolean>;
}

/** The directory backed by the GitHub App's own credentials. */
export function githubDirectory(github: InstallationClients): AccessDirectory {
  return {
    async appOwner() {
      const owner = (await getApp(github.appJwt())).owner?.login;
      if (!owner) throw new Error('the GitHub App metadata names no owner');
      return owner;
    },
    async installations() {
      if (!github.configured) return [];
      return (await listInstallations(github.appJwt())).map((i) => ({
        login: i.account.login.toLowerCase(),
        type: i.account.type === 'Organization' ? 'Organization' : 'User',
        installationId: i.id,
      }));
    },
    async isOrgMember(installationId, org, user) {
      return isOrgMember(await github.installationToken(installationId), org, user);
    },
  };
}

export interface AccessOptions {
  /** ALLOWED_OWNERS, lowercased. Undefined means the account that owns the App. */
  allowedOwners: readonly string[] | undefined;
  directory: AccessDirectory;
  clock: Clock;
}

/** How long a person's accounts are trusted before GitHub is asked again. */
const MEMBERSHIP_TTL_MS = 5 * 60_000;
/** How long the list of installations is reused across people. */
const INSTALLATIONS_TTL_MS = 60_000;

export function createAccess(o: AccessOptions): InstanceAccess {
  const { directory, clock } = o;
  let owners: Promise<ReadonlySet<string>> | null = o.allowedOwners ? Promise.resolve(new Set(o.allowedOwners)) : null;
  let installs: { at: number; p: Promise<InstallationAccount[]> } | null = null;
  const members = new Map<string, { at: number; p: Promise<InstallationAccount[]> }>();

  /** The served owners. The App's owner is asked once; a failure is retried next time. */
  function ownerSet(): Promise<ReadonlySet<string>> {
    if (owners) return owners;
    const p = directory.appOwner().then((login) => new Set([login.toLowerCase()]));
    owners = p;
    p.catch((err) => {
      if (owners === p) owners = null;
      log.error('could not read the GitHub App owner, so no account is served until it can be', { err });
    });
    return p;
  }

  function installations(): Promise<InstallationAccount[]> {
    const now = clock.now().getTime();
    if (installs && now - installs.at < INSTALLATIONS_TTL_MS) return installs.p;
    const entry = { at: now, p: directory.installations() };
    installs = entry;
    entry.p.catch(() => {
      if (installs === entry) installs = null;
    });
    return entry.p;
  }

  /** The accounts `user` (lowercased) may manage, and whether every check got an answer. */
  async function resolve(user: string): Promise<{ accounts: InstallationAccount[]; complete: boolean }> {
    let served: ReadonlySet<string>;
    let all: InstallationAccount[];
    try {
      served = await ownerSet();
      all = await installations();
    } catch (err) {
      log.warn(`could not list the accounts @${user} may manage`, { err });
      return { accounts: [], complete: false };
    }
    let complete = true;
    const accounts: InstallationAccount[] = [];
    // A personal account belongs to the person signed in as it, installed or
    // not, so the owner of a fresh instance can sign in before installing.
    if (served.has(user)) accounts.push(all.find((i) => i.login === user) ?? { login: user, type: 'User' });
    for (const i of all) {
      if (i.type !== 'Organization' || i.installationId === undefined || !served.has(i.login)) continue;
      try {
        if (await directory.isOrgMember(i.installationId, i.login, user)) accounts.push(i);
      } catch (err) {
        complete = false;
        log.warn(
          `could not check whether @${user} is a member of @${i.login}; the GitHub App needs the organisation "Members: read" permission`,
          { err },
        );
      }
    }
    return { accounts, complete };
  }

  return {
    async servedOwners() {
      return [...(await ownerSet())];
    },
    async servesOwner(owner) {
      try {
        return (await ownerSet()).has(owner.toLowerCase());
      } catch {
        return false;
      }
    },
    accountsFor(user) {
      const key = user.toLowerCase();
      const now = clock.now().getTime();
      const hit = members.get(key);
      if (hit && now - hit.at < MEMBERSHIP_TTL_MS) return hit.p;
      const r = resolve(key);
      const entry = { at: now, p: r.then((x) => x.accounts) };
      members.set(key, entry);
      // An answer missing a membership check is not kept: the next request
      // asks again instead of locking a member out for the whole window.
      void r.then((x) => {
        if (!x.complete && members.get(key) === entry) members.delete(key);
      });
      return entry.p;
    },
    forget(user) {
      members.delete(user.toLowerCase());
    },
  };
}
