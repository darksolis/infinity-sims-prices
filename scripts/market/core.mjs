// The pure parts of the price job (fetch-prices.mjs, docs/DECISIONS.md D164): which items we track, and how one
// house's auctions become one summary row per item. No network here, so the tests can run it.

/** Region codes in a house number: region * 1000 + Blizzard's house id. */
export const REGION_CODE = { us: 1, eu: 2, kr: 3, tw: 4 };

/**
 * The item ids worth tracking: every consumable the sim knows, every recipe's materials and made item, and the extra
 * ids in config/market.json. Anything else on the auction house (gear, junk) isn't stored.
 */
export function trackedItems({ simOptions, recipes, market }) {
  const ids = new Set();
  for (const c of simOptions?.consumables ?? []) if (c.id > 0) ids.add(c.id);
  for (const r of Object.values(recipes?.recipes ?? {})) {
    if (r[3] > 0) ids.add(r[3]);
    for (const [id] of r[5] ?? []) if (id > 0) ids.add(id);
  }
  for (const id of Object.keys(recipes?.mats ?? {})) if (Number(id) > 0) ids.add(Number(id));
  for (const id of market?.raid?.items ?? []) ids.add(id);
  for (const list of Object.values(market?.groups ?? {})) if (Array.isArray(list)) for (const id of list) ids.add(id);
  for (const c of Object.values(market?.classes ?? {})) for (const id of c.items ?? []) ids.add(id);
  return ids;
}

const itemId = a => (typeof a.item === 'number' ? a.item : a.item?.id);

/**
 * One house's listings (the house's own auctions plus its commodities) as one row per tracked item:
 *   min  cheapest buyout per item
 *   mkt  market price: the average per-item price of the cheapest 20% of everything listed (at least one item).
 *        The cheapest single auction is often one stray listing; this is what buying a normal amount costs.
 *   qty  how many are listed, n how many auctions
 *   sold an estimate of how many sold since the last snapshot (see soldSince), or null with no usable last snapshot
 * Prices are copper. Auctions with only a bid (no buyout) are skipped: nobody can buy them now.
 *
 * `tracked` limits it to a set of item ids; null (the market board, D169) keeps every item.
 *
 * Also returns `state`, this snapshot's tracked auctions ({ auction id: [item, quantity, unit price, long] }), for
 * the next run to compare against.
 */
export function summarize(auctions, commodities, tracked, prev = null) {
  const by = new Map();
  const state = {};
  const add = (a, unit, qty) => {
    const id = itemId(a);
    if ((tracked && !tracked.has(id)) || !(unit > 0) || !(qty > 0)) return;
    let l = by.get(id);
    if (!l) by.set(id, (l = []));
    l.push([unit, qty]);
    if (a.id != null) state[a.id] = [id, qty, Math.round(unit), LONG.has(a.time_left) ? 1 : 0];
  };
  for (const a of auctions ?? []) if (a.buyout > 0) add(a, a.buyout / (a.quantity || 1), a.quantity || 1);
  for (const a of commodities ?? []) add(a, a.unit_price, a.quantity || 1);

  const rows = [];
  for (const [item, list] of by) {
    list.sort((x, y) => x[0] - y[0]);
    const qty = list.reduce((s, [, q]) => s + q, 0);
    const want = Math.max(1, Math.ceil(qty * 0.2));
    let got = 0;
    let cost = 0;
    for (const [unit, q] of list) {
      const take = Math.min(q, want - got);
      cost += take * unit;
      got += take;
      if (got >= want) break;
    }
    rows.push({ item, min: Math.round(list[0][0]), mkt: Math.round(cost / got), qty, n: list.length, sold: null });
  }
  if (prev) {
    const sold = soldSince(prev, state, new Map(rows.map(r => [r.item, r.mkt])));
    for (const r of rows) r.sold = sold.get(r.item) ?? 0;
    // Items that sold out completely have no row: add one so the sale counts.
    for (const [item, n] of sold) if (!by.has(item)) rows.push({ item, min: null, mkt: null, qty: 0, n: 0, sold: n });
  }
  return { rows: rows.sort((a, b) => a.item - b.item), state };
}

/** Time left values that can't run out between two snapshots two hours apart. */
const LONG = new Set(['LONG', 'VERY_LONG']);

/**
 * Blizzard doesn't publish sales, so they're estimated the way other tools do: an auction that was in the last
 * snapshot with plenty of time left and is gone now was most likely bought. Two guards against counting
 * cancellations (sellers pulling and relisting to undercut): only auctions that couldn't have expired in between
 * count, and only ones priced at most 30% over the item's market price now, since nobody buys the dear ones first.
 * A listing still up with fewer left than before counts the difference as sold. An estimate, and the page says so.
 */
export function soldSince(prev, now, mktNow) {
  const out = new Map();
  for (const [id, [item, qty, unit, long]] of Object.entries(prev)) {
    // Part of a stack bought: the same listing is still up with fewer left (commodities sell this way).
    if (now[id]) {
      if (now[id][1] < qty) out.set(item, (out.get(item) ?? 0) + qty - now[id][1]);
      continue;
    }
    if (!long) continue;
    const m = mktNow.get(item);
    if (m && unit > m * 1.3) continue;
    out.set(item, (out.get(item) ?? 0) + qty);
  }
  return out;
}

/** The snapshot time: Blizzard's Last-Modified when it sent one, so the same snapshot read twice is one row. */
export function snapshotTime(lastModified, now = new Date()) {
  const t = lastModified ? new Date(lastModified) : null;
  return (t && !Number.isNaN(t.getTime()) ? t : now).toISOString();
}

/** A house's rows as the database stores them: { "<item id>": [cheapest, market price, quantity, auctions, sold] }. */
export function compact(rows) {
  const out = {};
  for (const r of rows) out[r.item] = [r.min, r.mkt, r.qty, r.n, r.sold];
  return out;
}
