import test from 'node:test';
import assert from 'node:assert/strict';
import { zonedTimeToUtc } from './market-calendar.js';
import {
  createMassivePriceProvider, MASSIVE_MAX_BODY, MASSIVE_MIN_GAP_MS, MASSIVE_ORIGIN, MASSIVE_REQUEST_CAP, massiveRequestUrl, massiveSessionDate,
} from './price-massive.js';
import { fetchRange, priceIdentity, type PriceFetchRequest, type PriceIdentity } from './price-provider.js';
import { secretForms } from './price-wire.js';

// 2026-11-11 03:50 ET.
const NOW = Date.parse('2026-11-11T08:50:00Z');
const KEY = 'massive-fake-key-0123456789';
const AAPL = priceIdentity('nasdaq:AAPL')!;
const SPY = priceIdentity('arca:SPY')!;
const FAR = NOW + 3_600_000;

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}
function harness(handler: Handler, env: Record<string, string | undefined> = { US_PRICE_API_KEY: KEY }, sleepSkew = 0) {
  let clock = NOW;
  const requests: { raw: string; url: URL; init: RequestInit; at: number }[] = [];
  const sleeps: number[] = [];
  const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const raw = String(input);
    requests.push({ raw, url: new URL(raw), init: init ?? {}, at: clock });
    return handler(new URL(raw), init ?? {});
  }) as typeof fetch;
  const provider = createMassivePriceProvider(env, {
    fetcher, now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms > sleepSkew ? ms - sleepSkew : ms; },
  });
  return { provider, requests, sleeps };
}

const etMidnight = (date: string) => zonedTimeToUtc(date, '00:00', 'America/New_York');
const DATES = ['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'];
function results(dates: string[]) {
  return dates.map((date, index) => ({ o: 100 + index, h: 110 + index, l: 90 + index, c: 101 + index, v: 1000, vw: 100, n: 10, t: etMidnight(date) }));
}
function aggs(ticker: string, rows: unknown[], extra: Record<string, unknown> = {}): Response {
  return json({ ticker, adjusted: true, queryCount: rows.length, resultsCount: rows.length, status: 'OK', request_id: 'req-1', results: rows, ...extra });
}
const request = (identity: PriceIdentity = AAPL): PriceFetchRequest => ({ identity, ...fetchRange(identity, null, NOW) });

test('Massive sends the key only as a Bearer header to the exact aggregates path', async () => {
  const massive = harness(url => aggs(url.pathname.split('/')[4]!, results(DATES)));
  const result = await massive.provider.fetch(request(), FAR);
  assert.equal(result.code, 'ok');
  assert.equal(result.providerCode, 'status:OK');
  const [{ raw, url, init }] = massive.requests;
  assert.equal(raw, `${MASSIVE_ORIGIN}/v2/aggs/ticker/AAPL/range/1/day/2024-11-12/2026-11-10?adjusted=true&sort=asc&limit=50000`);
  assert.equal(raw, massiveRequestUrl(request()));
  assert.equal(url.origin, MASSIVE_ORIGIN);
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(init.headers, { Accept: 'application/json', Authorization: `Bearer ${KEY}` });
  for (const form of secretForms([KEY])) {
    assert.ok(!raw.includes(form), 'the key never goes in the URL');
    assert.ok(!JSON.stringify(result).includes(form));
  }
  assert.deepEqual(result.bars.map(bar => bar.date), DATES);
  assert.ok(result.bars.every(bar => bar.adjClose === bar.close), 'adjClose equals close');
  assert.deepEqual(result.bars[0], { date: '2026-11-05', open: 100, high: 110, low: 90, close: 101, volume: 1000, adjClose: 101 });
});

test('Massive starts requests at least 13 s apart, even when a timer ends a millisecond early', async () => {
  const massive = harness(url => aggs(url.pathname.split('/')[4]!, []), undefined, 1);
  for (const key of ['arca:SPY', 'nasdaq:AAPL', 'nasdaq:NVDA']) {
    assert.equal((await massive.provider.fetch(request(priceIdentity(key)!), FAR)).code, 'ok');
  }
  assert.equal(massive.requests.length, 3);
  for (let index = 1; index < massive.requests.length; index += 1) {
    assert.ok(massive.requests[index]!.at - massive.requests[index - 1]!.at >= MASSIVE_MIN_GAP_MS);
  }
  assert.deepEqual(massive.sleeps, [MASSIVE_MIN_GAP_MS, 1, MASSIVE_MIN_GAP_MS, 1]);
});

test('Massive caps requests per instance and skips a request that cannot end by the deadline', async () => {
  const massive = harness(url => aggs(url.pathname.split('/')[4]!, []));
  const codes: string[] = [];
  for (let index = 0; index < MASSIVE_REQUEST_CAP + 1; index += 1) codes.push((await massive.provider.fetch(request(), FAR * 10)).code);
  assert.equal(massive.requests.length, MASSIVE_REQUEST_CAP);
  assert.equal(codes.at(-1), 'skipped_budget');
  const tight = harness(url => aggs(url.pathname.split('/')[4]!, []));
  assert.equal((await tight.provider.fetch(request(), NOW + 10_000)).code, 'skipped_budget');
  assert.equal(tight.requests.length, 0);
});

test('Massive reports next_url or a short result list as truncated and never follows it', async () => {
  const next = harness(() => aggs('AAPL', results(DATES), { next_url: 'https://api.massive.com/v2/aggs/ticker/AAPL/range/1/day/x?cursor=abc' }));
  const result = await next.provider.fetch(request(), FAR);
  assert.equal(result.code, 'truncated');
  assert.deepEqual(result.bars, []);
  assert.equal(next.requests.length, 1);
  const short = harness(() => aggs('AAPL', results(DATES), { resultsCount: 9 }));
  assert.equal((await short.provider.fetch(request(), FAR)).code, 'truncated');
});

test('Massive response checks: adjusted, ticker, midnight timestamps and the calendar', async () => {
  const cases: [string, Handler, string][] = [
    ['adjusted:false', () => aggs('AAPL', results(DATES), { adjusted: false }), 'not_adjusted'],
    ['ticker', () => aggs('AAPLX', results(DATES)), 'identity_mismatch'],
    ['non-midnight t', () => aggs('AAPL', [...results(DATES), { ...results(['2026-11-04'])[0], t: etMidnight('2026-11-04') + 3_600_000 }]), 'bad_timestamp'],
    ['nanosecond t', () => aggs('AAPL', [{ ...results(['2026-11-04'])[0], t: etMidnight('2026-11-04') * 1e6 }]), 'bad_timestamp'],
    ['holiday', () => aggs('AAPL', results([...DATES, '2026-11-26'])), 'calendar_mismatch'],
    ['weekend', () => aggs('AAPL', results(['2026-11-07'])), 'calendar_mismatch'],
    ['status', () => json({ status: 'ERROR', ticker: 'AAPL', adjusted: true, results: [] }), 'provider_error'],
    ['not json', () => new Response('<html>', { status: 200 }), 'bad_json'],
    ['array', () => json([1, 2]), 'bad_json'],
  ];
  for (const [name, handler, code] of cases) {
    const massive = harness(handler);
    const result = await massive.provider.fetch(request(), FAR);
    assert.equal(result.code, code, name);
    assert.deepEqual(result.bars, [], name);
  }
  const delayed = harness(() => aggs('AAPL', results(DATES), { status: 'DELAYED' }));
  assert.equal((await delayed.provider.fetch(request(), FAR)).code, 'ok');
  const failed = harness(() => json({ status: 'ERROR' }));
  assert.equal((await failed.provider.fetch(request(), FAR)).providerCode, 'status:ERROR');
});

test('Massive drops malformed, not-yet-closed and uncovered bars and flags odd ones', async () => {
  const today = results(['2026-11-11'])[0]!;
  const massive = harness(() => aggs('AAPL', [
    ...results(['2026-11-09']), { ...results(['2026-11-10'])[0], c: 0 }, { ...today, t: etMidnight('2026-11-11') },
    { ...results(['2019-12-31'])[0] }, { ...results(['2026-11-06'])[0], v: undefined, o: 0 }, 'junk',
  ]));
  const result = await massive.provider.fetch(request(), FAR);
  assert.equal(result.code, 'ok');
  assert.deepEqual(result.bars.map(bar => bar.date), ['2026-11-06', '2026-11-09']);
  assert.deepEqual(result.bars[0]!.flags, ['zero_open', 'zero_volume', 'out_of_range', 'missing_field']);
  assert.equal(result.counts.malformed, 2);
  assert.equal(result.counts.notClosed, 1);
  assert.equal(result.counts.outsideValidity, 1);
  assert.equal(result.counts.flagged, 1);
  assert.equal(result.counts.rows, 6);
});

test('Massive 401 and 429 stop the provider; 403 does not', async () => {
  for (const status of [401, 429]) {
    const massive = harness(() => json({ status: 'ERROR' }, status));
    assert.equal((await massive.provider.fetch(request(), FAR)).code, `http_${status}`);
    assert.equal((await massive.provider.fetch(request(SPY), FAR)).code, 'stopped');
    assert.equal(massive.requests.length, 1);
  }
  const forbidden = harness(() => json({ status: 'NOT_AUTHORIZED' }, 403));
  const first = await forbidden.provider.fetch(request(), FAR);
  assert.equal(first.code, 'http_403');
  assert.equal(first.providerCode, 'status:NOT_AUTHORIZED');
  assert.equal((await forbidden.provider.fetch(request(SPY), FAR)).code, 'http_403');
  assert.equal(forbidden.requests.length, 2);
});

test('Massive discards echoed keys and oversized bodies, and maps thrown fetches to network', async () => {
  const echo = harness(() => json({ status: 'ERROR', error: `Unknown API Key ${KEY}` }, 401));
  const echoed = await echo.provider.fetch(request(), FAR);
  assert.equal(echoed.code, 'echoed_secret');
  assert.equal(echoed.providerCode, null);
  const echoOk = harness(() => aggs('AAPL', results(DATES), { request_id: `Bearer ${KEY}` }));
  assert.equal((await echoOk.provider.fetch(request(), FAR)).code, 'echoed_secret');
  const big = harness(() => aggs('AAPL', [], { pad: 'x'.repeat(MASSIVE_MAX_BODY) }));
  assert.equal((await big.provider.fetch(request(), FAR)).code, 'too_large');
  const thrown = harness(() => { throw new Error(`connect failed Authorization: Bearer ${KEY}`); });
  const network = await thrown.provider.fetch(request(), FAR);
  assert.equal(network.code, 'network');
  for (const form of secretForms([KEY])) {
    assert.ok(!JSON.stringify([echoed, network]).includes(form));
  }
});

test('Massive refuses unsafe settings, a missing key and a foreign identity without a request', async () => {
  for (const [env, identity, code] of [
    [{ US_PRICE_API_KEY: KEY, NODE_DEBUG: 'net' }, AAPL, 'unsafe_env'],
    [{ US_PRICE_API_KEY: KEY, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, AAPL, 'unsafe_env'],
    [{ US_PRICE_API_KEY: '' }, AAPL, 'not_configured'],
    [{ US_PRICE_API_KEY: KEY }, priceIdentity('krx:005930')!, 'identity_mismatch'],
  ] as const) {
    const massive = harness(() => aggs('AAPL', []), env);
    assert.equal((await massive.provider.fetch({ ...request(), identity }, FAR)).code, code);
    assert.equal(massive.requests.length, 0);
  }
});

// ---------------------------------------------------------------------------
// Nasdaq 23/5 (from the 2026-12-07 session): a bar stamped 21:00 ET the evening before is that session's bar
// ---------------------------------------------------------------------------

const etAt = (date: string, time: string) => zonedTimeToUtc(date, time, 'America/New_York');
// t values of the AAPL response received 2026-12-09 19:15 UTC (D-6); every price in these tests is synthetic.
const OBSERVED_T = [1796014800000, 1796101200000, 1796187600000, 1796274000000, 1796360400000, 1796608800000, 1796695200000];
let stampedRows = 0;
function stampedRow(t: number) {
  stampedRows += 1;
  return { o: 100 + stampedRows, h: 120 + stampedRows, l: 90 + stampedRows, c: 101 + stampedRows, v: 1000 + stampedRows, vw: 100, n: 10, t };
}
/** One AAPL fetch whose response holds `rows`, received at `nowIso`. */
async function fetchStamped(rows: unknown[], nowIso: string) {
  let clock = Date.parse(nowIso);
  const provider = createMassivePriceProvider({ US_PRICE_API_KEY: KEY }, {
    fetcher: (async () => aggs('AAPL', rows)) as typeof fetch, now: () => clock, sleep: async ms => { clock += ms; },
  });
  return provider.fetch({ identity: AAPL, ...fetchRange(AAPL, null, clock) }, clock + 600_000);
}
const sessionDates = (result: { bars: readonly { date: string }[] }) => result.bars.map(bar => bar.date);

test('massiveSessionDate reads 00:00 ET as that date and 21:00 ET as the next date, and nothing else', () => {
  assert.equal(massiveSessionDate('NASDAQ', etAt('2026-12-04', '00:00')), '2026-12-04');
  assert.equal(massiveSessionDate('NASDAQ', etAt('2026-12-06', '21:00')), '2026-12-07');
  // 21:00 on the wall clock on both sides of both 2027 DST changes (the daylight-time form is assumed, not yet seen).
  assert.equal(new Date(etAt('2027-03-14', '21:00')).toISOString(), '2027-03-15T01:00:00.000Z');
  assert.equal(massiveSessionDate('NASDAQ', etAt('2027-03-14', '21:00')), '2027-03-15');
  assert.equal(new Date(etAt('2027-11-07', '21:00')).toISOString(), '2027-11-08T02:00:00.000Z');
  assert.equal(massiveSessionDate('NASDAQ', etAt('2027-11-07', '21:00')), '2027-11-08');
  for (const t of [etAt('2026-12-07', '04:00'), etAt('2026-12-06', '20:00'), etAt('2026-12-07', '09:30'), etAt('2026-12-06', '21:00') + 1,
    Date.parse('2027-03-15T02:00:00Z'), Date.parse('2027-11-08T01:00:00Z'), etAt('2026-12-06', '21:00') * 1000]) {
    assert.equal(massiveSessionDate('NASDAQ', t), null, new Date(t).toISOString());
  }
});

test('Massive 23/5: the observed window of 00:00 ET and 21:00 ET bars maps every bar to its session', async () => {
  assert.deepEqual(OBSERVED_T.slice(5), [etAt('2026-12-06', '21:00'), etAt('2026-12-07', '21:00')]);
  const rows = OBSERVED_T.map(stampedRow);
  const result = await fetchStamped(rows, '2026-12-09T19:15:29.880Z');
  assert.equal(result.code, 'ok');
  assert.deepEqual(sessionDates(result), ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08']);
  assert.deepEqual(result.bars.map(bar => [bar.open, bar.close, bar.adjClose]), rows.map(item => [item.o, item.c, item.c]));
  assert.equal(result.counts.kept, 7);
});

test('Massive 23/5: the running session, stamped the evening before, is not closed at the job hour', async () => {
  const rows = [stampedRow(etAt('2026-12-06', '21:00')), stampedRow(etAt('2026-12-07', '21:00')), stampedRow(etAt('2026-12-08', '21:00'))];
  const result = await fetchStamped(rows, '2026-12-09T06:30:00Z'); // 01:30 EST, the full job's hour
  assert.deepEqual([result.code, sessionDates(result), result.counts.notClosed], ['ok', ['2026-12-07', '2026-12-08'], 1]);
  // The 2026-12-24 early close is closed from 13:00 ET.
  const early = [stampedRow(etAt('2026-12-23', '21:00'))];
  assert.equal((await fetchStamped(early, '2026-12-24T17:30:00Z')).counts.notClosed, 1);
  assert.deepEqual(sessionDates(await fetchStamped(early, '2026-12-24T18:30:00Z')), ['2026-12-24']);
});

test('Massive 23/5: daylight time and weekday-holiday evenings (assumed forms) map to the next session', async () => {
  const dst = await fetchStamped(['2027-03-11', '2027-03-14', '2027-11-04', '2027-11-07'].map(date => stampedRow(etAt(date, '21:00'))), '2027-11-10T06:30:00Z');
  assert.deepEqual([dst.code, sessionDates(dst)], ['ok', ['2027-03-12', '2027-03-15', '2027-11-05', '2027-11-08']]);
  // Martin Luther King Jr. Day evening, and Thanksgiving evening before the 13:00 ET early close.
  const holiday = await fetchStamped([stampedRow(etAt('2027-01-18', '21:00')), stampedRow(etAt('2027-11-25', '21:00'))], '2027-11-27T06:30:00Z');
  assert.deepEqual([holiday.code, sessionDates(holiday)], ['ok', ['2027-01-19', '2027-11-26']]);
});

test('Massive 23/5 stays fail-closed: any other stamp, or an evening before a non-session day, rejects the response', async () => {
  const cases: [string, number, string][] = [
    ['Friday 21:00 (Saturday)', etAt('2026-12-11', '21:00'), 'calendar_mismatch'],
    ['2026-12-24 21:00 (Christmas)', etAt('2026-12-24', '21:00'), 'calendar_mismatch'],
    ['04:00 ET of the session date', etAt('2026-12-07', '04:00'), 'bad_timestamp'],
    ['20:00 ET the day before', etAt('2026-12-06', '20:00'), 'bad_timestamp'],
    ['09:30 ET', etAt('2026-12-07', '09:30'), 'bad_timestamp'],
    ['21:00 ET plus 1 ms', etAt('2026-12-06', '21:00') + 1, 'bad_timestamp'],
    ['22:00 EDT (a fixed 02:00 UTC)', Date.parse('2027-03-15T02:00:00Z'), 'bad_timestamp'],
    ['microseconds', etAt('2026-12-06', '21:00') * 1000, 'bad_timestamp'],
    ['nanoseconds', etAt('2026-12-06', '21:00') * 1e6, 'bad_timestamp'],
  ];
  for (const [name, t, code] of cases) {
    const result = await fetchStamped([stampedRow(etAt('2026-12-03', '00:00')), stampedRow(t)], '2027-11-10T06:30:00Z');
    assert.deepEqual([result.code, result.bars], [code, []], name);
  }
});

test('Massive 23/5: one session in both forms is a duplicate when equal and rejects the response when not', async () => {
  const bar = { o: 1, h: 2, l: 0.5, c: 1.5, v: 10 };
  const same = await fetchStamped([{ ...bar, t: etAt('2026-12-07', '00:00') }, { ...bar, t: etAt('2026-12-06', '21:00') }], '2026-12-09T06:30:00Z');
  assert.deepEqual([same.code, same.counts.duplicates, sessionDates(same)], ['ok', 1, ['2026-12-07']]);
  const differ = await fetchStamped([{ ...bar, t: etAt('2026-12-07', '00:00') }, { ...bar, c: 1.6, t: etAt('2026-12-06', '21:00') }], '2026-12-09T06:30:00Z');
  assert.equal(differ.code, 'duplicate_dates');
});
