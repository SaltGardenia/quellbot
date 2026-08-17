/**
 * Verify the GitHub App credentials in .env actually work:
 *   pnpm verify-app
 * Mints the App JWT, calls /app (proves the App ID + private key), lists
 * installations, and for each mints an installation token and lists the repos
 * it can access. Prints installation ids you'll use for real runs.
 */
import { readFileSync } from 'node:fs';
import {
  mintAppJwt,
  loadPrivateKey,
  getApp,
  listInstallations,
  createInstallationToken,
  listInstallationRepos,
} from '../src/adapters/github/app-auth.ts';

// tiny .env loader (no dependency)
for (const line of readFileSync('.env', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!;
}

const appId = process.env['GITHUB_APP_ID']!;
const keyPath = process.env['GITHUB_APP_PRIVATE_KEY_PATH']!;
const nowSec = Math.floor(Date.now() / 1000);

console.log('== verifying GitHub App credentials ==\n');
const jwt = mintAppJwt(appId, loadPrivateKey(keyPath), nowSec);

const app = await getApp(jwt);
console.log(`app: ${app.name}  (slug: ${app.slug}, id: ${app.id})`);
if (String(app.id) !== appId) console.log(`  WARNING: /app id ${app.id} != .env GITHUB_APP_ID ${appId}`);

const installations = await listInstallations(jwt);
console.log(`\ninstallations: ${installations.length}`);
for (const inst of installations) {
  console.log(`- @${inst.account.login}  (installation id: ${inst.id}, repos: ${inst.repository_selection})`);
  const token = await createInstallationToken(jwt, inst.id);
  const { repositories } = await listInstallationRepos(token.token);
  for (const r of repositories) console.log(`    • ${r.full_name}${r.private ? ' (private)' : ''}`);
}

console.log('\n== credentials OK: JWT signed, /app reachable, installation tokens mint ==');
