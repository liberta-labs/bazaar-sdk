/**
 * A Pyth Pro compatible price service that signs its own prices: each market's price is read from a
 * Hyperliquid perpetual and signed with the deployment's key.
 *
 *     PRICE_SIGNER_KEY=0x… bazaar price-signer --market 1=BTC --market 2=ETH --market 1314=xyz:NVDA@us-equity
 *
 * It serves what every Pyth Pro client uses (the stream, the request API with its one-second archive,
 * and the symbols registry, through mock-pro.ts), so a keeper, a bot or the SDK uses it with nothing
 * but its URL. Only a deployment whose verifier trusts the key accepts its updates: on Arbitrum
 * Sepolia, one deployed with SEPOLIA_PRICE_SIGNER set to the key's address (the contracts'
 * HelperConfig), whose OwnedMockPythLazer verifies an update exactly as Pyth's verifier does.
 *
 * A market is a Pyth Pro feed number, so a pair listed on it carries the same feed id it would carry
 * on Pyth, and a Hyperliquid perpetual whose reference price (`oraclePx`) prices it: a coin on the
 * main perp dex ("BTC") or on a builder-deployed one ("xyz:NVDA"). The confidence is half the spread
 * between the book's two impact prices, kept between {@link MIN_CONFIDENCE_BP} and
 * {@link MAX_CONFIDENCE_BP} of the price, and {@link FALLBACK_CONFIDENCE_BP} when the book has none.
 *
 * A feed is live while its schedule is open and Hyperliquid answers: each update then carries its
 * last price read as generated at the update's own time. Otherwise its updates carry that price
 * forward with the time it went quiet, which every consumer reads as stale, so the service never
 * passes off a price it could not read. That happens outside the schedule (a "us-equity" market is
 * priced from Sunday 20:00 to Friday 20:00 New York time, the span Pyth Pro prices a US stock across
 * its four sessions; market holidays are not observed) and once no answer has come for `staleAfterMs`.
 * Up to that long, a live update can carry a price read that much earlier.
 *
 * Hyperliquid weighs each request against a per-address budget, and every dex a market names costs one
 * request per poll: keep `pollMs` long enough for the dexes in use (see the README).
 *
 * The archive keeps no record across restarts. Given a {@link CandleReader}, the service reads each
 * market's one-minute candles when it starts and reaches the archive back `historyHours` with them, so a
 * restart does not leave a price board's 24-hour look-back empty for a day. A candle is the perpetual's
 * trades, not the reference price signed live: a second it answers for carries its minute's opening
 * trade, close to that price but not equal to it.
 */

import { type Hex, isHex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { type MockHistoryPoint, MockPro, type MockProServer, startMockPro } from "./mock-pro.js";

/** Hyperliquid's info endpoint. */
export const HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info";
/** Milliseconds between reads of Hyperliquid unless set. */
export const DEFAULT_POLL_MS = 3_000;
/** Hours of one-second history the archive keeps unless set: a day and a half beyond the 24 hours a price board looks back. */
export const DEFAULT_RETENTION_HOURS = 60;
/** The narrowest confidence, in basis points of the price. */
export const MIN_CONFIDENCE_BP = 1;
/** The widest confidence, in basis points of the price: half the 2% BazaarOracle accepts, so a thin book never makes a live price unusable. */
export const MAX_CONFIDENCE_BP = 100;
/** The confidence, in basis points of the price, when Hyperliquid reports no impact prices. */
export const FALLBACK_CONFIDENCE_BP = 5;
/** Hours the archive reaches back to when the service starts, unless set: a price board's 24-hour look-back and an hour to spare. */
export const DEFAULT_HISTORY_HOURS = 25;
/** The longest a request to Hyperliquid may take. */
const REQUEST_TIMEOUT_MS = 5_000;
/** The largest answer read from Hyperliquid, in bytes. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MINUTE_MS = 60_000;
/**
 * Milliseconds between two markets' candle requests unless set. A day of candles weighs about 45
 * against Hyperliquid's 1,200 a minute and a weekend's look-back about 95, while polling two dexes
 * every 3 seconds already weighs 800: four requests a minute stay inside the rest.
 */
const HISTORY_GAP_MS = 15_000;
/** Passes over the markets whose candles could not be read. */
const HISTORY_PASSES = 3;
/** The wait before each pass after the first, in request gaps: a refusal for weight lasts into the next minute. */
const HISTORY_RETRY_GAPS = 4;
/**
 * How far back a US stock's candles are read to find the price its last session closed at, when the
 * archive's new start falls while it is closed: a weekend and a day. Hyperliquid keeps the latest
 * 5,000 one-minute candles, about 83 hours.
 */
const MAX_LOOKBACK_MS = 72 * 3_600_000;

/** When a market is priced: around the clock, or the span Pyth Pro prices a US stock. */
export type Schedule = "24/7" | "us-equity";

/** One market the service prices. */
export interface SignedMarket {
  /** The Pyth Pro feed number pairs list it under. */
  readonly feed: number;
  /** The Hyperliquid coin: "BTC" on the main perp dex, "<dex>:<name>" on a builder-deployed one. */
  readonly coin: string;
  readonly schedule: Schedule;
}

/** What one read of a Hyperliquid perpetual gives. */
export interface Quote {
  /** The reference price in USD. */
  readonly price: number;
  /** Half the spread between the impact prices in USD, or null when the book reports none. */
  readonly halfSpread: number | null;
}

/** The dex a coin trades on: "" for the main perp dex. */
export function dexOf(coin: string): string {
  const at = coin.indexOf(":");
  return at < 0 ? "" : coin.slice(0, at);
}

/** The Pyth-style symbol a market is registered under: "Crypto.BTC/USD", "Equity.US.NVDA/USD". */
export function symbolOf(m: SignedMarket): string {
  const name = m.coin.slice(m.coin.indexOf(":") + 1);
  return m.schedule === "us-equity" ? `Equity.US.${name}/USD` : `Crypto.${name}/USD`;
}

/**
 * A market from its command-line form `FEED=COIN[@SCHEDULE]`: `1=BTC`, `1314=xyz:NVDA@us-equity`. The
 * schedule defaults to 24/7. Throws an Error naming what is wrong.
 */
export function parseMarket(spec: string): SignedMarket {
  const m = /^\s*(\d{1,10})\s*=\s*([A-Za-z0-9]{1,16}:)?([A-Za-z0-9]{1,32})\s*(?:@\s*(24\/7|us-equity))?\s*$/.exec(spec);
  if (m === null) {
    throw new Error(`--market ${JSON.stringify(spec)}: expected FEED=COIN[@SCHEDULE], such as 1=BTC or 1314=xyz:NVDA@us-equity (schedules: 24/7, us-equity)`);
  }
  const feed = Number(m[1]);
  if (feed < 1 || feed > 0xffffffff) throw new Error(`--market ${JSON.stringify(spec)}: the feed must be a Pyth Pro feed number, 1 to 4294967295`);
  return { feed, coin: `${m[2] ?? ""}${m[3]}`, schedule: (m[4] as Schedule | undefined) ?? "24/7" };
}

/** Refuses two markets on one feed or one coin. */
export function checkMarkets(markets: readonly SignedMarket[]): void {
  if (markets.length === 0) throw new Error("give at least one --market");
  const feeds = new Set<number>();
  const coins = new Set<string>();
  for (const m of markets) {
    if (feeds.has(m.feed)) throw new Error(`feed ${m.feed} is given twice`);
    if (coins.has(m.coin)) throw new Error(`${m.coin} is given twice`);
    feeds.add(m.feed);
    coins.add(m.coin);
  }
}

const NEW_YORK = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" });

/**
 * Whether a US stock is priced at `unixSeconds`: from Sunday 20:00 to Friday 20:00 New York time,
 * continuously.
 */
export function usEquityOpen(unixSeconds: number): boolean {
  const parts = NEW_YORK.formatToParts(new Date(unixSeconds * 1000));
  const day = parts.find((p) => p.type === "weekday")?.value;
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  if (day === "Sat") return false;
  if (day === "Sun") return hour >= 20;
  if (day === "Fri") return hour < 20;
  return true;
}

/** Whether `m` is priced at `unixSeconds`. */
export function isOpen(m: SignedMarket, unixSeconds: number): boolean {
  return m.schedule === "24/7" || usEquityOpen(unixSeconds);
}

/** The confidence for `q` in USD: half the impact spread, kept between the floor and the cap. */
export function confidenceOf(q: Quote): number {
  const floor = (q.price * MIN_CONFIDENCE_BP) / 10_000;
  const cap = (q.price * MAX_CONFIDENCE_BP) / 10_000;
  const raw = q.halfSpread === null ? (q.price * FALLBACK_CONFIDENCE_BP) / 10_000 : q.halfSpread;
  return Math.min(cap, Math.max(floor, raw));
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A positive finite number from Hyperliquid's decimal string, or null. */
function positive(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The quotes in one `metaAndAssetCtxs` answer, by coin name, for the live coins whose reference price
 * is a positive number. Throws an Error when the answer does not have that shape.
 */
export function quotesOf(answer: unknown): Map<string, Quote> {
  if (!Array.isArray(answer) || answer.length < 2) throw new Error("Hyperliquid answered with something other than [meta, contexts]");
  const universe = (answer[0] as { universe?: unknown } | null)?.universe;
  const ctxs = answer[1];
  if (!Array.isArray(universe) || !Array.isArray(ctxs) || universe.length !== ctxs.length) {
    throw new Error("Hyperliquid's answer holds no universe matching its contexts");
  }
  const out = new Map<string, Quote>();
  for (let i = 0; i < universe.length; i++) {
    const u = universe[i] as { name?: unknown; isDelisted?: unknown } | null;
    const c = ctxs[i] as { oraclePx?: unknown; impactPxs?: unknown } | null;
    if (u === null || c === null || typeof u.name !== "string" || u.isDelisted === true) continue;
    const price = positive(c.oraclePx);
    if (price === null) continue;
    const impact = Array.isArray(c.impactPxs) ? c.impactPxs.map(positive) : [];
    const bid = impact[0] ?? null;
    const ask = impact[1] ?? null;
    out.set(u.name, { price, halfSpread: bid !== null && ask !== null && ask >= bid ? (ask - bid) / 2 : null });
  }
  return out;
}

/** Reads one dex's quotes from Hyperliquid. */
export type QuoteReader = (dex: string) => Promise<Map<string, Quote>>;

/** Posts `body` to Hyperliquid's info endpoint at `url` and parses the answer; `what` names the request in errors. */
async function askHyperliquid(url: string, fetchFn: typeof fetch, body: unknown, what: string): Promise<unknown> {
  const r = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (r.status !== 200) {
    r.body?.cancel().catch(() => undefined);
    throw new Error(`Hyperliquid answered HTTP ${r.status} for ${what}`);
  }
  if (Number(r.headers.get("content-length") ?? 0) > MAX_ANSWER_BYTES) {
    r.body?.cancel().catch(() => undefined);
    throw new Error("Hyperliquid's answer is larger than expected: refusing it");
  }
  const text = await r.text();
  if (text.length > MAX_ANSWER_BYTES) throw new Error("Hyperliquid's answer is larger than expected: refusing it");
  return JSON.parse(text);
}

/** A {@link QuoteReader} over Hyperliquid's info endpoint. */
export function hyperliquidReader(url: string = HYPERLIQUID_INFO_URL, fetchFn: typeof fetch = (i, o) => globalThis.fetch(i, o)): QuoteReader {
  return async (dex) => quotesOf(await askHyperliquid(url, fetchFn, { type: "metaAndAssetCtxs", dex }, `dex ${JSON.stringify(dex)}`));
}

/** One one-minute candle: when its minute starts (unix ms) and its first trade's price in USD. */
export interface CandleOpen {
  readonly t: number;
  readonly open: number;
}

/** Reads a coin's one-minute candles from `fromMs` up to, not including, `untilMs`, oldest first. */
export type CandleReader = (coin: string, fromMs: number, untilMs: number) => Promise<CandleOpen[]>;

/**
 * The candles in one `candleSnapshot` answer, oldest first: those with a whole start time and a
 * positive opening price. Throws an Error when the answer is not a list.
 */
export function candlesOf(answer: unknown): CandleOpen[] {
  if (!Array.isArray(answer)) throw new Error("Hyperliquid answered with something other than a list of candles");
  const out: CandleOpen[] = [];
  for (const c of answer as ({ t?: unknown; o?: unknown } | null)[]) {
    const open = positive(c?.o);
    if (c === null || typeof c.t !== "number" || !Number.isSafeInteger(c.t) || open === null) continue;
    out.push({ t: c.t, open });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** A {@link CandleReader} over Hyperliquid's info endpoint. */
export function hyperliquidCandles(url: string = HYPERLIQUID_INFO_URL, fetchFn: typeof fetch = (i, o) => globalThis.fetch(i, o)): CandleReader {
  return async (coin, fromMs, untilMs) => {
    const req = { coin, interval: "1m", startTime: fromMs, endTime: untilMs - 1 };
    const candles = candlesOf(await askHyperliquid(url, fetchFn, { type: "candleSnapshot", req }, `${coin}'s candles`));
    return candles.filter((c) => c.t >= fromMs && c.t < untilMs);
  };
}

/**
 * Where `m`'s candles are read from for its history to reach back to `fromMs`: that minute, unless its
 * schedule is closed then. A closed market's updates carry the price of the last minute it was open,
 * so its candles are read from that minute, found at most {@link MAX_LOOKBACK_MS} back.
 */
export function historyStart(m: SignedMarket, fromMs: number): number {
  let t = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS;
  const floor = t - MAX_LOOKBACK_MS;
  while (t > floor && !isOpen(m, t / 1000)) t -= MINUTE_MS;
  return t;
}

/**
 * The prices `m` had over `candles` (oldest first) up to `untilMs`, as the live service records them:
 * while its schedule is open, each minute's opening trade, generated with every update; from the
 * minute it closes, its last open price carried forward, quiet. A minute without a candle had no
 * trade and keeps the price before it. Nothing is recorded before the first open minute with a price.
 */
export function historyOf(m: SignedMarket, candles: readonly CandleOpen[], untilMs: number): MockHistoryPoint[] {
  const first = candles[0];
  if (first === undefined) return [];
  const opens = new Map<number, number>();
  for (const c of candles) opens.set(Math.floor(c.t / MINUTE_MS), c.open);
  const out: MockHistoryPoint[] = [];
  let price: number | undefined;
  let last: MockHistoryPoint | undefined;
  for (let minute = Math.floor(first.t / MINUTE_MS); minute * MINUTE_MS < untilMs; minute++) {
    price = opens.get(minute) ?? price;
    if (price === undefined) continue;
    const atUs = BigInt(minute * MINUTE_MS) * 1000n;
    if (isOpen(m, minute * 60)) {
      if (last === undefined || !last.live || last.usd !== price) out.push((last = { atUs, usd: price, live: true }));
    } else if (last?.live) {
      out.push((last = { atUs, usd: last.usd, live: false }));
    }
  }
  return out;
}

/** One feed's state as /health reports it. */
export interface FeedHealth {
  readonly feed: number;
  readonly coin: string;
  readonly symbol: string;
  /** Whether its updates carry a price generated at their own time. */
  readonly live: boolean;
  /** Why it is not live, or null. */
  readonly quiet: "closed" | "no answer" | "no price yet" | null;
  /** The last price read, in USD, or null before the first. */
  readonly price: number | null;
  /** Seconds since its price was last read, or null before the first. */
  readonly ageSeconds: number | null;
}

export interface PriceSignerOptions {
  /** Reads a dex's quotes; default Hyperliquid's info endpoint. */
  reader?: QuoteReader;
  pollMs?: number;
  /** Milliseconds without an answer after which a live feed goes quiet; default three polls. */
  staleAfterMs?: number;
  /** Hours of one-second history kept; default {@link DEFAULT_RETENTION_HOURS}. */
  retentionHours?: number;
  /**
   * Reads one-minute candles, to reach the archive back `historyHours` when the service starts; left
   * out, the archive starts with the service. {@link servePriceSigner} passes Hyperliquid's.
   */
  candles?: CandleReader | null;
  /** Hours the archive reaches back to with `candles`, at most `retentionHours`; default {@link DEFAULT_HISTORY_HOURS}. 0 reads none. */
  historyHours?: number;
  /** Milliseconds between two markets' candle requests, and four of them before a pass over the markets that failed; default {@link HISTORY_GAP_MS}. */
  historyGapMs?: number;
  /** The clock, in unix milliseconds; default the system clock. */
  now?: () => number;
  /** Told of failures worth an operator's attention; default console.warn. */
  log?: (line: string) => void;
}

/**
 * Keeps a {@link MockPro} priced from Hyperliquid: one read per dex per poll, a feed live only while
 * its schedule is open and its price is fresh.
 */
export class PriceSigner {
  readonly mock: MockPro;
  readonly markets: readonly SignedMarket[];
  /** The address every update is signed as: what a deployment's verifier must trust. */
  readonly signer: Hex;
  readonly pollMs: number;
  readonly staleAfterMs: number;
  readonly retentionMs: number;
  readonly historyMs: number;

  private readonly reader: QuoteReader;
  private readonly candles: CandleReader | null;
  private readonly historyGapMs: number;
  /** When the service started (unix ms): where its own record, and so the archive, begins. */
  private readonly startedMs: number;
  private history: Promise<void> | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly dexes: readonly string[];
  /** feed => when its price was last read (unix ms) and what it was */
  private readonly reads = new Map<number, { atMs: number; price: number }>();
  /** feed => the price last handed to the mock, as read */
  private readonly priced = new Map<number, number>();
  private readonly quiet = new Map<number, FeedHealth["quiet"]>();
  private lastError = "";
  private lastAnswerMs: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private prunedAtMs = 0;
  private polling = false;

  /** Throws an Error, without quoting it, for a key that is not 32 bytes of hex with its 0x. */
  constructor(signerKey: string, markets: readonly SignedMarket[], opts: PriceSignerOptions = {}) {
    const key = signerKey.trim();
    if (!isHex(key) || key.length !== 66) throw new Error("the signing key must be 32 bytes of hex with its 0x");
    this.signer = privateKeyToAddress(key);
    checkMarkets(markets);
    this.markets = markets;
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    if (!Number.isFinite(this.pollMs) || this.pollMs < 250) throw new Error("the poll interval must be at least 250 ms");
    this.staleAfterMs = opts.staleAfterMs ?? 3 * this.pollMs;
    this.retentionMs = (opts.retentionHours ?? DEFAULT_RETENTION_HOURS) * 3_600_000;
    if (!(this.retentionMs >= 3_600_000)) throw new Error("the archive must keep at least an hour");
    this.historyMs = (opts.historyHours ?? DEFAULT_HISTORY_HOURS) * 3_600_000;
    if (!(this.historyMs >= 0 && this.historyMs <= this.retentionMs)) throw new Error("the history read back must fit the archive's retention");
    this.reader = opts.reader ?? hyperliquidReader();
    this.candles = opts.candles ?? null;
    this.historyGapMs = opts.historyGapMs ?? HISTORY_GAP_MS;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? ((line) => console.warn(line));
    this.dexes = [...new Set(markets.map((m) => dexOf(m.coin)))];
    const symbols = markets.map((m): [number, string] => [m.feed, symbolOf(m)]);
    this.mock = new MockPro({ signerKey: key, clock: () => this.now() / 1000, addEth: false, symbols });
    // The archive starts with the service: a second before it has no price to answer with until
    // loadHistory reaches it back.
    this.startedMs = Math.floor(this.now());
    this.mock.prune(BigInt(this.startedMs) * 1000n);
    for (const m of markets) this.quiet.set(m.feed, "no price yet");
  }

  /** One poll: read every dex in use, then bring each feed up to date. Never throws. */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const quotes = new Map<string, Quote>();
      const failed: string[] = [];
      await Promise.all(
        this.dexes.map(async (dex) => {
          try {
            for (const [coin, q] of await this.reader(dex)) quotes.set(coin, q);
          } catch (e) {
            failed.push(`${dex === "" ? "main dex" : dex}: ${errorText(e)}`);
          }
        }),
      );
      if (failed.length > 0) {
        const error = failed.join("; ");
        if (error !== this.lastError) this.log(`price-signer: reading Hyperliquid failed: ${error}`);
        this.lastError = error;
      } else {
        this.lastError = "";
      }
      if (failed.length < this.dexes.length) this.lastAnswerMs = this.now();
      this.apply(quotes);
      if (this.now() - this.prunedAtMs >= 3_600_000) {
        this.prunedAtMs = this.now();
        this.mock.prune(BigInt(Math.floor(this.now() - this.retentionMs)) * 1000n);
      }
    } finally {
      this.polling = false;
    }
  }

  /** Brings every feed up to date with `quotes`, read now. */
  apply(quotes: ReadonlyMap<string, Quote>): void {
    const nowMs = this.now();
    for (const m of this.markets) {
      const q = quotes.get(m.coin);
      if (!isOpen(m, nowMs / 1000)) {
        this.goQuiet(m.feed, "closed");
        if (q !== undefined) this.reads.set(m.feed, { atMs: nowMs, price: q.price });
        continue;
      }
      if (q !== undefined) {
        // The mock's mantissa is at exponent -8, as its updates carry it.
        this.mock.setConfidence(m.feed, BigInt(Math.max(1, Math.round(confidenceOf(q) * 1e8))));
        if (this.priced.get(m.feed) !== q.price) {
          this.mock.setPrice(m.feed, q.price);
          this.priced.set(m.feed, q.price);
        }
        if (this.mock.isPaused(m.feed)) this.mock.resume(m.feed);
        this.reads.set(m.feed, { atMs: nowMs, price: q.price });
        this.quiet.set(m.feed, null);
        continue;
      }
      const read = this.reads.get(m.feed);
      if (read !== undefined && nowMs - read.atMs > this.staleAfterMs) this.goQuiet(m.feed, "no answer");
    }
  }

  /**
   * Stops `feed` generating prices: its updates carry its last price forward, generated now. A feed
   * with no price yet stays unserved rather than being given one: a price first read while its market
   * is closed would otherwise be served as generated at that moment, which a call could take as fresh.
   */
  private goQuiet(feed: number, why: NonNullable<FeedHealth["quiet"]>): void {
    if (!this.priced.has(feed)) return;
    if (!this.mock.isPaused(feed)) this.mock.pause(feed);
    this.quiet.set(feed, why);
  }

  /** Polls now and then every `pollMs` until {@link stop}, and reads the archive's history in the background. */
  start(): Promise<void> {
    if (this.timer === null) this.timer = setInterval(() => void this.poll(), this.pollMs);
    this.history ??= this.loadHistory();
    return this.poll();
  }

  /** Settles once the history {@link start} began reading is in the archive, or could not be read. */
  historyLoaded(): Promise<void> {
    return this.history ?? Promise.resolve();
  }

  /**
   * Reach the archive back `historyMs` before the service started with each market's candles, read one
   * market at a time `historyGapMs` apart so they share Hyperliquid's budget with the polls. A market
   * whose candles cannot be read is tried again on a later pass; the archive moves only if every
   * market's history reaches before the start (see {@link MockPro.loadHistory}). Never throws.
   */
  private async loadHistory(): Promise<void> {
    const read = this.candles;
    if (read === null || this.historyMs === 0) return;
    const untilMs = this.startedMs;
    const fromMs = untilMs - this.historyMs;
    const history = new Map<number, MockHistoryPoint[]>();
    const errors = new Map<string, string>();
    let pending = [...this.markets];
    let asked = false;
    for (let pass = 0; pass < HISTORY_PASSES && pending.length > 0; pass++) {
      if (pass > 0) await this.wait(HISTORY_RETRY_GAPS * this.historyGapMs);
      const failed: SignedMarket[] = [];
      for (const m of pending) {
        if (asked) await this.wait(this.historyGapMs);
        if (this.stopped) return;
        asked = true;
        try {
          history.set(m.feed, historyOf(m, await read(m.coin, historyStart(m, fromMs), untilMs), untilMs));
          errors.delete(m.coin);
        } catch (e) {
          failed.push(m);
          errors.set(m.coin, errorText(e));
        }
      }
      pending = failed;
    }
    const reasons = this.markets
      .filter((m) => (history.get(m.feed)?.length ?? 0) === 0)
      .map((m) => `${m.coin}: ${errors.get(m.coin) ?? "no candles"}`);
    try {
      if (this.mock.loadHistory(history, BigInt(fromMs) * 1000n) !== null) return;
    } catch (e) {
      reasons.push(errorText(e));
    }
    this.log(`price-signer: the archive starts with the service, without history: ${reasons.join("; ") || "no candles before the start"}`);
  }

  /** Resolves after `ms`, holding no process open meanwhile. */
  private wait(ms: number): Promise<void> {
    return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms).unref());
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** What /health reports: the signer's address, the source's state and each feed's. */
  health(): Record<string, unknown> {
    const nowMs = this.now();
    const feeds: FeedHealth[] = this.markets.map((m) => {
      const read = this.reads.get(m.feed);
      const quiet = this.quiet.get(m.feed) ?? null;
      return {
        feed: m.feed,
        coin: m.coin,
        symbol: symbolOf(m),
        live: quiet === null,
        quiet,
        price: read?.price ?? null,
        ageSeconds: read === undefined ? null : Math.round((nowMs - read.atMs) / 1000),
      };
    });
    return {
      service: "bazaar price-signer",
      signer: this.signer,
      source: {
        url: "hyperliquid",
        lastAnswerSecondsAgo: this.lastAnswerMs === null ? null : Math.round((nowMs - this.lastAnswerMs) / 1000),
        lastError: this.lastError,
      },
      archiveFrom: this.mock.archiveStart(),
      feeds,
    };
  }
}

export interface PriceSignerServer {
  readonly signer: PriceSigner;
  readonly server: MockProServer;
  close(): Promise<void>;
}

/** Starts polling and serves the signed prices in the background; resolves once it listens. */
export async function startPriceSigner(
  signer: PriceSigner,
  opts: { host?: string; port?: number; token?: string | null } = {},
): Promise<PriceSignerServer> {
  signer.mock.token = opts.token ?? null;
  await signer.start();
  const server = await startMockPro(signer.mock, { host: opts.host ?? "0.0.0.0", port: opts.port, public: true, health: () => signer.health() });
  return {
    signer,
    server,
    close: async () => {
      signer.stop();
      await server.close();
    },
  };
}

/** `bazaar price-signer`: serve in the foreground until Ctrl-C (or SIGTERM). */
export async function servePriceSigner(
  signerKey: string,
  markets: readonly SignedMarket[],
  opts: PriceSignerOptions & { host?: string; port?: number; token?: string | null; hyperliquidUrl?: string } = {},
): Promise<void> {
  const signer = new PriceSigner(signerKey, markets, {
    ...opts,
    reader: opts.reader ?? hyperliquidReader(opts.hyperliquidUrl),
    candles: opts.candles !== undefined ? opts.candles : hyperliquidCandles(opts.hyperliquidUrl),
  });
  const srv = await startPriceSigner(signer, opts);
  console.log(
    `price-signer on ${srv.server.url} (stream ${srv.server.streamUrl}), signing as ${signer.signer}, ` +
      `${markets.length} markets from Hyperliquid every ${signer.pollMs} ms${opts.token ? ", token required" : ""}`,
  );
  if (!markets.some((m) => m.feed === 2)) {
    console.warn("price-signer: no market prices feed 2 (ETH/USD): keepers price their gas with it, and fall back to their configured gas price");
  }
  await new Promise<void>((resolve) => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  await srv.close();
}
