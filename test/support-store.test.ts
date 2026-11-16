import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SUPPORT_LANGUAGE_CODES, type SupportCreateInput, type SupportListQuery } from '@kineticrouter/portal-contract';
import { MemorySupportStore, type SupportActor, type SupportStore, type SupportTicketRecord } from '../apps/bff/src/support-store';
import { PostgresSupportStore, createSupportStore } from '../apps/bff/src/support-postgres';
import { prepareSupportImage } from '../apps/bff/src/support-images';

const customer: SupportActor = { id: 'customer-one', label: 'First Customer', email: 'one@example.test', admin: false };
const other: SupportActor = { id: 'customer-two', label: 'Second Customer', email: 'two@example.test', admin: false };
const admin: SupportActor = { id: 'admin', label: 'Support', email: 'support@example.test', admin: true };
const all: SupportListQuery = { page: 1, search: '', status: 'all' };
const input = (subject = 'Help with my account'): SupportCreateInput => ({ clientTicketId: randomUUID(), clientMessageId: randomUUID(), subject, message: 'I need some help.' });
const reply = (message = 'We can help.') => ({ clientMessageId: randomUUID(), message });
const database = process.env.TEST_SUPPORT_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;
async function image(color = '#123456') {
  const bytes = await sharp({ create: { width: 20, height: 12, channels: 3, background: color } }).png().toBuffer();
  return prepareSupportImage(new File([new Uint8Array(bytes)], 'screenshot.png', { type: 'image/png' }));
}

for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`${kind} support persistence`, () => {
    let store: SupportStore;
    let root: Pool | undefined;
    let schema: string | undefined;
    beforeEach(async () => {
      if (kind === 'memory') store = new MemorySupportStore();
      else {
        schema = `kr_support_test_${randomUUID().replaceAll('-', '')}`;
        root = new Pool({ connectionString: database!, connectionTimeoutMillis: 3000 });
        await root.query(`CREATE SCHEMA ${schema}`);
        store = new PostgresSupportStore(database!, { searchPath: schema });
        await store.health();
      }
    }, 20_000);
    afterEach(async () => {
      await store?.close();
      if (root) {
        if (!schema || !/^kr_support_test_[a-f0-9]{32}$/.test(schema)) throw new Error('Unsafe test schema');
        await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await root.end(); root = undefined;
      }
    });

    async function storedTicket(id: string): Promise<SupportTicketRecord> {
      if (store instanceof PostgresSupportStore) return (await store.pool.query('SELECT data FROM kr_support_tickets WHERE id=$1', [id])).rows[0].data;
      return structuredClone((store as unknown as { tickets: Map<string, SupportTicketRecord> }).tickets.get(id)!);
    }

    // Model a pre-marker record without altering its status, timestamps, or message history.
    async function removeAdminContactMarker(id: string) {
      if (store instanceof PostgresSupportStore) await store.pool.query("UPDATE kr_support_tickets SET data=data-'adminContactedAt' WHERE id=$1", [id]);
      else delete (store as unknown as { tickets: Map<string, SupportTicketRecord> }).tickets.get(id)!.adminContactedAt;
    }

    it('keeps historical admin-only welcomes out of the inbox while preserving reports and customer history', async () => {
      const { ticket } = await store.ensureWelcome(customer);
      expect((await storedTicket(ticket.id)).adminContactedAt).toBeUndefined();
      const historical = await store.reply(admin, ticket.id, reply('Historical follow-up'));
      await removeAdminContactMarker(ticket.id);
      const regular = await store.create(other, input());
      const before = await store.detail(customer, ticket.id);
      const report = await store.welcomeList(admin, { page: 1, search: '' });

      for (const status of ['all', 'open'] as const) {
        const inbox = await store.list(admin, { ...all, status });
        expect(inbox.items.map(item => item.id)).toEqual([regular.ticket.id]);
        expect(inbox).toMatchObject({ total: 1, unreadCount: 1 });
      }
      expect((await store.list(admin, { ...all, search: 'Welcome' })).total).toBe(0);
      expect((await store.list(customer, all)).items).toEqual([before.ticket]);
      expect(before.messages).toEqual([expect.objectContaining({ kind: 'welcome', sequence: 1 }), historical.message]);
      expect((await store.detail(admin, ticket.id)).messages).toEqual(before.messages);
      expect((await store.ensureWelcome(customer)).created).toBe(false);
      expect(await store.detail(customer, ticket.id)).toEqual(before);
      expect(await store.welcomeList(admin, { page: 1, search: '' })).toEqual(report);
      expect(report).toMatchObject({ total: 1, items: [{ ticketId: ticket.id, firstReplyAt: null }] });
      expect((await storedTicket(ticket.id)).adminContactedAt).toBeUndefined();
    });

    it.each(['open', 'resolved'] as const)('does not promote a historical %s welcome on duplicate admin retries', async status => {
      const { ticket } = await store.ensureWelcome(customer);
      const request = reply('Historical follow-up'), historical = await store.reply(admin, ticket.id, request);
      if (status === 'resolved') await store.setStatus(admin, ticket.id, status);
      await removeAdminContactMarker(ticket.id);
      const before = await store.detail(customer, ticket.id);
      const report = await store.welcomeList(admin, { page: 1, search: '' });

      const retries = await Promise.all(Array.from({ length: 3 }, () => store.reply(admin, ticket.id, request)));
      expect(retries.every(result => !result.created && result.message.id === historical.message.id && result.ticket.status === status)).toBe(true);
      await expect(store.reply(admin, ticket.id, { ...request, message: 'Changed retry' })).rejects.toMatchObject({ status: 409 });
      expect((await store.list(admin, all)).items).toEqual([]);
      expect((await store.list(admin, { ...all, status })).total).toBe(0);
      expect((await storedTicket(ticket.id)).adminContactedAt).toBeUndefined();
      expect(await store.detail(customer, ticket.id)).toEqual(before);
      expect(await store.welcomeList(admin, { page: 1, search: '' })).toEqual(report);
    });

    it.each(['open', 'resolved'] as const)('promotes a historical %s welcome only on a new manual admin reply and keeps its status', async status => {
      const { ticket } = await store.ensureWelcome(customer);
      await store.reply(admin, ticket.id, reply('Historical follow-up'));
      if (status === 'resolved') await store.setStatus(admin, ticket.id, status);
      await removeAdminContactMarker(ticket.id);
      const history = (await store.detail(customer, ticket.id)).messages;
      const report = await store.welcomeList(admin, { page: 1, search: '' });
      expect((await store.list(admin, all)).total).toBe(0);

      const request = reply('A new manual reply'), sent = await store.reply(admin, ticket.id, request);
      expect(sent).toMatchObject({ created: true, ticket: { status, messageCount: 3 }, message: { sequence: 3 } });
      expect((await storedTicket(ticket.id)).adminContactedAt).toBe(sent.message.createdAt);
      expect((await store.list(admin, { ...all, status })).items).toEqual([sent.ticket]);
      expect((await store.list(admin, { ...all, status: status === 'open' ? 'resolved' : 'open' })).total).toBe(0);
      expect((await store.reply(admin, ticket.id, request)).created).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 5));
      const later = await store.reply(admin, ticket.id, reply('Another new reply'));
      expect(later.message.createdAt).not.toBe(sent.message.createdAt);
      expect((await storedTicket(ticket.id)).adminContactedAt).toBe(sent.message.createdAt);
      const detail = await store.detail(customer, ticket.id);
      expect(detail.ticket).toMatchObject({ status, messageCount: 4 });
      expect(detail.messages).toEqual([...history, sent.message, later.message]);
      expect(await store.welcomeList(admin, { page: 1, search: '' })).toEqual(report);
      for (const result of [sent, later, detail, await store.detail(admin, ticket.id), await store.list(admin, all), report]) {
        expect(JSON.stringify(result)).not.toContain('adminContactedAt');
      }
    });

    it('still promotes a historical welcome on the first customer reply without backfilling admin contact', async () => {
      const { ticket } = await store.ensureWelcome(customer);
      const historical = await store.reply(admin, ticket.id, reply('Historical follow-up'));
      await removeAdminContactMarker(ticket.id);
      const sent = await store.reply(customer, ticket.id, reply('I have a question'));
      expect((await store.list(admin, all)).items).toEqual([expect.objectContaining({ id: ticket.id, status: 'open', messageCount: 3 })]);
      expect((await storedTicket(ticket.id)).adminContactedAt).toBeUndefined();
      expect((await store.welcomeList(admin, { page: 1, search: '' })).items[0]).toMatchObject({ ticketId: ticket.id, firstReplyAt: sent.message.createdAt });
      expect((await store.detail(customer, ticket.id)).messages.slice(1)).toEqual([historical.message, sent.message]);
    });

    it('opens an empty named conversation once across concurrent admin clicks', async () => {
      const results = await Promise.all(Array.from({ length: 10 }, () => store.openChat(admin, { ...customer, email: 'anwar.arish3@example.test' })));
      expect(new Set(results.map(result => result.ticket.id)).size).toBe(1);
      expect(results.filter(result => result.created)).toHaveLength(1);
      const ticket = results[0]!.ticket;
      expect(ticket).toMatchObject({ subject: 'Hi anwar.arish3', status: 'open', messageCount: 0, unreadCount: 0, lastMessage: '', lastSender: null, latestAdminMessageSequence: 0 });
      expect((await store.detail(customer, ticket.id)).messages).toEqual([]);
      expect((await store.list(customer, all)).unreadCount).toBe(0);
      const sent = await store.reply(admin, ticket.id, reply('Hello from support'));
      expect(sent.message.sequence).toBe(1);
      expect((await store.detail(customer, ticket.id)).ticket.unreadCount).toBe(1);
      await expect(store.openChat(customer, other)).rejects.toMatchObject({ status: 403 });
      await expect(store.openChat(admin, admin)).rejects.toMatchObject({ status: 403 });
    });

    it('prefers the latest active ordinary ticket, then an open welcome, and leaves resolved history closed', async () => {
      const welcome = await store.ensureWelcome(customer);
      expect((await store.openChat(admin, customer)).ticket.id).toBe(welcome.ticket.id);
      const first = await store.create(customer, input('First'));
      const second = await store.create(customer, input('Second'));
      await new Promise(resolve => setTimeout(resolve, 5));
      await store.reply(admin, first.ticket.id, reply());
      expect((await store.openChat(admin, customer)).ticket.id).toBe(first.ticket.id);
      await store.setStatus(admin, first.ticket.id, 'resolved');
      expect((await store.openChat(admin, customer)).ticket.id).toBe(second.ticket.id);
      await store.setStatus(admin, second.ticket.id, 'resolved');
      expect((await store.openChat(admin, customer)).ticket.id).toBe(welcome.ticket.id);
      await store.setStatus(admin, welcome.ticket.id, 'resolved');
      const next = await store.openChat(admin, customer);
      expect(next.created).toBe(true); expect(next.ticket.subject).toBe('Hi one');
      expect((await store.detail(customer, welcome.ticket.id)).ticket.status).toBe('resolved');
    });

    it('promotes a manually contacted welcome and reports the latest admin receipt after customer replies', async () => {
      const { ticket } = await store.ensureWelcome(customer);
      expect((await store.list(admin, all)).items).toEqual([]);
      await store.reply(admin, ticket.id, reply('Can I help?'));
      await store.read(customer, ticket.id, 2);
      await store.reply(customer, ticket.id, reply('Yes, please'));
      const row = (await store.list(admin, all)).items[0]!;
      expect(row).toMatchObject({ latestAdminMessageSequence: 2, customerReadSequence: 2, lastSender: 'customer', messageCount: 3 });
      expect((await store.detail(customer, ticket.id)).ticket.latestAdminMessageSequence).toBeUndefined();
      expect((await store.welcomeList(admin, { page: 1, search: '' })).items).toHaveLength(1);
    });

    it('isolates customers and exposes only explicit public fields', async () => {
      const created = await store.create(customer, input());
      expect(created.created).toBe(true);
      expect(created.ticket).toMatchObject({ status: 'open', messageCount: 1, unreadCount: 0 });
      expect(Object.keys(created.ticket).sort()).toEqual(['id', 'subject', 'preferredLanguage', 'status', 'createdAt', 'updatedAt', 'lastMessage', 'lastSender', 'messageCount', 'unreadCount'].sort());
      expect(Object.keys(created.message).sort()).toEqual(['id', 'ticketId', 'sequence', 'sender', 'body', 'createdAt'].sort());
      const id = created.ticket.id;
      await expect(store.detail(other, id)).rejects.toMatchObject({ status: 404 });
      await expect(store.reply(other, id, reply())).rejects.toMatchObject({ status: 404 });
      await expect(store.read(other, id, 1)).rejects.toMatchObject({ status: 404 });
      await expect(store.detail(customer, randomUUID())).rejects.toMatchObject({ status: 404 });
      await expect(store.detail(customer, 'invalid')).rejects.toMatchObject({ status: 404 });
      expect(await store.list(other, all)).toEqual({ items: [], total: 0, unreadCount: 0 });
      const inspection = await store.detail(admin, id);
      expect(inspection.ticket).toMatchObject({ ownerId: customer.id, ownerLabel: customer.label, ownerEmail: customer.email, customerReadSequence: 0, unreadCount: 1 });
      expect(inspection.ticket).not.toHaveProperty('adminReadSequence');
      await store.reply(admin, id, reply());
      expect((await storedTicket(id)).adminContactedAt).toBeUndefined();
    });

    it('creates one Support welcome per account across concurrent requests and hides untouched welcomes from the admin inbox', async () => {
      const regular = await store.create(customer, input());
      const results = await Promise.all(Array.from({ length: 8 }, () => store.ensureWelcome(customer)));
      expect(results.filter(result => result.created)).toHaveLength(1);
      expect(new Set(results.map(result => result.ticket.id)).size).toBe(1);
      expect(new Set(results.map(result => result.message.id)).size).toBe(1);
      const welcome = results[0]!;
      expect(welcome.ticket).toMatchObject({ subject: 'Welcome to kineticRouter', kind: 'welcome', status: 'open', preferredLanguage: 'en', unreadCount: 1, messageCount: 1 });
      expect(welcome.message).toMatchObject({ kind: 'welcome', sender: 'admin', sequence: 1, createdAt: welcome.ticket.createdAt });
      expect(welcome.message.body).toBe('Welcome to kineticRouter! If you have any questions or issues with the API, reach out to us here—we’re happy to help. Reply to this message whenever you need assistance. Feel free to follow us on our social channels for updates.');
      expect(welcome.ticket).not.toHaveProperty('firstViewedAt');
      expect(welcome.ticket).not.toHaveProperty('firstReplyAt');
      const ownList = await store.list(customer, all);
      expect(ownList.items.map(ticket => ticket.id)).toContain(welcome.ticket.id);
      expect(ownList.unreadCount).toBe(1);
      const inbox = await store.list(admin, all);
      expect(inbox.items.map(ticket => ticket.id)).toEqual([regular.ticket.id]);
      expect(inbox.total).toBe(1);
      expect(inbox.unreadCount).toBe(1);
      expect((await store.list(admin, { ...all, search: 'Welcome' })).total).toBe(0);
      const report = await store.welcomeList(admin, { page: 1, search: '' });
      expect(report).toEqual({ items: [{ ticketId: welcome.ticket.id, ownerId: customer.id, ownerLabel: customer.label, ownerEmail: customer.email, sentAt: welcome.message.createdAt, firstViewedAt: null, firstReplyAt: null }], total: 1 });
      await expect(store.ensureWelcome(admin)).rejects.toMatchObject({ status: 403 });
      await expect(store.welcomeList(customer, { page: 1, search: '' })).rejects.toMatchObject({ status: 403 });
      await expect(store.detail(other, welcome.ticket.id)).rejects.toMatchObject({ status: 404 });
      expect((await store.ensureWelcome(other)).ticket.id).not.toBe(welcome.ticket.id);
    });

    it('records first welcome viewing only from its explicit acknowledgment without changing activity or read cursors', async () => {
      const welcome = await store.ensureWelcome(customer);
      await store.read(customer, welcome.ticket.id, 1);
      expect((await store.welcomeList(admin, { page: 1, search: '' })).items[0]?.firstViewedAt).toBeNull();
      const before = await store.detail(customer, welcome.ticket.id), adminBefore = await store.detail(admin, welcome.ticket.id);
      const results = await Promise.all(Array.from({ length: 8 }, () => store.viewWelcome(customer)));
      expect(results.filter(result => result.changed)).toHaveLength(1);
      expect(results.every(result => result.ticketId === welcome.ticket.id)).toBe(true);
      const firstViewedAt = (await store.welcomeList(admin, { page: 1, search: '' })).items[0]?.firstViewedAt;
      expect(firstViewedAt).toEqual(expect.any(String));
      expect(await store.detail(customer, welcome.ticket.id)).toEqual(before);
      expect(await store.detail(admin, welcome.ticket.id)).toEqual(adminBefore);
      expect((await store.list(admin, all)).total).toBe(0);
      expect(await store.viewWelcome(customer)).toEqual({ ticketId: welcome.ticket.id, changed: false });
      await store.reply(admin, welcome.ticket.id, reply());
      await store.read(customer, welcome.ticket.id, 2);
      expect((await store.welcomeList(admin, { page: 1, search: '' })).items[0]?.firstViewedAt).toBe(firstViewedAt);
      await expect(store.viewWelcome(other)).rejects.toMatchObject({ status: 404 });
      await expect(store.viewWelcome(admin)).rejects.toMatchObject({ status: 403 });
    });

    it('retains the first customer reply time after an admin contacts the welcome conversation', async () => {
      const welcome = await store.ensureWelcome(customer);
      await store.reply(admin, welcome.ticket.id, reply());
      expect((await store.list(admin, all)).total).toBe(1);
      const attachment = await image(), firstRequest = reply('');
      const first = await store.reply(customer, welcome.ticket.id, firstRequest, attachment);
      const inbox = await store.list(admin, all);
      expect(inbox).toMatchObject({ total: 1, unreadCount: 1 });
      expect(inbox.items[0]?.id).toBe(welcome.ticket.id);
      expect(first.message).not.toHaveProperty('kind');
      const report = (await store.welcomeList(admin, { page: 1, search: '' })).items[0]!;
      expect(report).toMatchObject({ firstViewedAt: null, firstReplyAt: first.message.createdAt });
      expect((await store.reply(customer, welcome.ticket.id, firstRequest, attachment)).created).toBe(false);
      await store.reply(customer, welcome.ticket.id, reply('Another question'));
      expect((await store.welcomeList(admin, { page: 1, search: '' })).items[0]).toEqual(report);
      await store.setStatus(admin, welcome.ticket.id, 'resolved');
      expect((await store.ensureWelcome(customer)).created).toBe(false);
      expect((await store.ensureWelcome(customer)).ticket.status).toBe('resolved');
      expect((await store.welcomeList(admin, { page: 1, search: '' })).items[0]).toEqual(report);
    });

    it('paginates and searches the welcome report independently of replies, viewing, and normal tickets', async () => {
      const people = Array.from({ length: 31 }, (_, index) => ({ ...customer, id: `recipient-${index}`, label: `Recipient ${index}`, email: `recipient-${index}@example.test` }));
      const welcomes = await Promise.all(people.map(person => store.ensureWelcome(person)));
      await store.create(customer, input());
      const page1 = await store.welcomeList(admin, { page: 1, search: '' }), page2 = await store.welcomeList(admin, { page: 2, search: '' });
      expect(page1.items).toHaveLength(30); expect(page2.items).toHaveLength(1);
      expect(page1.total).toBe(31); expect(page2.total).toBe(31);
      expect(new Set([...page1.items, ...page2.items].map(item => item.ticketId)).size).toBe(31);
      const person = people[0]!, welcome = welcomes[0]!;
      await store.viewWelcome(person); await store.reply(person, welcome.ticket.id, reply('Hello'));
      expect((await store.welcomeList(admin, { page: 1, search: '' })).items.map(item => item.ticketId)).toEqual(page1.items.map(item => item.ticketId));
      const matching = await store.welcomeList(admin, { page: 1, search: 'RECIPIENT-0@EXAMPLE.TEST' });
      expect(matching.total).toBe(1); expect(matching.items[0]?.ticketId).toBe(welcome.ticket.id);
      expect(await store.welcomeList(admin, { page: 3, search: '' })).toEqual({ items: [], total: 31 });
      await expect(store.welcomeList(admin, { page: 0, search: '' })).rejects.toMatchObject({ status: 400 });
    }, 20_000);

    it.skipIf(kind !== 'postgres')('persists the once-per-account welcome and its tracking through a restart', async () => {
      const welcome = await store.ensureWelcome(customer);
      await store.viewWelcome(customer); await store.reply(customer, welcome.ticket.id, reply('Hello'));
      await store.setStatus(admin, welcome.ticket.id, 'resolved');
      const report = await store.welcomeList(admin, { page: 1, search: '' });
      await store.close(); store = new PostgresSupportStore(database!, { searchPath: schema });
      const existing = await store.ensureWelcome(customer);
      expect(existing.created).toBe(false);
      expect(existing.ticket).toMatchObject({ id: welcome.ticket.id, status: 'resolved', messageCount: 2 });
      expect(existing.message.id).toBe(welcome.message.id);
      expect(await store.welcomeList(admin, { page: 1, search: '' })).toEqual(report);
    });

    it.skipIf(kind !== 'postgres')('rolls back welcome uniqueness and the ticket when the first message cannot be saved', async () => {
      const pg = store as PostgresSupportStore;
      await pg.pool.query("CREATE FUNCTION reject_test_welcome() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test welcome failure'; END; $$");
      await pg.pool.query('CREATE TRIGGER reject_test_welcome BEFORE INSERT ON kr_support_messages FOR EACH ROW EXECUTE FUNCTION reject_test_welcome()');
      await expect(store.ensureWelcome(customer)).rejects.toMatchObject({ status: 503 });
      expect((await store.list(customer, all)).total).toBe(0);
      expect((await store.welcomeList(admin, { page: 1, search: '' })).total).toBe(0);
      await pg.pool.query('DROP TRIGGER reject_test_welcome ON kr_support_messages');
      expect((await store.ensureWelcome(customer)).created).toBe(true);
    });

    it('keeps administrator reads invisible and customer receipts monotonic and bounded', async () => {
      const { ticket } = await store.create(customer, input());
      const before = await store.detail(customer, ticket.id);
      expect(await store.read(admin, ticket.id, 1)).toEqual({ ownerId: customer.id, changed: true });
      expect(await store.detail(customer, ticket.id)).toEqual(before);
      expect((await store.detail(admin, ticket.id)).ticket.unreadCount).toBe(0);
      await store.reply(admin, ticket.id, reply());
      expect((await store.detail(customer, ticket.id)).ticket.unreadCount).toBe(1);
      const activity = (await store.detail(admin, ticket.id)).ticket.updatedAt;
      expect(await store.read(customer, ticket.id, 99999)).toEqual({ ownerId: customer.id, changed: true });
      expect(await store.read(customer, ticket.id, 1)).toEqual({ ownerId: customer.id, changed: false });
      expect((await store.detail(admin, ticket.id)).ticket).toMatchObject({ customerReadSequence: 2, updatedAt: activity });
      expect((await store.detail(admin, ticket.id)).ticket.customerReadAt).toEqual(expect.any(String));
      await store.reply(admin, ticket.id, reply('A second response.'));
      expect((await store.detail(customer, ticket.id)).ticket.unreadCount).toBe(1);
      await expect(store.read(customer, ticket.id, -1)).rejects.toMatchObject({ status: 400 });
      await expect(store.read(customer, ticket.id, 1.5)).rejects.toMatchObject({ status: 400 });
    });

    it('deduplicates concurrent creates and replies and rejects changed retry payloads', async () => {
      const request = input();
      const created = await Promise.all(Array.from({ length: 8 }, () => store.create(customer, request)));
      expect(created.filter(result => result.created)).toHaveLength(1);
      expect(new Set(created.map(result => result.message.id)).size).toBe(1);
      await expect(store.create(customer, { ...request, subject: 'Changed subject' })).rejects.toMatchObject({ status: 409 });
      await expect(store.create(customer, { ...request, message: 'Changed message' })).rejects.toMatchObject({ status: 409 });
      await expect(store.create(customer, { ...request, clientMessageId: randomUUID() })).rejects.toMatchObject({ status: 409 });
      await expect(store.create(other, request)).rejects.toMatchObject({ status: 404 });
      const next = reply();
      const replies = await Promise.all(Array.from({ length: 8 }, () => store.reply(admin, request.clientTicketId, next)));
      expect(replies.filter(result => result.created)).toHaveLength(1);
      expect(new Set(replies.map(result => result.message.id)).size).toBe(1);
      await expect(store.reply(admin, request.clientTicketId, { ...next, message: 'Changed' })).rejects.toMatchObject({ status: 409 });
      await expect(store.reply(customer, request.clientTicketId, next)).rejects.toMatchObject({ status: 409 });
      const detail = await store.detail(customer, request.clientTicketId);
      expect(detail.messages.map(message => message.sequence)).toEqual([1, 2]);
      expect(detail.ticket.messageCount).toBe(2);
    });

    it('stores supported reply languages, defaults legacy creates to English, and rejects changed-language retries', async () => {
      const request = input();
      const english = await store.create(customer, request);
      expect(english.ticket.preferredLanguage).toBe('en');
      expect((await store.create(customer, { ...request, preferredLanguage: 'en' })).created).toBe(false);
      await expect(store.create(customer, { ...request, preferredLanguage: 'de' })).rejects.toMatchObject({ status: 409 });
      for (const preferredLanguage of SUPPORT_LANGUAGE_CODES) {
        const chosen = { ...input(), preferredLanguage };
        const created = await store.create(customer, chosen);
        expect(created.ticket.preferredLanguage).toBe(preferredLanguage);
        expect((await store.detail(admin, created.ticket.id)).ticket.preferredLanguage).toBe(preferredLanguage);
        expect((await store.list(customer, all)).items.find(ticket => ticket.id === created.ticket.id)?.preferredLanguage).toBe(preferredLanguage);
        expect((await store.create(customer, chosen)).created).toBe(false);
      }
      for (const preferredLanguage of ['', 'EN', 'en-US', 'unknown', null]) {
        await expect(store.create(customer, { ...input(), preferredLanguage } as unknown as SupportCreateInput)).rejects.toMatchObject({ status: 400 });
      }
    });

    it('serializes simultaneous unique messages without gaps and pages older messages', async () => {
      const { ticket } = await store.create(customer, input());
      const firstBatch = Array.from({ length: 30 }, (_, index) => reply(`Response ${index}`));
      const secondBatch = Array.from({ length: 24 }, (_, index) => reply(`Later response ${index}`));
      await Promise.all(firstBatch.map(message => store.reply(admin, ticket.id, message)));
      await Promise.all(secondBatch.map(message => store.reply(admin, ticket.id, message)));
      const newest = await store.detail(customer, ticket.id);
      expect(newest.ticket.messageCount).toBe(55);
      expect(newest.messages.map(message => message.sequence)).toEqual(Array.from({ length: 50 }, (_, index) => index + 6));
      expect(newest.nextBefore).toBe(6);
      const older = await store.detail(customer, ticket.id, newest.nextBefore!);
      expect(older.messages.map(message => message.sequence)).toEqual([1, 2, 3, 4, 5]);
      expect(older.nextBefore).toBeNull();
      expect((await store.detail(customer, ticket.id, 1)).messages).toEqual([]);
      await expect(store.detail(customer, ticket.id, -1)).rejects.toMatchObject({ status: 400 });
    }, 20_000);

    it('restricts status changes to admins and preserves admin replies and reopening', async () => {
      await expect(store.create(admin, input())).rejects.toMatchObject({ status: 403 });
      const request = input(), { ticket } = await store.create(customer, request);
      await expect(store.setStatus(customer, ticket.id, 'resolved')).rejects.toMatchObject({ status: 403 });
      await store.setStatus(admin, ticket.id, 'resolved');
      await store.create(customer, request);
      expect((await store.detail(customer, ticket.id)).ticket.status).toBe('resolved');
      await store.reply(admin, ticket.id, reply());
      expect((await store.detail(customer, ticket.id)).ticket.status).toBe('resolved');
      for (const person of [customer, other]) {
        await expect(store.setStatus(person, ticket.id, 'open')).rejects.toMatchObject({ status: 403 });
        await expect(store.setStatus(person, randomUUID(), 'open')).rejects.toMatchObject({ status: 403 });
      }
      await expect(store.reply(customer, ticket.id, reply('Another question'))).rejects.toMatchObject({ status: 403, code: 'SUPPORT_TICKET_RESOLVED' });
      expect(await store.setStatus(admin, ticket.id, 'open')).toEqual({ ownerId: customer.id, changed: true });
      expect(await store.setStatus(admin, ticket.id, 'open')).toEqual({ ownerId: customer.id, changed: false });
      await store.reply({ ...customer, label: 'Updated label', email: 'updated@example.test' }, ticket.id, reply('Another question'));
      expect((await store.detail(admin, ticket.id)).ticket).toMatchObject({ status: 'open', ownerLabel: customer.label, ownerEmail: customer.email });
    });

    it('keeps resolved history readable and rejects new customer text/images without changing messages, receipts, or unread counts', async () => {
      const attachment = await image(), request = { ...input(), preferredLanguage: 'vi' as const };
      const { ticket, message: first } = await store.create(customer, request, attachment);
      const textRequest = reply('Sent before resolution'), imageRequest = reply('');
      const text = await store.reply(customer, ticket.id, textRequest);
      const picture = await store.reply(customer, ticket.id, imageRequest, attachment);
      await store.reply(admin, ticket.id, reply());
      await store.read(admin, ticket.id, 3); await store.read(customer, ticket.id, 4);
      expect(await store.setStatus(admin, ticket.id, 'resolved')).toEqual({ ownerId: customer.id, changed: true });
      const before = await store.detail(admin, ticket.id), customerBefore = await store.detail(customer, ticket.id);
      const expected = { status: 403, code: 'SUPPORT_TICKET_RESOLVED', message: 'This ticket is resolved. Create a new ticket for more help.' };
      await expect(store.reply(customer, ticket.id, reply('New message'))).rejects.toMatchObject(expected);
      await expect(store.reply(customer, ticket.id, reply(''), attachment)).rejects.toMatchObject(expected);
      await expect(store.reply(other, ticket.id, reply('New message'))).rejects.toMatchObject({ status: 404 });
      await expect(store.reply(other, ticket.id, reply(''), attachment)).rejects.toMatchObject({ status: 404 });
      await expect(store.reply(customer, randomUUID(), reply('New message'))).rejects.toMatchObject({ status: 404 });
      expect(await store.image(customer, ticket.id, picture.message.id)).toEqual(attachment);
      expect(await store.create(customer, request, attachment)).toMatchObject({ created: false, message: { id: first.id }, ticket: { status: 'resolved' } });
      expect(await store.reply(customer, ticket.id, textRequest)).toMatchObject({ created: false, message: { id: text.message.id }, ticket: { status: 'resolved' } });
      expect(await store.reply(customer, ticket.id, imageRequest, attachment)).toMatchObject({ created: false, message: { id: picture.message.id }, ticket: { status: 'resolved' } });
      await expect(store.reply(customer, ticket.id, { ...textRequest, message: 'Changed retry' })).rejects.toMatchObject({ status: 409 });
      await expect(store.reply(customer, ticket.id, imageRequest, await image('#abcdef'))).rejects.toMatchObject({ status: 409 });
      expect(await store.detail(admin, ticket.id)).toEqual(before);
      expect(await store.detail(customer, ticket.id)).toEqual(customerBefore);
      if (kind === 'postgres') {
        expect(Number((await (store as PostgresSupportStore).pool.query('SELECT count(*) FROM kr_support_images')).rows[0].count)).toBe(2);
      }
    });

    it.skipIf(kind !== 'postgres')('serializes resolution against concurrent customer text and image replies without reopening', async () => {
      const attachment = await image();
      for (let index = 0; index < 6; index++) {
        const { ticket } = await store.create(customer, input());
        const attemptedImage = index % 2 === 0 ? attachment : undefined;
        const [resolution, response] = await Promise.allSettled([
          store.setStatus(admin, ticket.id, 'resolved'),
          store.reply(customer, ticket.id, reply(attemptedImage ? '' : 'Concurrent message'), attemptedImage),
        ]);
        expect(resolution.status).toBe('fulfilled');
        if (response.status === 'fulfilled') expect(response.value.ticket.status).toBe('open');
        else expect(response.reason).toMatchObject({ status: 403, code: 'SUPPORT_TICKET_RESOLVED' });
        const detail = await store.detail(admin, ticket.id);
        expect(detail.ticket.status).toBe('resolved');
        expect(detail.ticket.messageCount).toBe(response.status === 'fulfilled' ? 2 : 1);
        const images = await (store as PostgresSupportStore).pool.query('SELECT count(*) FROM kr_support_images i JOIN kr_support_messages m ON m.id=i.message_id WHERE m.ticket_id=$1', [ticket.id]);
        expect(Number(images.rows[0].count)).toBe(response.status === 'fulfilled' && attemptedImage ? 1 : 0);
        await expect(store.reply(customer, ticket.id, reply('After resolution'))).rejects.toMatchObject({ status: 403, code: 'SUPPORT_TICKET_RESOLVED' });
      }
    }, 20_000);

    it('keeps global unread totals independent of search, pagination, and status', async () => {
      const tickets = await Promise.all(Array.from({ length: 31 }, (_, index) => store.create(customer, input(`Question ${index}`))));
      await store.create(other, input('Another customer'));
      await store.setStatus(admin, tickets[0]!.ticket.id, 'resolved');
      const page = await store.list(admin, { ...all, status: 'open' });
      expect(page.items).toHaveLength(30); expect(page.total).toBe(31); expect(page.unreadCount).toBe(32);
      expect((await store.list(admin, { ...all, page: 2, status: 'open' })).items).toHaveLength(1);
      const empty = await store.list(admin, { ...all, page: 100, search: 'First Customer' });
      expect(empty).toEqual({ items: [], total: 31, unreadCount: 32 });
      expect((await store.list(customer, { ...all, search: 'First Customer' })).total).toBe(0);
      expect((await store.list(customer, all)).total).toBe(31);
      await store.read(admin, tickets[0]!.ticket.id, 1);
      expect((await store.list(admin, { ...all, search: 'No matching tickets' })).unreadCount).toBe(31);
      await store.reply(admin, tickets[1]!.ticket.id, reply());
      expect((await store.list(customer, { ...all, status: 'resolved' })).unreadCount).toBe(1);
      expect((await store.list(other, all)).unreadCount).toBe(0);
    }, 20_000);

    it('validates bounds and trims accepted input before storing it', async () => {
      await expect(store.create(customer, { ...input(), subject: 'x'.repeat(161) })).rejects.toMatchObject({ status: 400 });
      await expect(store.create(customer, { ...input(), message: 'x'.repeat(10001) })).rejects.toMatchObject({ status: 400 });
      await expect(store.create(customer, { ...input(), message: '   ' })).rejects.toMatchObject({ status: 400 });
      const { ticket, message } = await store.create(customer, { ...input(), subject: '  Subject  ', message: '  Hello  ' });
      expect(ticket.subject).toBe('Subject'); expect(message.body).toBe('Hello');
      await expect(store.reply(customer, ticket.id, reply('x'.repeat(10001)))).rejects.toMatchObject({ status: 400 });
      await expect(store.list(customer, { ...all, page: 0 })).rejects.toMatchObject({ status: 400 });
      expect((await store.detail(customer, ticket.id)).ticket.messageCount).toBe(1);
    });

    it('stores a quoted copy with a reply and rejects quotes from another ticket', async () => {
      const first = await store.create(customer, input());
      const long = await store.reply(admin, first.ticket.id, reply('x'.repeat(400)));
      const quoted = await store.reply(customer, first.ticket.id, { ...reply('Thanks'), replyToMessageId: long.message.id });
      expect(quoted.message.replyTo).toEqual({ id: long.message.id, sequence: 2, sender: 'admin', body: 'x'.repeat(280) });
      const withImage = await store.reply(admin, first.ticket.id, reply(''), await image());
      const imageQuote = await store.reply(customer, first.ticket.id, { ...reply('Got it'), replyToMessageId: withImage.message.id });
      expect(imageQuote.message.replyTo).toMatchObject({ id: withImage.message.id, body: '', image: { mimeType: 'image/webp' } });
      const second = await store.create(customer, input('Another'));
      await expect(store.reply(customer, first.ticket.id, { ...reply('No'), replyToMessageId: second.message.id })).rejects.toMatchObject({ status: 400, code: 'SUPPORT_REPLY_UNAVAILABLE' });
      const detail = await store.detail(customer, first.ticket.id);
      expect(detail.messages.map(message => message.replyTo?.id ?? null)).toEqual([null, null, long.message.id, null, withImage.message.id]);
    });

    it('keeps one reaction per side and emoji in first-added order, enforcing ownership and resolution', async () => {
      const { ticket, message } = await store.create(customer, input());
      const added = await store.react(admin, ticket.id, message.id, { emoji: 'bulb', active: true });
      expect(added).toMatchObject({ ownerId: customer.id, changed: true, reactions: [{ emoji: 'bulb', sender: 'admin' }], added: { emoji: 'bulb', sender: 'admin' } });
      const again = await store.react(admin, ticket.id, message.id, { emoji: 'bulb', active: true });
      expect(again.changed).toBe(false); expect(again.added).toBeUndefined();
      await store.react(customer, ticket.id, message.id, { emoji: 'thumbs_up', active: true });
      await store.react(customer, ticket.id, message.id, { emoji: 'bulb', active: true });
      expect((await store.detail(admin, ticket.id)).messages[0]!.reactions).toEqual([
        { emoji: 'bulb', sender: 'admin' }, { emoji: 'thumbs_up', sender: 'customer' }, { emoji: 'bulb', sender: 'customer' },
      ]);
      const removed = await store.react(customer, ticket.id, message.id, { emoji: 'thumbs_up', active: false });
      expect(removed).toMatchObject({ changed: true, reactions: [{ emoji: 'bulb', sender: 'admin' }, { emoji: 'bulb', sender: 'customer' }] });
      expect((await store.react(customer, ticket.id, message.id, { emoji: 'thumbs_up', active: false })).changed).toBe(false);
      await expect(store.react(other, ticket.id, message.id, { emoji: 'check', active: true })).rejects.toMatchObject({ status: 404 });
      await expect(store.react(customer, ticket.id, randomUUID(), { emoji: 'check', active: true })).rejects.toMatchObject({ status: 404, code: 'SUPPORT_MESSAGE_NOT_FOUND' });
      await expect(store.react(customer, ticket.id, message.id, { emoji: 'eyes' as never, active: true })).rejects.toMatchObject({ status: 400 });
      // Concurrent identical requests add one reaction.
      const together = await Promise.all(Array.from({ length: 6 }, () => store.react(admin, ticket.id, message.id, { emoji: 'check', active: true })));
      expect(together.filter(result => result.added)).toHaveLength(1);
      // Reactions neither reorder the inbox nor count as unread.
      expect((await storedTicket(ticket.id)).updatedAt).toBe(ticket.updatedAt);
      expect((await store.list(customer, all)).unreadCount).toBe(0);
      await store.setStatus(admin, ticket.id, 'resolved');
      await expect(store.react(customer, ticket.id, message.id, { emoji: 'check', active: true })).rejects.toMatchObject({ status: 403, code: 'SUPPORT_TICKET_RESOLVED' });
      expect((await store.react(admin, ticket.id, message.id, { emoji: 'cross', active: true })).changed).toBe(true);
    });

    it('stores one private image per message and enforces ownership on every image read', async () => {
      const attachment = await image();
      const created = await store.create(customer, { ...input(), message: '' }, attachment);
      expect(created.ticket.lastMessage).toBe('Image');
      expect(created.message.image).toMatchObject({ mimeType: 'image/webp', width: 20, height: 12, byteSize: attachment.bytes.length });
      expect(created.message).not.toHaveProperty('imageHash');
      expect(JSON.stringify(created.message)).not.toContain('sha256');
      for (const person of [customer, admin]) expect(await store.image(person, created.ticket.id, created.message.id)).toEqual(attachment);
      await expect(store.image(other, created.ticket.id, created.message.id)).rejects.toMatchObject({ status: 404 });
      await expect(store.image(customer, randomUUID(), created.message.id)).rejects.toMatchObject({ status: 404 });
      await expect(store.image(customer, created.ticket.id, randomUUID())).rejects.toMatchObject({ status: 404 });
      const adminImage = await store.reply(admin, created.ticket.id, reply(''), attachment);
      expect(adminImage.message).toMatchObject({ sender: 'admin', body: '', image: { mimeType: 'image/webp' } });
      expect(await store.image(customer, created.ticket.id, adminImage.message.id)).toEqual(attachment);
      await expect(store.image(other, created.ticket.id, adminImage.message.id)).rejects.toMatchObject({ status: 404 });
      const text = await store.reply(admin, created.ticket.id, reply());
      await expect(store.image(customer, created.ticket.id, text.message.id)).rejects.toMatchObject({ status: 404 });
      const sent = await store.reply(customer, created.ticket.id, reply('Here is the next view.'), attachment);
      expect(sent.message).toMatchObject({ body: 'Here is the next view.', image: created.message.image && { mimeType: 'image/webp' } });
      expect(await store.image(admin, created.ticket.id, sent.message.id)).toEqual(attachment);
      if (kind === 'postgres') {
        const pg = store as PostgresSupportStore;
        const messages = await pg.pool.query('SELECT data FROM kr_support_messages');
        expect(messages.rows.every(row => !('bytes' in row.data) && !('bytes' in (row.data.image ?? {})))).toBe(true);
        expect(Number((await pg.pool.query('SELECT count(*) FROM kr_support_images')).rows[0].count)).toBe(3);
      }
    });

    it.each([customer, admin])('includes image content in retry conflicts and serializes concurrent image sends (sender=$id)', async sender => {
      const attachment = await image(), changed = await image('#ff0000');
      const request = { ...input(), message: 'Screenshot attached' };
      const creates = await Promise.all(Array.from({ length: 6 }, () => store.create(customer, request, attachment)));
      expect(creates.filter(result => result.created)).toHaveLength(1);
      const { ticket } = creates[0]!;
      await expect(store.create(customer, request, changed)).rejects.toMatchObject({ status: 409 });
      await expect(store.create(customer, request)).rejects.toMatchObject({ status: 409 });
      const next = reply('');
      const replies = await Promise.all(Array.from({ length: 6 }, () => store.reply(sender, ticket.id, next, attachment)));
      expect(replies.filter(result => result.created)).toHaveLength(1);
      await expect(store.reply(sender, ticket.id, next, changed)).rejects.toMatchObject({ status: 409 });
      await expect(store.reply(sender, ticket.id, { ...next, message: 'Changed caption' }, attachment)).rejects.toMatchObject({ status: 409 });
      expect((await store.detail(customer, ticket.id)).messages.map(message => message.sequence)).toEqual([1, 2]);
      if (kind === 'postgres') expect(Number((await (store as PostgresSupportStore).pool.query('SELECT count(*) FROM kr_support_images')).rows[0].count)).toBe(2);
    });

    it.skipIf(kind !== 'postgres')('rolls back ticket, message, and image writes together when image persistence fails', async () => {
      const pg = store as PostgresSupportStore;
      await pg.pool.query(`CREATE FUNCTION reject_test_image() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test image failure'; END; $$`);
      const reject = () => pg.pool.query('CREATE TRIGGER reject_test_image BEFORE INSERT ON kr_support_images FOR EACH ROW EXECUTE FUNCTION reject_test_image()');
      const accept = () => pg.pool.query('DROP TRIGGER reject_test_image ON kr_support_images');
      const request = input(), attachment = await image();
      await reject();
      await expect(store.create(customer, request, attachment)).rejects.toMatchObject({ status: 503 });
      expect((await store.list(customer, all)).total).toBe(0);
      for (const table of ['kr_support_messages', 'kr_support_images']) expect(Number((await pg.pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count)).toBe(0);
      await accept();
      const created = await store.create(customer, request, attachment);
      await reject();
      for (const sender of [customer, admin]) await expect(store.reply(sender, created.ticket.id, reply(''), attachment)).rejects.toMatchObject({ status: 503 });
      expect((await store.detail(customer, created.ticket.id)).ticket.messageCount).toBe(1);
      for (const table of ['kr_support_messages', 'kr_support_images']) expect(Number((await pg.pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count)).toBe(1);
    });

    it.skipIf(kind !== 'postgres')('retains committed state and private cursors across a store restart', async () => {
      const attachment = await image();
      const { ticket, message } = await store.create(customer, { ...input(), preferredLanguage: 'ja' }, attachment);
      await store.reply(admin, ticket.id, reply()); await store.read(admin, ticket.id, 1); await store.read(customer, ticket.id, 2);
      const before = await store.detail(admin, ticket.id);
      await store.close(); store = new PostgresSupportStore(database!, { searchPath: schema });
      await store.health();
      expect(await store.detail(admin, ticket.id)).toEqual(before);
      expect(before.ticket.preferredLanguage).toBe('ja');
      expect(await store.image(customer, ticket.id, message.id)).toEqual(attachment);
      expect((await store.detail(customer, ticket.id)).ticket.unreadCount).toBe(0);
    });

    it.skipIf(kind !== 'postgres')('reads legacy ticket JSON as English and preserves create replay compatibility without a migration', async () => {
      const request = input(), { ticket } = await store.create(customer, request);
      await (store as PostgresSupportStore).pool.query("UPDATE kr_support_tickets SET data=data-'preferredLanguage' WHERE id=$1", [ticket.id]);
      await store.close(); store = new PostgresSupportStore(database!, { searchPath: schema });
      for (const person of [customer, admin]) {
        expect((await store.detail(person, ticket.id)).ticket.preferredLanguage).toBe('en');
        expect((await store.list(person, all)).items[0]?.preferredLanguage).toBe('en');
      }
      expect((await store.create(customer, request)).created).toBe(false);
      expect((await store.create(customer, { ...request, preferredLanguage: 'en' })).created).toBe(false);
      await expect(store.create(customer, { ...request, preferredLanguage: 'fr' })).rejects.toMatchObject({ status: 409 });
      const stored = await (store as PostgresSupportStore).pool.query('SELECT data FROM kr_support_tickets WHERE id=$1', [ticket.id]);
      expect(stored.rows[0].data).not.toHaveProperty('preferredLanguage');
    });
  });
}

describe('support configuration', () => {
  it('returns a clear unavailable error when no durable database is configured', async () => {
    const store = new PostgresSupportStore('');
    try {
      expect(store.configured).toBe(false);
      await expect(store.health()).rejects.toMatchObject({ status: 503, code: 'SUPPORT_UNAVAILABLE' });
      await expect(store.create(customer, input())).rejects.toMatchObject({ status: 503 });
    } finally { await store.close(); }
  });
  it('never implicitly selects ephemeral memory storage, including under tests', async () => {
    const store = createSupportStore();
    try { expect(store).toBeInstanceOf(PostgresSupportStore); } finally { await store.close(); }
  });
});
