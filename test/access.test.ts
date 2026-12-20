/**
 * Who an instance serves and who may manage each account, with GitHub's side
 * answered by a local directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAccess, type AccessDirectory } from '../src/server/access.ts';
import type { InstallationAccount } from '../src/ports/index.ts';
import { FixedClock } from './helpers.ts';

interface FakeDirectory extends AccessDirectory {
  memberChecks: number;
  ownerReads: number;
}

function directory(o: {
  owner?: string | Error;
  installs?: InstallationAccount[];
  members?: Record<string, string[]>;
  memberError?: string[];
}): FakeDirectory {
  const d: FakeDirectory = {
    memberChecks: 0,
    ownerReads: 0,
    async appOwner() {
      d.ownerReads++;
      if (o.owner instanceof Error) throw o.owner;
      return o.owner ?? 'Owner';
    },
    async installations() {
      return o.installs ?? [];
    },
    async isOrgMember(_id, org, user) {
      d.memberChecks++;
      if (o.memberError?.includes(org)) throw new Error('403 Resource not accessible by integration');
      return (o.members?.[org] ?? []).includes(user);
    },
  };
  return d;
}

const org = (login: string, installationId: number): InstallationAccount => ({ login, type: 'Organization', installationId });
const START = new Date('2026-09-01T00:00:00Z');

test('access: with ALLOWED_OWNERS unset, only the account that owns the App is served', async () => {
  const dir = directory({ owner: 'Acme' });
  const access = createAccess({ allowedOwners: undefined, directory: dir, clock: new FixedClock(START) });
  assert.equal(await access.servesOwner('acme'), true);
  assert.equal(await access.servesOwner('ACME'), true);
  assert.equal(await access.servesOwner('someone-else'), false);
  assert.deepEqual(await access.servedOwners(), ['acme']);
  assert.equal(dir.ownerReads, 1, 'the App owner is read once');
});

test('access: an App owner that cannot be read serves nobody, and is asked again next time', async () => {
  const dir = directory({ owner: new Error('network down') });
  const access = createAccess({ allowedOwners: undefined, directory: dir, clock: new FixedClock(START) });
  assert.equal(await access.servesOwner('acme'), false);
  assert.deepEqual(await access.accountsFor('acme'), []);
  assert.equal(await access.servesOwner('acme'), false);
  assert.ok(dir.ownerReads >= 2, 'a failure is not remembered');
});

test('access: ALLOWED_OWNERS replaces the App owner', async () => {
  const dir = directory({ owner: 'acme' });
  const access = createAccess({ allowedOwners: ['alice', 'bob'], directory: dir, clock: new FixedClock(START) });
  assert.equal(await access.servesOwner('Alice'), true);
  assert.equal(await access.servesOwner('acme'), false);
  assert.equal(dir.ownerReads, 0);
});

test('access: a person manages their own served account and the served organisations they belong to', async () => {
  const access = createAccess({
    allowedOwners: ['alice', 'acme', 'globex'],
    directory: directory({
      installs: [{ login: 'alice', type: 'User', installationId: 1 }, org('acme', 2), org('globex', 3), org('initech', 4)],
      members: { acme: ['alice', 'bob'], globex: ['bob'], initech: ['alice'] },
    }),
    clock: new FixedClock(START),
  });
  assert.deepEqual(await access.accountsFor('Alice'), [{ login: 'alice', type: 'User', installationId: 1 }, org('acme', 2)]);
  assert.deepEqual(await access.accountsFor('bob'), [org('acme', 2), org('globex', 3)], 'bob is not served as a person');
  assert.deepEqual(await access.accountsFor('carol'), []);
});

test('access: a served personal account can sign in before the App is installed', async () => {
  const access = createAccess({ allowedOwners: ['alice'], directory: directory({}), clock: new FixedClock(START) });
  assert.deepEqual(await access.accountsFor('alice'), [{ login: 'alice', type: 'User' }]);
});

test('access: membership is remembered for a few minutes, then asked again', async () => {
  const clock = new FixedClock(START);
  const dir = directory({ installs: [org('acme', 2)], members: { acme: ['alice'] } });
  const access = createAccess({ allowedOwners: ['acme'], directory: dir, clock });
  await access.accountsFor('alice');
  await access.accountsFor('alice');
  assert.equal(dir.memberChecks, 1);
  clock.advance(6 * 60_000);
  await access.accountsFor('alice');
  assert.equal(dir.memberChecks, 2);
  access.forget('ALICE');
  await access.accountsFor('alice');
  assert.equal(dir.memberChecks, 3, 'forget makes the next check fresh');
});

test('access: a membership check GitHub refuses grants nothing and is not remembered', async () => {
  const dir = directory({ installs: [org('acme', 2)], members: { acme: ['alice'] }, memberError: ['acme'] });
  const access = createAccess({ allowedOwners: ['acme'], directory: dir, clock: new FixedClock(START) });
  assert.deepEqual(await access.accountsFor('alice'), []);
  await access.accountsFor('alice');
  assert.equal(dir.memberChecks, 2);
});
