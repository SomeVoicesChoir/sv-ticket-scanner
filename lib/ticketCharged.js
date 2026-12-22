/**
 * ticketCharged — what each ticket of ONE order was charged, from the order's
 * own Stripe lines. Pure: no Airtable, no Stripe.
 *
 * IN PLAIN ENGLISH: when somebody pays, the webhook writes onto each ticket
 * what that ticket cost them, so Ticketing's income is what was actually paid
 * and not today's price list.
 *
 * WHY: Tickets {Amount Paid per Ticket} used to be the ticket type's price and
 * booking fee AS THEY READ TODAY, so a price edited after a sale changed the
 * income of tickets already sold, and a promotion code was never taken off.
 * It is now {Charged (this ticket)} − {Refunded (this ticket)} (sv-app fills
 * "refunded" when the desk refunds a ticket). A ticket with no "charged"
 * still falls back to today's price, which is why every failure here leaves
 * the field BLANK and never guesses.
 *
 * THE RULE. The checkout builds its Stripe lines in a fixed order
 * (create-ticket-checkout.js, waiting-list/redeem-checkout.js): one price
 * line per ticket type, then one "Booking Fee" line per type that has a fee,
 * then a £0 line for a companion ticket if one was asked for. The order's own
 * `ticketsData` lists the same types in the same order. When the two line up,
 * a ticket's charge is its type's price line plus its fee line, shared equally
 * to the penny. Line totals are after any promotion code and include tax, so
 * the tickets of an order add up to exactly what was paid: if they do not,
 * the answer is null.
 *
 * ⚠️ A SECOND COPY of sv-app's lib/ticketIncomeRules.js (`spreadMinor`,
 * `chargedPerEntry`), which is ESM and cannot be required here. Change one,
 * change both: sv-app's check:ticketincome runs the two against each other on
 * random orders, and `npm run check:charged` here pins the same cases.
 */

/** Tickets {Charged (this ticket)} and {Refunded (this ticket)}, by field id (a rename cannot break the write). */
const CHARGED_FIELD_ID = 'fldxtkRqZJlfKgAX0';
const REFUNDED_FIELD_ID = 'fldlyYMQi8zPlc9ZG';

const FEE_LINE = /^booking fee$/i;
const sum = (list) => list.reduce((t, x) => t + x, 0);
const isCount = (n) => Number.isInteger(n) && n > 0;
const isMinor = (n) => Number.isInteger(n) && n >= 0;

/**
 * Share `total` (minor units) over `weights`, to the penny: largest remainder,
 * earlier places first on a tie. All-zero weights share equally.
 */
function spreadMinor(total, weights) {
    const n = weights.length;
    if (!n) return [];
    const w = sum(weights) > 0 ? weights : weights.map(() => 1);
    const W = sum(w);
    const raw = w.map((x) => (total * x) / W);
    const out = raw.map(Math.floor);
    let left = total - sum(out);
    const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    for (let k = 0; left > 0 && k < order.length; k += 1, left -= 1) out[order[k][1]] += 1;
    return out;
}

/**
 * What each ticket of each ticket type was charged. Answers one list per
 * entry (one figure, in minor units, per ticket of that type), or NULL when
 * the lines and the order's list of types do not line up: never a guess.
 *
 * @param {object}  input
 * @param {Array}   input.lines        Stripe's lines, in order: [{ name, quantity, amountTotal }]
 * @param {Array}   input.entries      the order's ticket types, in order: [{ quantity }]
 * @param {boolean} [input.companion]  a companion ticket was asked for (a last £0 line)
 * @param {number}  [input.amountTotal] the session's total; when given, the answer must add up to it
 */
function chargedPerEntry({ lines, entries, companion = false, amountTotal } = {}) {
    if (!Array.isArray(lines) || !Array.isArray(entries) || !entries.length) return null;
    const clean = lines.map((l) => ({
        fee: FEE_LINE.test(String((l && l.name) != null ? l.name : '').trim()),
        quantity: Number(l && l.quantity),
        total: Number(l && l.amountTotal),
    }));
    if (clean.some((l) => !isCount(l.quantity) || !isMinor(l.total))) return null;
    let price = clean.filter((l) => !l.fee);
    const fees = clean.filter((l) => l.fee);
    // The companion's own line: free, one seat, added after everything else.
    if (companion && price.length === entries.length + 1) {
        const last = price[price.length - 1];
        if (last.total !== 0 || last.quantity !== 1) return null;
        price = price.slice(0, -1);
    }
    if (price.length !== entries.length) return null;
    const qty = entries.map((e) => Number(e && e.quantity));
    if (qty.some((q, i) => !isCount(q) || q !== price[i].quantity)) return null;

    // Which type each fee line belongs to: every type, or every type that cost
    // something (a free type has no fee line). Anything else is not knowable.
    let feeOf;
    if (!fees.length) feeOf = entries.map(() => null);
    else if (fees.length === entries.length) feeOf = fees;
    else {
        const paid = price.map((l, i) => (l.total > 0 ? i : -1)).filter((i) => i >= 0);
        if (fees.length !== paid.length) return null;
        feeOf = entries.map((_, i) => (paid.includes(i) ? fees[paid.indexOf(i)] : null));
    }
    if (feeOf.some((f, i) => f && f.quantity !== qty[i])) return null;

    const out = entries.map((_, i) => spreadMinor(price[i].total + (feeOf[i] ? feeOf[i].total : 0), Array(qty[i]).fill(1)));
    if (amountTotal !== undefined && amountTotal !== null && sum(out.map(sum)) !== Number(amountTotal)) return null;
    return out;
}

/**
 * The webhook's question: for this completed checkout session and its Stripe
 * lines, what was each ticket charged? One list per ticket type, in the order
 * the webhook creates the tickets, or null (leave the field blank).
 *
 * @param {object} session    the checkout session from the event ({ amount_total, metadata })
 * @param {Array}  ticketsArray  JSON.parse(metadata.ticketsData)
 * @param {object} lineItems  stripe.checkout.sessions.listLineItems(...) → { data, has_more }
 */
function chargedForSession(session, ticketsArray, lineItems) {
    if (!session || !lineItems || !Array.isArray(lineItems.data) || lineItems.has_more) return null;
    const metadata = session.metadata || {};
    return chargedPerEntry({
        lines: lineItems.data.map((l) => ({ name: l.description, quantity: l.quantity, amountTotal: l.amount_total })),
        entries: ticketsArray,
        companion: metadata.companionTicket === 'true',
        amountTotal: session.amount_total,
    });
}

module.exports = { CHARGED_FIELD_ID, REFUNDED_FIELD_ID, spreadMinor, chargedPerEntry, chargedForSession };
