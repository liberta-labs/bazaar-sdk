/**
 * The price signer: markets and schedules as given on the command line, Hyperliquid's answers read into
 * quotes, and the service driven as a keeper drives Pyth Pro, through the SDK's client, with every
 * price read back from its signed bytes.
 */

import { ProClient, feedIdHex, lazer } from "@liberta-labs/bazaar-sdk";
import type { Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";
import { MockPro } from "../src/devtools/mock-pro.js";
import {
  type CandleReader,
  DEFAULT_HISTORY_HOURS,
  FALLBACK_CONFIDENCE_BP,
  MAX_CONFIDENCE_BP,
  MIN_CONFIDENCE_BP,
  PriceSigner,
  type PriceSignerOptions,
  type PriceSignerServer,
  type Quote,
  candlesOf,
  checkMarkets,
  confidenceOf,
  dexOf,
  historyOf,
  historyStart,
  hyperliquidCandles,
  hyperliquidReader,
  parseMarket,
  quotesOf,
  startPriceSigner,
  symbolOf,
  usEquityOpen,
} from "../src/devtools/price-signer.js";

const KEY: Hex = `0x${"5a".repeat(32)}`;
const SIGNER = privateKeyToAddress(KEY);
const BTC = 1;
const NVDA = 1314;
const US = 1_000_000n;
const utc = (y: number, mo: number, d: number, h: number, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;

describe("markets", () => {
  it("parses FEED=COIN[@SCHEDULE]", () => {
    expect(parseMarket("1=BTC")).toEqual({ feed: 1, coin: "BTC", schedule: "24/7" });
    expect(parseMarket(" 1314 = xyz:NVDA @ us-equity ")).toEqual({ feed: 1314, coin: "xyz:NVDA", schedule: "us-equity" });
    expect(parseMarket("2=ETH@24/7").schedule).toBe("24/7");
    for (const bad of ["BTC", "=BTC", "1=", "0=BTC", "x=BTC", "1=BTC@weekdays", "1=xyz:", "1=a:b:c", "99999999999=BTC"]) {
      expect(() => parseMarket(bad), bad).toThrow(/--market/);
    }
  });

  it("refuses a feed or a coin given twice, and no markets at all", () => {
    expect(() => checkMarkets([parseMarket("1=BTC"), parseMarket("1=ETH")])).toThrow("feed 1 is given twice");
    expect(() => checkMarkets([parseMarket("1=BTC"), parseMarket("2=BTC")])).toThrow("BTC is given twice");
    expect(() => checkMarkets([])).toThrow("at least one --market");
  });

  it("names the dex and the registry symbol", () => {
    expect(dexOf("BTC")).toBe("");
    expect(dexOf("xyz:NVDA")).toBe("xyz");
    expect(symbolOf(parseMarket("1=BTC"))).toBe("Crypto.BTC/USD");
    expect(symbolOf(parseMarket("1314=xyz:NVDA@us-equity"))).toBe("Equity.US.NVDA/USD");
  });

  it("prices a US stock from Sunday 20:00 to Friday 20:00 New York time, in winter and in summer", () => {
    // November: New York is UTC-5.
    expect(usEquityOpen(utc(2026, 11, 18, 17))).toBe(true); // Wednesday noon
    expect(usEquityOpen(utc(2026, 11, 21, 0, 30))).toBe(true); // Friday 19:30
    expect(usEquityOpen(utc(2026, 11, 21, 1, 30))).toBe(false); // Friday 20:30
    expect(usEquityOpen(utc(2026, 11, 21, 17))).toBe(false); // Saturday noon
    expect(usEquityOpen(utc(2026, 11, 23, 0, 30))).toBe(false); // Sunday 19:30
    expect(usEquityOpen(utc(2026, 11, 23, 1, 30))).toBe(true); // Sunday 20:30
    expect(usEquityOpen(utc(2026, 11, 24, 8))).toBe(true); // Tuesday 03:00, the overnight session
    // July: New York is UTC-4.
    expect(usEquityOpen(utc(2026, 7, 17, 23, 30))).toBe(true); // Friday 19:30
    expect(usEquityOpen(utc(2026, 7, 18, 0, 30))).toBe(false); // Friday 20:30
  });
});

describe("Hyperliquid's answers", () => {
  const answer = [
    { universe: [{ name: "BTC" }, { name: "OLD", isDelisted: true }, { name: "ZERO" }, { name: "THIN" }, { name: "NOBOOK" }] },
    [
      { oraclePx: "64000.5", impactPxs: ["63999.5", "64001.5"] },
      { oraclePx: "1.0", impactPxs: null },
      { oraclePx: "0", impactPxs: null },
      { oraclePx: "10", impactPxs: ["9", "11"] },
      { oraclePx: "5", impactPxs: null },
    ],
  ];

  it("reads each live coin's reference price and impact spread", () => {
    const q = quotesOf(answer);
    expect([...q.keys()]).toEqual(["BTC", "THIN", "NOBOOK"]);
    expect(q.get("BTC")).toEqual({ price: 64000.5, halfSpread: 1 });
    expect(q.get("NOBOOK")).toEqual({ price: 5, halfSpread: null });
    for (const bad of [null, {}, [], [{}], [{ universe: [{ name: "A" }] }, []]]) expect(() => quotesOf(bad)).toThrow(/Hyperliquid/);
  });

  it("keeps the confidence between the floor and the cap", () => {
    const at = (halfSpread: number | null): number => confidenceOf({ price: 10_000, halfSpread });
    expect(at(0.01)).toBe((10_000 * MIN_CONFIDENCE_BP) / 10_000);
    expect(at(3)).toBe(3);
    expect(at(1_000)).toBe((10_000 * MAX_CONFIDENCE_BP) / 10_000);
    expect(at(null)).toBe((10_000 * FALLBACK_CONFIDENCE_BP) / 10_000);
  });

  it("asks the info endpoint for one dex at a time and refuses an error answer", async () => {
    const asked: unknown[] = [];
    let status = 200;
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(answer), { status });
    }) as typeof fetch;
    const read = hyperliquidReader("https://hl.example/info", fakeFetch);
    expect((await read("xyz")).get("BTC")?.price).toBe(64000.5);
    expect(asked).toEqual([{ type: "metaAndAssetCtxs", dex: "xyz" }]);
    status = 429;
    await expect(read("")).rejects.toThrow("Hyperliquid answered HTTP 429");
  });

  it("reads a coin's one-minute candles, oldest first, leaving out what it cannot read", async () => {
    const asked: unknown[] = [];
    const candles = [{ t: 180_000, o: "101.5" }, { t: 60_000, o: "100" }, { t: 120_000, o: "nan" }, { t: "x", o: "1" }, null, { t: 240_000, o: "103" }];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(candles), { status: 200 });
    }) as typeof fetch;
    const read = hyperliquidCandles("https://hl.example/info", fakeFetch);
    // The candle at 240,000 starts at the end of the span asked for: left out.
    expect(await read("xyz:NVDA", 60_000, 240_000)).toEqual([
      { t: 60_000, open: 100 },
      { t: 180_000, open: 101.5 },
    ]);
    expect(asked).toEqual([{ type: "candleSnapshot", req: { coin: "xyz:NVDA", interval: "1m", startTime: 60_000, endTime: 239_999 } }]);
    expect(() => candlesOf({ error: "bad request" })).toThrow("something other than a list of candles");
  });
});

describe("history from candles", () => {
  const btc = parseMarket("1=BTC");
  const nvda = parseMarket("1314=xyz:NVDA@us-equity");

  it("reads a market from the minute its history must reach, or a closed stock from the last minute it was open", () => {
    const wednesday = utc(2026, 11, 18, 17) * 1000 + 30_000; // Wednesday 12:00:30 New York
    expect(historyStart(btc, wednesday)).toBe(utc(2026, 11, 18, 17) * 1000);
    expect(historyStart(nvda, wednesday)).toBe(utc(2026, 11, 18, 17) * 1000);
    const saturday = utc(2026, 11, 21, 17) * 1000; // Saturday noon New York
    expect(historyStart(btc, saturday)).toBe(saturday);
    expect(historyStart(nvda, saturday)).toBe(utc(2026, 11, 21, 0, 59) * 1000); // Friday 19:59
  });

  it("records each open minute's opening trade, carries a price over a minute without one, and goes quiet at a close", () => {
    const minute = (i: number) => utc(2026, 11, 21, 0, 57) * 1000 + i * 60_000; // from Friday 19:57 New York
    const at = (i: number) => BigInt(minute(i)) * 1000n;
    const candles = [
      { t: minute(0), open: 150 },
      { t: minute(2), open: 151 },
      { t: minute(3), open: 152 },
      { t: minute(5), open: 153 },
    ];
    // 19:58 has no candle and keeps 150; at 20:00 the stock closes, quiet at 19:59's 151, and later trades are not its price.
    expect(historyOf(nvda, candles, minute(6))).toEqual([
      { atUs: at(0), usd: 150, live: true },
      { atUs: at(2), usd: 151, live: true },
      { atUs: at(3), usd: 151, live: false },
    ]);
    // Around the clock, every change is kept and nothing goes quiet; nothing at or after the end.
    expect(historyOf(btc, candles, minute(5))).toEqual([
      { atUs: at(0), usd: 150, live: true },
      { atUs: at(2), usd: 151, live: true },
      { atUs: at(3), usd: 152, live: true },
    ]);
    expect(historyOf(btc, [], minute(5))).toEqual([]);
  });
});

describe("the archive", () => {
  it("finds the era in force at any instant, and forgets history before a prune", async () => {
    let now = 1_000;
    const mock = new MockPro({ signerKey: KEY, clock: () => now, addEth: false, prices: {} });
    for (let i = 0; i < 50; i++) {
      now = 1_000 + i;
      mock.setPrice(BTC, 100 + i);
    }
    now = 1_100;
    for (const second of [1_000, 1_017, 1_049, 1_099]) {
      expect(mock.stateAt(BTC, BigInt(second) * US)!.price, String(second)).toBe(BigInt(100 + Math.min(second - 1_000, 49)) * 100_000_000n);
    }
    expect(mock.feeds()).toEqual([BTC]); // no ETH/USD invented
    mock.prune(1_020n * US);
    expect(mock.archiveStart()).toBe(1_020);
    expect(await mock.tick([BTC], 1_019)).toBeNull();
    expect((await mock.tick([BTC], 1_020))!.feeds[0]!.price).toBe(120n * 100_000_000n);
    expect((await mock.tick([BTC], 1_049))!.feeds[0]!.price).toBe(149n * 100_000_000n);
  });

  it("reaches back with history every feed has, and only once every feed it serves has some", async () => {
    let now = 2_000;
    const mock = new MockPro({ signerKey: KEY, clock: () => now, addEth: false, prices: {} });
    mock.prune(2_000n * US); // the service starts
    mock.setPrice(BTC, 110);
    mock.setPrice(NVDA, 210);
    now = 2_010;
    const btc = [
      { atUs: 1_000n * US, usd: 100, live: true },
      { atUs: 1_500n * US, usd: 105, live: false },
      { atUs: 2_000n * US, usd: 999, live: true }, // at the start: the service's own record answers for it
    ];
    expect(mock.loadHistory(new Map([[BTC, btc]]), 900n * US)).toBeNull(); // NVDA has none
    expect(mock.archiveStart()).toBe(2_000);
    // The archive reaches back as far as every feed does: NVDA's history starts at 1,200.
    expect(mock.loadHistory(new Map([[BTC, btc], [NVDA, [{ atUs: 1_200n * US, usd: 200, live: true }]]]), 900n * US)).toBe(1_200n * US);
    expect(mock.archiveStart()).toBe(1_200);
    expect(await mock.tick([BTC], 1_199)).toBeNull();
    const early = (await mock.tick([BTC, NVDA], 1_300))!;
    expect(early.feeds.map((f) => [f.price, f.generatedUs])).toEqual([
      [100n * 100_000_000n, 1_300n * US],
      [200n * 100_000_000n, 1_300n * US],
    ]);
    // Quiet from 1,500: the price carried forward with the time it went quiet.
    expect((await mock.tick([BTC], 1_700))!.feeds[0]).toMatchObject({ price: 105n * 100_000_000n, generatedUs: 1_500n * US });
    expect((await mock.tick([BTC], 2_005))!.feeds[0]!.price).toBe(110n * 100_000_000n);
    const unordered = [
      { atUs: 5n * US, usd: 1, live: true },
      { atUs: 5n * US, usd: 2, live: true },
    ];
    expect(() => mock.loadHistory(new Map([[BTC, unordered], [NVDA, unordered]]), 0n)).toThrow("not in order of time");
    expect(mock.archiveStart()).toBe(1_200);
  });
});

describe("the price signer", () => {
  let nowMs = utc(2026, 11, 18, 17) * 1000; // a Wednesday
  let quotes = new Map<string, Quote>();
  let failing = false;
  let srv: PriceSignerServer | null = null;
  const clients: ProClient[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close();
    await srv?.close();
    srv = null;
  });

  const start = async (startMs: number, extra: PriceSignerOptions = {}): Promise<PriceSigner> => {
    nowMs = startMs;
    quotes = new Map([
      ["BTC", { price: 64_000.5, halfSpread: 20 }],
      ["xyz:NVDA", { price: 158.22, halfSpread: 0.01 }],
    ]);
    failing = false;
    const signer = new PriceSigner(KEY, [parseMarket("1=BTC"), parseMarket("1314=xyz:NVDA@us-equity")], {
      reader: async (dex) => {
        if (failing) throw new Error("connection reset");
        return new Map([...quotes].filter(([coin]) => dexOf(coin) === dex));
      },
      now: () => nowMs,
      log: () => {},
      ...extra,
    });
    srv = await startPriceSigner(signer, { host: "127.0.0.1", port: 0 });
    return signer;
  };

  const client = (): ProClient => {
    const url = srv!.server.url;
    const c = new ProClient({
      restUrl: url,
      symbolsUrl: url,
      streamUrls: [srv!.server.streamUrl],
      isTrustedSigner: (a) => a.toLowerCase() === SIGNER.toLowerCase(),
    });
    clients.push(c);
    return c;
  };

  it("serves each market's price, signed with its key, as generated at the update's own time", async () => {
    const signer = await start(utc(2026, 11, 18, 17) * 1000);
    expect(signer.signer).toBe(SIGNER);
    const prints = await client().latest([feedIdHex(BTC), feedIdHex(NVDA)]);
    expect(prints.map((p) => [p.feedId, p.price, p.expo, p.signer])).toEqual([
      [feedIdHex(BTC), 6_400_050_000_000n, -8, SIGNER],
      [feedIdHex(NVDA), 15_822_000_000n, -8, SIGNER],
    ]);
    expect(prints[0]!.conf).toBe(2_000_000_000n); // the half spread, $20
    expect(prints[1]!.conf).toBe(1_582_200n); // the floor: 1 bp of $158.22
    expect(prints[0]!.generatedUs).toBe(prints[0]!.timestampUs);
    expect(await recoverOf(prints[0]!.blob)).toBe(SIGNER);
    const health = (await (await fetch(`${srv!.server.url}/health`)).json()) as { signer: string; feeds: { live: boolean }[] };
    expect(health.signer).toBe(SIGNER);
    expect(health.feeds.map((f) => f.live)).toEqual([true, true]);
    // A public service: no price controls.
    expect((await fetch(`${srv!.server.url}/mock/price`)).status).toBe(404);
    // Web pages on any origin may read the registry and /health, as they read Pyth's registry.
    const origin = { origin: "https://app.example" };
    for (const path of ["/v1/symbols", "/health"]) {
      const r = await fetch(`${srv!.server.url}${path}`, { headers: origin });
      expect(r.headers.get("access-control-allow-origin"), path).toBe("*");
      const pre = await fetch(`${srv!.server.url}${path}`, { method: "OPTIONS", headers: { ...origin, "access-control-request-method": "GET" } });
      expect(pre.status, path).toBe(204);
      expect(pre.headers.get("access-control-allow-origin"), path).toBe("*");
    }
    // A request for a price is no open route.
    const latest = await fetch(`${srv!.server.url}/v1/latest_price`, { method: "OPTIONS", headers: origin });
    expect(latest.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("carries a US stock's last price forward, generated when its session closed, until Sunday evening", async () => {
    const signer = await start(utc(2026, 11, 21, 0, 59) * 1000); // Friday 19:59 New York
    nowMs = utc(2026, 11, 21, 1, 0) * 1000 + 30_000; // Friday 20:00:30
    quotes.set("xyz:NVDA", { price: 170, halfSpread: 0.01 });
    await signer.poll();
    const closedAt = BigInt(nowMs) * 1000n;
    nowMs += 3_600_000; // an hour into the weekend
    const [weekend] = await client().latest([feedIdHex(NVDA)]);
    expect(weekend!.price).toBe(15_822_000_000n); // Friday's last price, not the one read after the close
    expect(weekend!.generatedUs).toBe(closedAt);
    nowMs = utc(2026, 11, 23, 1, 1) * 1000; // Sunday 20:01
    await signer.poll();
    const [open] = await client().latest([feedIdHex(NVDA)]);
    expect(open!.price).toBe(17_000_000_000n);
    expect(open!.generatedUs).toBe(open!.timestampUs);
  });

  it("stops passing off a price once Hyperliquid has not answered for three polls", async () => {
    const signer = await start(utc(2026, 11, 18, 17) * 1000);
    failing = true;
    nowMs += signer.staleAfterMs - 1;
    await signer.poll();
    const [still] = await client().latest([feedIdHex(BTC)]);
    expect(still!.generatedUs).toBe(still!.timestampUs); // within the window: live
    nowMs += 2;
    await signer.poll();
    const quietAt = BigInt(nowMs) * 1000n;
    nowMs += 10_000;
    const [stale] = await client().latest([feedIdHex(BTC)]);
    expect(stale!.generatedUs).toBe(quietAt);
    // The update is stamped on its channel's last 200 ms interval, so up to 200 ms short of the 10 s.
    expect(stale!.timestampUs - stale!.generatedUs).toBeGreaterThanOrEqual(9_800_000n);
    failing = false;
    await signer.poll();
    const [back] = await client().latest([feedIdHex(BTC)]);
    expect(back!.generatedUs).toBe(back!.timestampUs);
  });

  it("answers for past seconds from its archive, and for none before it started", async () => {
    const startedMs = utc(2026, 11, 18, 17) * 1000;
    const signer = await start(startedMs);
    nowMs += 5_000;
    quotes.set("BTC", { price: 65_000, halfSpread: 2 });
    await signer.poll();
    nowMs += 5_000;
    const c = client();
    const second = startedMs / 1000;
    expect((await c.atTick([feedIdHex(BTC)], second - 1))).toBeNull();
    expect((await c.atTick([feedIdHex(BTC)], second + 2))!.prints[0]!.price).toBe(6_400_050_000_000n);
    expect((await c.atTick([feedIdHex(BTC)], second + 6))!.prints[0]!.price).toBe(6_500_000_000_000n);
  });

  it("reaches its archive back a day with each market's candles when it starts", async () => {
    const startedMs = utc(2026, 11, 18, 17) * 1000; // Wednesday noon New York
    const fromMs = startedMs - DEFAULT_HISTORY_HOURS * 3_600_000;
    const asked: [string, number, number][] = [];
    const candles: CandleReader = async (coin, from, until) => {
      asked.push([coin, from, until]);
      return coin === "BTC"
        ? [
            { t: from, open: 60_000 },
            { t: from + 3_600_000, open: 61_000 },
          ]
        : [{ t: from, open: 150 }];
    };
    const signer = await start(startedMs, { candles, historyGapMs: 0 });
    await signer.historyLoaded();
    expect(asked).toEqual([
      ["BTC", fromMs, startedMs],
      ["xyz:NVDA", fromMs, startedMs],
    ]);
    const c = client();
    const second = fromMs / 1000;
    expect(await c.atTick([feedIdHex(BTC)], second - 1)).toBeNull();
    expect((await c.atTick([feedIdHex(BTC), feedIdHex(NVDA)], second))!.prints.map((p) => p.price)).toEqual([6_000_000_000_000n, 15_000_000_000n]);
    expect((await c.atTick([feedIdHex(BTC)], second + 3_600))!.prints[0]!.price).toBe(6_100_000_000_000n);
    // From its start, the service's own record answers.
    nowMs += 2_000;
    expect((await c.atTick([feedIdHex(BTC)], startedMs / 1000 + 1))!.prints[0]!.price).toBe(6_400_050_000_000n);
    expect(signer.health().archiveFrom).toBe(second);
  });

  it("keeps the archive starting with the service, and says why, when a market's candles cannot be read", async () => {
    const lines: string[] = [];
    const startedMs = utc(2026, 11, 18, 17) * 1000;
    let tries = 0;
    const candles: CandleReader = async (coin, from) => {
      if (coin === "BTC") {
        tries++;
        throw new Error("Hyperliquid answered HTTP 429 for BTC's candles");
      }
      return [{ t: from, open: 150 }];
    };
    const signer = await start(startedMs, { candles, historyGapMs: 0, log: (line) => lines.push(line) });
    await signer.historyLoaded();
    expect(tries).toBe(3);
    expect(signer.health().archiveFrom).toBe(startedMs / 1000);
    expect(lines).toEqual(["price-signer: the archive starts with the service, without history: BTC: Hyperliquid answered HTTP 429 for BTC's candles"]);
  });

  it("refuses a key that is not 32 bytes of hex, without quoting it", () => {
    const secret = `0x${"ab".repeat(31)}`;
    let message = "";
    try {
      new PriceSigner(secret, [parseMarket("1=BTC")]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe("the signing key must be 32 bytes of hex with its 0x");
    expect(message).not.toContain(secret.slice(2, 12));
  });
});

async function recoverOf(blob: Hex): Promise<string> {
  return lazer.recoverSigner(blob);
}
