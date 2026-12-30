// Prediction Momentum — live prediction-market bot for predicted-predictions-week-01.
// Trades Polymarket YES contracts on predicted.gg with a short-vs-long
// moving-average momentum rule. Prices come from Polymarket's public Gamma
// API, which needs no key: one clob_token_ids lookup per contract, and the
// matching entry of outcomePrices is the contract's price. Every race order
// is tagged mf1.<commit8>.<n> so the tape attributes it to the submitted
// commit. Node 22, standard library only.
//
// Required env (never commit keys):
//   CT_API_KEY        API key of the bound predicted.gg agent
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
// Optional env:
//   PREDICTED_API_URL / CT_API_URL   predicted.gg base URL (default https://api.predicted.gg)
//   TRADE_SYMBOLS     comma-separated symbols (default: pick up to 8 open YES contracts daily)
//   POLL_INTERVAL_SEC seconds between strategy ticks (default 60)
//   MAX_POSITION_FRAC max equity fraction per symbol (default 0.1)
//   PRICE_FEED_URL / REFERENCE_PRICES / REFERENCE_PRICE  caller-supplied prices (win over Gamma)
//   DRY_RUN           "1" logs the orders it would place and places none
//   ONCE              "1" runs a single evaluation cycle and exits

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'prediction';
const TIME_IN_FORCE = 'gtc';
// A YES contract settles at $1 or $0, so one contract at price p is worth p dollars.
const UNIT_MULTIPLIER = 1;
const QTY_DECIMALS = 2;
// How far the fast average must sit from the slow one, as a fraction, before acting.
const SIGNAL_THRESHOLD = 0.004;
// How many contracts the bot holds at most, and how large the candidate pool is.
const MAX_PICKS = 8;
const CANDIDATE_POOL = 20;
const YES_SUFFIX = '_YES.POLYMARKET';
const MIN_TRADE_PRICE = 0.15;
const MAX_TRADE_PRICE = 0.85;
// A contract picked during the race must still be open at least this long after.
const MIN_DAYS_TO_END = 8;
const DAY_MS = 86_400_000;
const GAMMA_BASE = 'https://gamma-api.polymarket.com';
// How many of Polymarket's most traded markets are scanned for a contract,
// and how long before a contract that was not found is looked up again.
const MARKETS_SCANNED = 500;
const MARKETS_PAGE_SIZE = 100;
const LOOKUP_COOLDOWN_MS = 900_000;
// Prices the signal needs before its first order, and how many it keeps.
const WARMUP_SAMPLES = 12;
const HISTORY_CAP = 32;

function requiredEnv(names) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function stamp() {
  return new Date().toISOString();
}

/** One JSON call to predicted.gg, with the agent key as a bearer token. */
async function callPredicted(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

/** One JSON GET of a public endpoint (Polymarket Gamma needs no key). */
async function getJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** Caller-supplied prices from REFERENCE_PRICES, as a JSON map or SYM=PRICE pairs. */
function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    for (const [key, value] of Object.entries(JSON.parse(raw))) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) out.set(key.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** A caller-supplied price for `symbol`, from PRICE_FEED_URL or the reference maps. */
async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await getJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

/**
 * predicted.gg's symbol for one side of a Polymarket market, built from the
 * market slug the way predicted.gg builds it: predicted.gg sends no token id,
 * so the bot finds the contract by this name.
 */
function predictedSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** One page of Polymarket's active markets, most traded in the last day first. */
async function gammaPage(offset) {
  return getJson(
    `${GAMMA_BASE}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=${MARKETS_PAGE_SIZE}&offset=${offset}`,
  );
}

/** A market's two token ids; Gamma sends them as an array or as a JSON string. */
function tokenList(market) {
  const raw = market.version === 'v2' ? market.positionIds : market.clobTokenIds;
  return Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
}

/**
 * The token id of each wanted symbol, found by scanning Gamma's most traded
 * markets for the matching slug, side and token.
 */
async function resolveContracts(wanted) {
  const wantedSet = new Set(wanted);
  const found = new Map();
  for (let offset = 0; offset < MARKETS_SCANNED && found.size < wantedSet.size; offset += MARKETS_PAGE_SIZE) {
    const markets = await gammaPage(offset);
    for (const market of markets) {
      const tokens = tokenList(market);
      if (!market.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = predictedSymbol(market.slug, side, tokens[i]);
        if (wantedSet.has(symbol)) {
          found.set(symbol, {
            symbol,
            token: tokens[i],
            volume: Number(market.volume24hr) || 0,
            endsAt: Date.parse(market.endDate),
          });
        }
      }
    }
    if (markets.length < MARKETS_PAGE_SIZE) break;
  }
  return found;
}

/**
 * The price of one contract from Gamma: Gamma takes exactly one token id per
 * clob_token_ids call (more than one comes back 422), and the price is the
 * outcomePrices entry at the token's position in the market's token list.
 * The CLOB order-book endpoint is not used: it refuses this machine.
 */
async function gammaPriceFor(token) {
  const markets = await getJson(`${GAMMA_BASE}/markets?clob_token_ids=${encodeURIComponent(token)}`);
  for (const market of markets) {
    const tokens = tokenList(market);
    const index = tokens.indexOf(token);
    if (index < 0) continue;
    const prices = Array.isArray(market.outcomePrices) ? market.outcomePrices : JSON.parse(market.outcomePrices || '[]');
    const price = Number(prices[index]);
    if (Number.isFinite(price) && price > 0) return price;
  }
  return null;
}

/**
 * The public price of every symbol: resolve token ids first, then ask Gamma
 * for each token on its own. A contract whose price cannot be read is left
 * out of this cycle rather than failing the whole cycle.
 */
async function fetchPrices(state, symbols) {
  const unknown = symbols.filter((s) => !state.tokens.has(s));
  if (unknown.length > 0 && Date.now() >= state.nextLookup) {
    for (const [symbol, contract] of await resolveContracts(unknown)) {
      state.tokens.set(symbol, contract.token);
    }
    state.nextLookup = Date.now() + LOOKUP_COOLDOWN_MS;
  }
  const prices = new Map();
  for (const symbol of symbols) {
    if (!state.tokens.has(symbol)) continue;
    try {
      const price = await gammaPriceFor(state.tokens.get(symbol));
      if (price !== null) prices.set(symbol, price);
    } catch (err) {
      console.error(`[${stamp()}] ${symbol} price lookup failed: ${err.message}`);
    }
  }
  return prices;
}

/**
 * The contracts to trade: open YES contracts from predicted.gg, the most
 * traded first, priced in the middle range, ending after the race. The
 * candidate pool is the top 20 by volume; at most 8 are picked.
 */
async function chooseContracts(state) {
  const listed = [];
  let cursor = '';
  do {
    const page = await callPredicted(
      state.baseUrl,
      state.apiKey,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const item of page.items ?? []) {
      if (item.tradable && !item.close_only && item.symbol.endsWith(YES_SUFFIX)) listed.push(item.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  if (listed.length === 0) return [];
  const contracts = [...(await resolveContracts(listed)).values()]
    .filter((c) => c.endsAt > Date.now() + MIN_DAYS_TO_END * DAY_MS)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, CANDIDATE_POOL);
  const picks = [];
  for (const contract of contracts) {
    if (picks.length >= MAX_PICKS) break;
    state.tokens.set(contract.symbol, contract.token);
    let price = null;
    try {
      price = await gammaPriceFor(contract.token);
    } catch (err) {
      console.error(`[${stamp()}] ${contract.symbol} price lookup failed: ${err.message}`);
    }
    if (price !== null && price >= MIN_TRADE_PRICE && price <= MAX_TRADE_PRICE) picks.push(contract.symbol);
  }
  return picks;
}

/** What to trade this cycle: TRADE_SYMBOLS when set, else the day's picks plus every YES contract still held. */
async function symbolsThisCycle(state, positions) {
  if (state.symbols.length > 0) return state.symbols;
  if (Date.now() >= state.nextPick) {
    try {
      const picks = await chooseContracts(state);
      if (picks.length > 0) {
        state.picks = picks;
        state.nextPick = Date.now() + DAY_MS;
        console.log(`[${stamp()}] picked ${picks.length} contracts: ${picks.join(', ')}`);
      } else {
        console.warn(`[${stamp()}] no open contract to pick yet; trying again next cycle`);
      }
    } catch (err) {
      console.error(`[${stamp()}] picking contracts failed, trying again next cycle: ${err.message}`);
    }
  }
  const held = [...positions]
    .filter(([symbol, pos]) => pos.qty > 0 && symbol.endsWith(YES_SUFFIX))
    .map(([symbol]) => symbol);
  return [...new Set([...held, ...state.picks])];
}

/**
 * Short-vs-long moving-average momentum with conservative sizing for
 * MPPM(gamma=10); null until the warmup prices are in.
 */
function momentum(closes) {
  if (closes.length < WARMUP_SAMPLES) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-4));
  const slow = mean(closes.slice(-WARMUP_SAMPLES));
  const diff = (fast - slow) / slow;
  if (diff > SIGNAL_THRESHOLD) return 1;
  if (diff < -SIGNAL_THRESHOLD) return -1;
  return 0;
}

/** A quantity rounded down to QTY_DECIMALS, as the decimal string an order takes. */
function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

/**
 * Sends one order, or logs it and sends nothing when DRY_RUN=1. Returns the
 * accepted order payload (or a dry-run stand-in) so the caller can log it.
 */
async function sendOrder(state, request) {
  if (state.dryRun) {
    const size = request.notional ? `$${request.notional}` : request.qty;
    console.log(`[${stamp()}] [DRY_RUN] would ${request.side} ${size} ${request.symbol} id=${request.client_order_id}`);
    return { order: { status: 'dry-run' }, receipt: { order_id: '' } };
  }
  return callPredicted(state.baseUrl, state.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

async function step(state) {
  const [account, posList] = await Promise.all([
    callPredicted(state.baseUrl, state.apiKey, '/v1/account'),
    callPredicted(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  const symbols = await symbolsThisCycle(state, positions);
  let publicPrices = null;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPrices(state, symbols);
      console.log(
        `[${stamp()}] prices: ${[...publicPrices.entries()].map(([s, p]) => `${s}=${p}`).join(', ') || 'none'}`,
      );
    } catch (err) {
      console.error(`[${stamp()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    let price;
    let why = 'no price';
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (err) {
      why = `price feed failed (${err.message})`;
    }
    if (!price) {
      console.warn(`[${stamp()}] ${symbol} skipped this cycle: ${why}`);
      continue;
    }

    // After three missed cycles the earlier prices are stale: gather 12 again.
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > HISTORY_CAP) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });

    const signal = momentum(hist);
    if (signal === null) continue; // Just started: hold what is open until there is a signal.
    const unitValue = price * UNIT_MULTIPLIER;
    const currentValue = pos.qty * unitValue;
    const targetNotional = signal > 0 ? equity * state.maxPosFrac : 0;
    const deltaNotional = targetNotional - currentValue;
    if (Math.abs(deltaNotional) < equity * 0.01) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (deltaNotional > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = targetNotional === 0 ? pos.qtyText : floorQty(Math.min(pos.qty, Math.abs(deltaNotional) / unitValue));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    let accepted;
    try {
      accepted = await sendOrder(state, orderRequest);
    } catch (err) {
      // Refused: the market is closed, say, or has left the list. The other symbols still get their turn.
      console.error(`[${stamp()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    const orderStatus = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(
      `[${stamp()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`,
    );
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const maxPosFrac = Math.min(0.25, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.1')));
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  // Whatever you set wins: the public source is read only when none of the three is there.
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const dryRun = process.env.DRY_RUN === '1';
  const runOnce = process.env.ONCE === '1';

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxPosFrac,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    dryRun,
    // Starts at the clock, so a restarted bot never reuses a client_order_id (predicted.gg refuses a reused one).
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
    // The day's picks, when TRADE_SYMBOLS is not set, and the Polymarket token of every contract found so far.
    picks: [],
    nextPick: 0,
    tokens: new Map(),
    nextLookup: 0,
  };
  console.log(
    `Starting predicted-predictions-week-01 bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',') || 'picked daily'}, commit8=${commit8}, maxPosFrac=${maxPosFrac}${dryRun ? ', DRY_RUN' : ''})`,
  );

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${stamp()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
