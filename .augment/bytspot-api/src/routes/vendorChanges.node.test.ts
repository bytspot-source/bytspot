import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { beforeEach, test } from 'node:test';
import express from 'express';
import { config } from '../config';
import { db } from '../lib/db';
import { appRouter } from '../trpc/router';
import { createCallerFactory, resetLocalRateLimitForTests } from '../trpc/trpc';
import { signVendorAccessToken } from '../vendor/accessToken';
import vendorSetupRouter from './vendorSetup';

const tables = db as any;
let seller: any; let places: any[]; let changes: any[];
const matches = (row: any, where: any): boolean => Object.entries(where).every(([key, want]: any) =>
  (want && typeof want === 'object' && 'not' in want ? row[key] !== want.not : row[key] === want));

function table(rows: () => any[], prefix: string, defaults: any = {}) {
  return {
    findMany: async ({ where }: any) => rows().filter((r) => matches(r, where)),
    findFirst: async ({ where }: any) => rows().find((r) => matches(r, where)) ?? null,
    count: async ({ where }: any) => rows().filter((r) => matches(r, where)).length,
    create: async ({ data }: any) => { const row = { id: `${prefix}${rows().length + 1}`, createdAt: new Date(), ...defaults, ...data }; rows().push(row); return row; },
    updateMany: async ({ where, data }: any) => { const hit = rows().filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
  };
}

beforeEach(() => {
  resetLocalRateLimitForTests();
  seller = { id: 'sel_1', state: 'ACTIVE', legalName: 'Ama Kitchen', contactEmail: null, businessMode: 'standard', approvedAt: new Date(), verifiedAt: new Date(),
    extraBookableTypes: [], payoutReference: null, payoutStatus: null };
  places = [{ id: 'loc_1', sellerId: 'sel_1', state: 'ACTIVE', label: 'Ama Kitchen', kind: 'fixed', address: '1 Peachtree St', lat: 33.78, lng: -84.38,
    radiusMiles: null, timezone: 'America/New_York', phone: null, website: null, media: [] }];
  changes = [];
  Object.assign(tables.vendorLocation, table(() => places, 'loc_', { media: [] }));
  Object.assign(tables.vendorChange, table(() => changes, 'chg_', { state: 'pending' }));
  tables.vendorChange.findUnique = async ({ where }: any) => { const row = changes.find((c) => c.id === where.id); return row ? { ...row, seller } : null; };
  tables.vendorSeller.findUnique = async () => ({ ...seller, locations: places });
  tables.vendorSeller.findUniqueOrThrow = async () => seller;
  tables.vendorSeller.update = async ({ data }: any) => Object.assign(seller, data);
  tables.vendorSeller.updateMany = async ({ where, data }: any) => { if (!matches(seller, where)) return { count: 0 }; Object.assign(seller, data); return { count: 1 }; };
  tables.vendorSeat.findMany = async () => [{ id: 'seat_1', sellerId: 'sel_1', userId: 'usr_1', role: 'owner', state: 'ACTIVE', locationIds: [], bookableIds: [], seller: { ...seller, locations: places } }];
  tables.$transaction = async (work: any) => work(db);
  (config as any).vendorLeadEmail = '';
});

async function withConsole(run: (post: (path: string, body?: any) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const app = express(); app.use(express.json()); app.use(vendorSetupRouter);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    await run(async (path, body = {}) => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${signVendorAccessToken({ userId: 'usr_1', email: 'a@b.co' })}` }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    });
  } finally { server.close(); }
}
async function asAdmin<T>(run: (caller: any) => Promise<T>): Promise<T> {
  const before = config.adminUserIds; const quiet = console.log; console.log = () => {};
  (config as any).adminUserIds = 'usr_admin:BYTSPOT_ADMIN';
  try { return await run(createCallerFactory(appRouter)({ user: { userId: 'usr_admin', email: 'ops@bytspot.com', adminVerified: true }, clientRateLimitKey: 'changes' } as never)); }
  finally { console.log = quiet; (config as any).adminUserIds = before; }
}
const place = { id: 'loc_1', label: 'Ama Kitchen', kind: 'fixed', address: '1 Peachtree St', lat: 33.78, lng: -84.38, timezone: 'America/New_York' };

test('a live business keeps its approved name until an admin approves the new one', async () => {
  await withConsole(async (post) => {
    const saved = await post('/vendor/profile', { legalName: 'Famous Steakhouse', contactEmail: 'new@ama.co' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.legalName, 'Ama Kitchen');
    assert.equal(saved.body.contactEmail, 'new@ama.co', 'what nobody checked changes at once');
    assert.equal(saved.body.pendingChanges[0].legalName, 'Famous Steakhouse');
    assert.equal(seller.state, 'ACTIVE', 'it stays live');

    await post('/vendor/profile', { legalName: 'Ama Kitchen & Bar' });
    assert.deepEqual(changes.map((c) => c.state), ['withdrawn', 'pending']);
    await asAdmin(async (admin) => {
      await assert.rejects(() => admin.admin.vendors.decideChange({ changeId: changes[0].id, approve: true }), { code: 'CONFLICT' });
      assert.equal(seller.legalName, 'Ama Kitchen', 'an admin can only approve what is still asked');
      await admin.admin.vendors.decideChange({ changeId: changes[1].id, approve: true });
    });
    assert.equal(seller.legalName, 'Ama Kitchen & Bar');
  });
});

test('a new address waits, a phone number does not, and one does not cancel the other', async () => {
  await withConsole(async (post) => {
    const moved = await post('/vendor/locations', { ...place, address: '99 Elsewhere Ave', lat: 33.9, lng: -84.1, phone: '4045550100' });
    assert.equal(moved.body.locations[0].address, '1 Peachtree St');
    assert.equal(moved.body.locations[0].phone, '4045550100');
    assert.equal(moved.body.pendingChanges[0].address, '99 Elsewhere Ave');
    await post('/vendor/locations', { ...place, phone: '4045550199' });
    assert.equal(changes.length, 1);
    assert.equal(changes[0].state, 'pending');
    await asAdmin((admin) => admin.admin.vendors.decideChange({ changeId: changes[0].id, approve: true }));
    assert.equal(places[0].address, '99 Elsewhere Ave');
    assert.equal(places[0].lat, 33.9);
    assert.equal(places[0].phone, '4045550199', 'the newer phone is kept');
  });
});

test('a new place cannot be used to skip the check, and a rejected one never appears', async () => {
  await withConsole(async (post) => {
    await post('/vendor/locations', { ...place, id: 'loc_new', label: 'Second', address: '5 Side St', state: 'ACTIVE' });
    assert.equal(places.length, 1);
    await asAdmin((admin) => admin.admin.vendors.decideChange({ changeId: changes[0].id, approve: false, note: 'Not your building' }));
    assert.equal(places.length, 1);
    assert.equal(changes[0].note, 'Not your building');
    await post('/vendor/locations', { ...place, id: 'loc_new', label: 'Third', address: '6 Side St', state: 'ACTIVE' });
    await asAdmin((admin) => admin.admin.vendors.decideChange({ changeId: changes[1].id, approve: true }));
    assert.equal(places[1].label, 'Third');
    assert.equal(places[1].state, 'ACTIVE');
    assert.equal(places[1].sellerId, 'sel_1');
  });
});

test('an owner can withdraw a change, and only before it is decided', async () => {
  await withConsole(async (post) => {
    await post('/vendor/profile', { legalName: 'Other' });
    assert.deepEqual((await post(`/vendor/changes/${changes[0].id}/withdraw`)).body.pendingChanges, []);
    assert.equal((await post(`/vendor/changes/${changes[0].id}/withdraw`)).status, 409);
    assert.equal(seller.legalName, 'Ama Kitchen');
  });
});

test('before approval everything saves at once, and approval waits for a complete business', async () => {
  Object.assign(seller, { state: 'DRAFT', approvedAt: null, verifiedAt: null, legalName: 'Ama', contactEmail: 'a@b.co' });
  places = [];
  await withConsole(async (post) => {
    await post('/vendor/profile', { legalName: 'Ama Kitchen' });
    assert.equal(seller.legalName, 'Ama Kitchen');
    await asAdmin((admin) => assert.rejects(() => admin.admin.vendors.approve({ sellerId: 'sel_1' }),
      (error: any) => error.code === 'PRECONDITION_FAILED' && /At least one active location/.test(error.message)));
    assert.equal(seller.approvedAt, null);
    await post('/vendor/locations', { ...place, state: 'ACTIVE' });
    assert.equal(places.length, 1);
    assert.equal(changes.length, 0);
    assert.deepEqual(await asAdmin((admin) => admin.admin.vendors.approve({ sellerId: 'sel_1' })), { state: 'ACTIVE', live: true });
  });
});

test('a business approved before it finished still has its first place checked', async () => {
  Object.assign(seller, { state: 'PENDING', verifiedAt: null, contactEmail: 'a@b.co' }); places = [];
  await withConsole(async (post) => {
    assert.equal((await post('/vendor/locations', { ...place, state: 'ACTIVE' })).body.state, 'PENDING');
    await asAdmin((admin) => admin.admin.vendors.decideChange({ changeId: changes[0].id, approve: true }));
    assert.equal(seller.state, 'ACTIVE');
  });
});

test('only an admin decides a change', async () => {
  const guest = createCallerFactory(appRouter)({ user: { userId: 'usr_guest', email: 'g@b.co' }, clientRateLimitKey: 'g' } as never) as any;
  await assert.rejects(() => guest.admin.vendors.decideChange({ changeId: 'chg_1', approve: true }), { code: 'FORBIDDEN' });
});
