#!/usr/bin/env node
//
// check-ticket-charged — pins what the ticket webhook writes as
// {Charged (this ticket)}, and that working it out can never cost a ticket.
//
// Run:  node scripts/check-ticket-charged.js   (or `npm run check:charged`)
//
// TWO HALVES.
//   1. The rule (lib/ticketCharged.js), case by case: an order's tickets add
//      up to exactly what was paid, and anything that does not line up is
//      null, never a guess.
//   2. The REAL webhook handler, run against a made-up Stripe and Airtable
//      (nothing leaves this machine). It asserts the property that matters:
//      whatever happens to the income figure (Stripe's lines unreadable, lines
//      that do not line up, Airtable refusing the new fields), every ticket
//      of the order is still created, once.
//
// Exit 1 on any failure.

const Module = require('module');
const path = require('path');

let pass = 0;
const fails = [];
function ok(desc, cond) {
    if (cond) { pass += 1; console.log(`  ok    ${desc}`); } else { fails.push(desc); console.log(`  FAIL  ${desc}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const { spreadMinor, chargedPerEntry, chargedForSession, CHARGED_FIELD_ID, REFUNDED_FIELD_ID } = require('../lib/ticketCharged.js');
const sum = (l) => l.reduce((t, x) => t + x, 0);
const price = (quantity, amountTotal, name = 'Glow London Show 1 (Saturday 12th Dec 2026, 4:00pm)') => ({ name, quantity, amountTotal });
const fee = (quantity, amountTotal) => ({ name: 'Booking Fee', quantity, amountTotal });

console.log('\n1. The rule');
ok('four £24.50 tickets with a £1.50 fee each are £26.00 each',
    same(chargedPerEntry({ lines: [price(4, 9800), fee(4, 600)], entries: [{ quantity: 4 }], amountTotal: 10400 }), [[2600, 2600, 2600, 2600]]));
ok('two ticket types keep their own price and fee',
    same(chargedPerEntry({ lines: [price(2, 4900), price(1, 1400), fee(2, 300), fee(1, 100)], entries: [{ quantity: 2 }, { quantity: 1 }], amountTotal: 6700 }), [[2600, 2600], [1500]]));
ok('a free type beside a paid one has no fee line of its own',
    same(chargedPerEntry({ lines: [price(1, 500), price(2, 0), fee(1, 100)], entries: [{ quantity: 1 }, { quantity: 2 }], amountTotal: 600 }), [[600], [0, 0]]));
ok('a ticket with no booking fee is its price',
    same(chargedPerEntry({ lines: [price(3, 3300)], entries: [{ quantity: 3 }], amountTotal: 3300 }), [[1100, 1100, 1100]]));
ok('a promotion code comes off (line totals are after the discount)',
    same(chargedPerEntry({ lines: [price(2, 4410), fee(2, 270)], entries: [{ quantity: 2 }], amountTotal: 4680 }), [[2340, 2340]]));
ok('an odd penny goes to the first ticket, and the order still adds up',
    same(chargedPerEntry({ lines: [price(3, 1000)], entries: [{ quantity: 3 }], amountTotal: 1000 }), [[334, 333, 333]]));
ok('a companion ticket\'s £0 line is set aside',
    same(chargedPerEntry({ lines: [price(1, 2450), fee(1, 150), price(1, 0)], entries: [{ quantity: 1 }], companion: true, amountTotal: 2600 }), [[2600]]));
ok('…and a companion asked for with no line of its own is still worked out',
    same(chargedPerEntry({ lines: [price(1, 2450), fee(1, 150)], entries: [{ quantity: 1 }], companion: true, amountTotal: 2600 }), [[2600]]));
ok('an extra last line that is NOT free is not a companion: null',
    chargedPerEntry({ lines: [price(1, 2450), fee(1, 150), price(1, 500)], entries: [{ quantity: 1 }], companion: true, amountTotal: 3100 }) === null);
ok('…even with no order total to catch it',
    chargedPerEntry({ lines: [price(1, 2450), fee(1, 150), price(1, 500)], entries: [{ quantity: 1 }], companion: true }) === null
    && chargedPerEntry({ lines: [price(1, 2450), fee(1, 150), price(2, 0)], entries: [{ quantity: 1 }], companion: true }) === null);
ok('an extra line with no companion asked for: null',
    chargedPerEntry({ lines: [price(1, 2450), price(1, 0)], entries: [{ quantity: 1 }], amountTotal: 2450 }) === null);
ok('quantities that disagree: null',
    chargedPerEntry({ lines: [price(3, 7350)], entries: [{ quantity: 4 }], amountTotal: 7350 }) === null);
ok('a fee line that cannot be placed (two paid types, one fee line): null',
    chargedPerEntry({ lines: [price(1, 1000), price(1, 1200), fee(1, 150)], entries: [{ quantity: 1 }, { quantity: 1 }], amountTotal: 2350 }) === null);
ok('a fee line for a different number of tickets: null',
    chargedPerEntry({ lines: [price(2, 2000), fee(1, 150)], entries: [{ quantity: 2 }], amountTotal: 2150 }) === null);
ok('lines that do not add up to what was paid: null',
    chargedPerEntry({ lines: [price(2, 2000), fee(2, 300)], entries: [{ quantity: 2 }], amountTotal: 2500 }) === null);
ok('no ticket types, or no lines: null',
    chargedPerEntry({ lines: [price(1, 100)], entries: [], amountTotal: 100 }) === null && chargedPerEntry({ lines: null, entries: [{ quantity: 1 }] }) === null);
ok('a line with a broken amount: null',
    chargedPerEntry({ lines: [{ name: 'Glow', quantity: 1, amountTotal: undefined }], entries: [{ quantity: 1 }] }) === null);
ok('"booking fee" is matched whole, whatever its case', same(chargedPerEntry({ lines: [price(1, 1000), { name: ' booking FEE ', quantity: 1, amountTotal: 100 }], entries: [{ quantity: 1 }], amountTotal: 1100 }), [[1100]])
    && same(chargedPerEntry({ lines: [price(1, 1000, 'Booking Fee Festival')], entries: [{ quantity: 1 }], amountTotal: 1000 }), [[1000]]));
ok('more than 100 lines (has_more) is not worked out', chargedForSession({ amount_total: 100, metadata: {} }, [{ quantity: 1 }], { data: [{ description: 'Glow', quantity: 1, amount_total: 100 }], has_more: true }) === null);
{
    // The property, over random orders built the way the checkout builds them.
    let seed = 20261222; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let bad = 0;
    for (let n = 0; n < 2000; n += 1) {
        const types = 1 + Math.floor(rnd() * 3);
        const entries = []; const prices = []; const fees = [];
        for (let t = 0; t < types; t += 1) {
            const q = 1 + Math.floor(rnd() * 6); const unit = rnd() < 0.15 ? 0 : 500 + Math.floor(rnd() * 3000); const f = unit && rnd() < 0.8 ? 50 + Math.floor(rnd() * 250) : 0;
            const off = rnd() < 0.2 ? Math.floor(unit * q * 0.1) : 0; // a promotion code on this line
            entries.push({ quantity: q }); prices.push(price(q, unit * q - off)); if (f) fees.push({ t, line: fee(q, f * q) });
        }
        // The checkout adds a fee line only for a type with a fee; the rule can place them when every paid type has one, or every type has one.
        const lines = [...prices, ...fees.map((x) => x.line)]; const companion = rnd() < 0.2; if (companion) lines.push(price(1, 0));
        const total = sum(lines.map((l) => l.amountTotal));
        const out = chargedPerEntry({ lines, entries, companion, amountTotal: total });
        if (out === null) continue; // not placeable: blank, which is allowed
        if (sum(out.map(sum)) !== total) bad += 1;
        if (out.some((u, i) => u.length !== entries[i].quantity || u.some((m) => !Number.isInteger(m) || m < 0) || Math.max(...u) - Math.min(...u) > 1)) bad += 1;
    }
    ok('over 2,000 random orders: the tickets add up to what was paid, whole pence, a type\'s tickets within a penny of each other', bad === 0);
    ok('spreadMinor shares to the penny', same(spreadMinor(100, [1, 1, 1]), [34, 33, 33]) && same(spreadMinor(0, [1, 1]), [0, 0]) && same(spreadMinor(5, [0, 0]), [3, 2]));
}

// ── 2. the real handler, against a made-up Stripe and Airtable ───────────────
const state = {};
function reset(over = {}) {
    Object.assign(state, {
        created: [],            // every Tickets row Airtable accepted
        posts: [],              // every POST to Tickets, accepted or not
        sendTickets: 0,
        existingTickets: 0,
        lineItems: { data: [], has_more: false },
        lineItemsThrows: false,
        refuseIncome: false,    // Airtable answers 422 to a row carrying the income fields
        refuseAll: 0,           // HTTP status Airtable answers to every ticket row (0 = accept)
        listLineItemsCalls: 0,
    }, over);
}
const TICKETS = 'tblTICKETS'; const SEND = 'tblSEND';
process.env.AIRTABLE_BASE_ID = 'appTEST'; process.env.AIRTABLE_TABLE_ID = TICKETS; process.env.AIRTABLE_SEND_TICKETS_TABLE_ID = SEND;
process.env.AIRTABLE_API_KEY = 'test'; process.env.STRIPE_TICKET_SECRET_KEY = 'test'; process.env.STRIPE_TICKET_WEBHOOK_SECRET = 'test';
const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const fakeFetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET') return answer(200, { records: url.includes(`/${TICKETS}?`) ? Array(state.existingTickets).fill({ id: 'recX' }) : [] });
    if (method === 'POST' && url.endsWith(`/${SEND}`)) { state.sendTickets += 1; return answer(200, { id: 'recSEND' }); }
    if (method === 'POST' && url.endsWith(`/${TICKETS}`)) {
        const fields = JSON.parse(opts.body).fields; state.posts.push(fields);
        if (state.refuseAll) return answer(state.refuseAll, { error: 'refused' });
        if (state.refuseIncome && (CHARGED_FIELD_ID in fields || REFUNDED_FIELD_ID in fields)) return answer(422, { error: { type: 'UNKNOWN_FIELD_NAME' } });
        state.created.push(fields); return answer(200, { id: `rec${state.created.length}` });
    }
    return answer(200, {});
};
const fakeStripe = () => ({
    webhooks: { constructEvent: (raw) => JSON.parse(raw.toString()) },
    paymentIntents: { retrieve: async () => ({ latest_charge: { balance_transaction: { fee: 139, exchange_rate: null, currency: 'gbp' } } }) },
    checkout: { sessions: { listLineItems: async () => { state.listLineItemsCalls += 1; if (state.lineItemsThrows) throw new Error('Stripe is down'); return state.lineItems; } } },
});
class FakeAirtable { base() { return () => ({ select: () => ({ all: async () => [] }) }); } }
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
    if (request === 'node-fetch') return fakeFetch;
    if (request === 'stripe') return fakeStripe;
    if (request === 'airtable') return FakeAirtable;
    return realLoad.call(this, request, ...rest);
};
const handler = require(path.join(__dirname, '..', 'api', 'stripe-ticket-webhook.js'));
const quiet = async (fn) => { const { log, error } = console; console.log = () => {}; console.error = () => {}; try { return await fn(); } finally { console.log = log; console.error = error; } };
async function deliver(session) {
    const body = Buffer.from(JSON.stringify({ type: 'checkout.session.completed', data: { object: session } }));
    const req = { method: 'POST', headers: { 'stripe-signature': 'x' }, [Symbol.asyncIterator]: async function* gen() { yield body; } };
    const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } };
    await quiet(() => handler(req, res));
    return res;
}
const order = (over = {}, meta = {}) => ({
    id: 'cs_test_1', amount_total: 10400, payment_intent: 'pi_1',
    metadata: {
        eventName: 'Glow London Show 1', firstName: 'A', surname: 'B', attendeeEmail: 'a@example.com', phone: '', postcode: '',
        dateTime: '', venueAddress: '', currency: 'GBP', mailingListOptIn: 'false', companionTicket: 'false', companionTicketData: '',
        ticketsData: JSON.stringify([{ eventId: 'recEVENTAAAAAAAAAA', quantity: 4, ticketType: 'General Admission' }]), ...meta,
    },
    ...over,
});
const FOUR = { data: [{ description: 'Glow London Show 1', quantity: 4, amount_total: 9800 }, { description: 'Booking Fee', quantity: 4, amount_total: 600 }], has_more: false };

(async () => {
    console.log('\n2. The webhook itself');
    reset({ lineItems: FOUR });
    let res = await deliver(order());
    ok('an ordinary order: four tickets, each charged £26.00 with nothing refunded',
        res.code === 200 && state.created.length === 4 && state.created.every((f) => f[CHARGED_FIELD_ID] === 26 && f[REFUNDED_FIELD_ID] === 0));
    ok('…and {Amount Paid} is still the whole order\'s total on each, as before', state.created.every((f) => f['Amount Paid'] === 104));
    ok('…written by field id, with every field the tickets always had',
        state.created.every((f) => ['Event Name', 'First Name', 'Surname', 'Email', 'Stripe Session ID', 'Status', 'Currency', 'Ticket Number', 'Stripe Fees'].every((k) => k in f)));
    ok('…one Send Tickets row, one read of the lines', state.sendTickets === 1 && state.listLineItemsCalls === 1);

    reset({ lineItems: FOUR, lineItemsThrows: true });
    res = await deliver(order());
    ok('Stripe\'s lines unreadable: all four tickets are still made, with no charge written',
        res.code === 200 && state.created.length === 4 && state.created.every((f) => !(CHARGED_FIELD_ID in f) && !(REFUNDED_FIELD_ID in f)));

    reset({ lineItems: { data: [{ description: 'Glow', quantity: 3, amount_total: 9800 }], has_more: false } });
    res = await deliver(order());
    ok('lines that do not line up: all four tickets are still made, with no charge written (never a guess)',
        res.code === 200 && state.created.length === 4 && state.created.every((f) => !(CHARGED_FIELD_ID in f)));

    reset({ lineItems: FOUR, refuseIncome: true });
    res = await deliver(order());
    ok('Airtable refuses the income fields (422): each ticket is made again without them, once each',
        res.code === 200 && state.created.length === 4 && state.posts.length === 8 && state.created.every((f) => !(CHARGED_FIELD_ID in f) && f['Stripe Session ID'] === 'cs_test_1'));

    reset({ lineItems: FOUR, refuseAll: 422, lineItemsThrows: true });
    res = await deliver(order());
    ok('a ticket Airtable refuses for another reason still fails as it always did (500, so Stripe tries again), with no second try',
        res.code === 500 && state.created.length === 0 && state.posts.length === 4);

    reset({ lineItems: FOUR, refuseAll: 503 });
    res = await deliver(order());
    ok('Airtable unavailable (503) is never retried without the fields: a row that may have landed is not sent twice',
        res.code === 500 && state.posts.length === 4);

    reset({ lineItems: FOUR, existingTickets: 1 });
    res = await deliver(order());
    ok('a second delivery of the same order makes nothing and reads no lines',
        res.code === 200 && state.created.length === 0 && state.listLineItemsCalls === 0 && res.body && res.body.skipped === 'tickets already exist');

    reset({ lineItems: { data: [{ description: 'Glow', quantity: 1, amount_total: 2450 }, { description: 'Booking Fee', quantity: 1, amount_total: 150 }, { description: 'Glow', quantity: 1, amount_total: 0 }], has_more: false } });
    res = await deliver(order({ amount_total: 2600 }, {
        ticketsData: JSON.stringify([{ eventId: 'recEVENTAAAAAAAAAA', quantity: 1, ticketType: 'Accessible' }]),
        companionTicket: 'true', companionTicketData: JSON.stringify({ eventId: 'recCOMPANIONAAAAAA', ticketType: 'Access Companion' }),
    }));
    const companion = state.created.find((f) => f['Event Name'][0] === 'recCOMPANIONAAAAAA'); const main = state.created.find((f) => f['Event Name'][0] === 'recEVENTAAAAAAAAAA');
    ok('an order with a companion: the ticket is £26.00 and the companion £0.00',
        res.code === 200 && state.created.length === 2 && main && main[CHARGED_FIELD_ID] === 26 && companion && companion[CHARGED_FIELD_ID] === 0);

    reset({ lineItems: { data: [{ description: 'Glow', quantity: 2, amount_total: 4900 }, { description: 'Glow', quantity: 1, amount_total: 1400 }, { description: 'Booking Fee', quantity: 2, amount_total: 300 }, { description: 'Booking Fee', quantity: 1, amount_total: 100 }], has_more: false } });
    res = await deliver(order({ amount_total: 6700 }, { ticketsData: JSON.stringify([{ eventId: 'recEVENTAAAAAAAAAA', quantity: 2, ticketType: 'GA' }, { eventId: 'recEVENTBBBBBBBBBB', quantity: 1, ticketType: 'Concession' }]) }));
    const a = state.created.filter((f) => f['Event Name'][0] === 'recEVENTAAAAAAAAAA'); const b = state.created.filter((f) => f['Event Name'][0] === 'recEVENTBBBBBBBBBB');
    ok('two ticket types: each ticket carries its OWN type\'s charge',
        a.length === 2 && a.every((f) => f[CHARGED_FIELD_ID] === 26) && b.length === 1 && b[0][CHARGED_FIELD_ID] === 15);
    ok('…and the order\'s tickets add up to what was paid', Math.round(state.created.reduce((t, f) => t + f[CHARGED_FIELD_ID], 0) * 100) === 6700);

    const src = require('fs').readFileSync(path.join(__dirname, '..', 'api', 'stripe-ticket-webhook.js'), 'utf8');
    ok('the rule is loaded inside a try, so a missing file cannot stop tickets being made', /try \{\s*ticketCharged = require\('\.\.\/lib\/ticketCharged'\);\s*\} catch/.test(src));
    ok('the second try is only ever after a 422', /if \(!response\.ok && withIncome && response\.status === 422\)/.test(src));

    console.log(`\ncheck:charged — ${pass} passed, ${fails.length} failed`);
    if (fails.length) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
