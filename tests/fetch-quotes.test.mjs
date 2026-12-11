import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cnyesQuote, yahooQuote, collectQuotes, normalize, inQuoteWindow, parseRpc, run, GROUPS } from '../scripts/fetch-quotes.mjs';

// Synthetic exchange responses: deterministic regression tests, never production prices.
const AT = new Date('2026-11-03T09:30:00+08:00');
const SYMBOLS = GROUPS.flatMap(g => g.codes.map(code => ({ code, market: g.market })));
const opts = { now: () => AT, wait: async () => {}, random: () => 0 };
const raw = (overrides = {}) => ({ code: '3037', date: '2026-11-03', time: '09:30:00', last: '100', bid: '99', ask: '101', ...overrides });
const mis = (symbols = SYMBOLS, overrides = {}) => new Response(JSON.stringify({ msgArray: symbols.map(s => ({
  c: s.code, ex: s.market, d: '20261103', t: '09:30:00', tlong: String(AT.getTime()), z: '100', b: '99_98_', a: '101_102_', ...overrides,
})) }), { headers: { 'content-type': 'application/json' } });
const relay = (init, overrides = {}) => {
  const req = JSON.parse(init.body), code = req.params.arguments.codes[0];
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { structuredContent: { quotes: [raw({ code, ...overrides })] } } }), { headers: { 'content-type': 'application/json' } });
};

for (const [label, data, mode] of [
  ['fresh trade', {}, 'last_trade'],
  ['fresh one-sided book', { last: '-', bid: '-', ask: '101' }, 'bid_ask_only'],
  ['zero trade', { last: '0', bid: '-', ask: '-' }, 'unusable'],
  ['negative trade', { last: '-1', bid: '-', ask: '-' }, 'unusable'],
  ['future times', { time: '09:30:01' }, 'unusable'],
  ['previous day', { date: '2026-11-02' }, 'unusable'],
  ['missing direct trade time', { _last_trade_time: null }, 'bid_ask_only'],
  ['stale trade fresh book', { _last_trade_time: '09:00:00' }, 'bid_ask_only'],
  ['exactly 300 seconds', { time: '09:25:00' }, 'last_trade'],
  ['301 seconds', { time: '09:24:59' }, 'unusable'],
]) test(`normalization: ${label}`, () => assert.equal(normalize(raw(data), 'tse', new Map(), AT).analysis_mode, mode));

test('carried trade retains its original timestamp and cannot cross dates', () => {
  const prev = new Map([['3037', { date: '2026-11-03', last_trade: 100, last_trade_time: '09:00:00' }]]);
  const q = normalize(raw({ last: '-' }), 'tse', prev, AT);
  assert.equal(q.last_trade_age_seconds, 1800);
  assert.equal(q.analysis_mode, 'bid_ask_only');
  assert.equal(normalize(raw({ last: '-', date: '2026-11-04' }), 'tse', prev, AT).last_trade, null);
});

test('official source succeeds without calling relay', async () => {
  let calls = 0;
  const r = await collectQuotes({ ...opts, fetch: async url => { calls++; assert.equal(new URL(url).hostname, 'mis.twse.com.tw'); return mis(); } });
  assert.equal(calls, 1); assert.equal(r.status.success, true); assert.equal(r.latest.quotes.length, 8);
});

test('temporary official timeout recovers with backoff', async () => {
  let calls = 0; const delays = [];
  const r = await collectQuotes({ ...opts, wait: async ms => delays.push(ms), fetch: async () => {
    if (++calls === 1) throw new Error('timeout'); return mis();
  } });
  assert.equal(calls, 2); assert.equal(r.status.success, true); assert.deepEqual(delays, [500]);
  assert.match(r.status.errors[0], /timeout/);
});

test('official retries request only missing symbols; fallback isolates one bad symbol', async () => {
  let direct = 0; const relayCodes = [];
  const r = await collectQuotes({ ...opts, fetch: async (url, init) => {
    if (new URL(url).hostname === 'mis.twse.com.tw') {
      direct++;
      if (direct > 1) assert.equal(new URL(url).searchParams.get('ex_ch'), 'otc_6147.tw');
      return mis(SYMBOLS.filter(s => s.code !== '6147'));
    }
    relayCodes.push(JSON.parse(init.body).params.arguments.codes[0]); return relay(init);
  } });
  assert.equal(direct, 3); assert.deepEqual(relayCodes, ['6147']); assert.equal(r.status.success, true);
});

test('MCP SSE ignores notifications and assembles multiline response', () => {
  const sse = ': ping\r\n\r\ndata: {"method":"notifications/progress"}\r\n\r\nevent: message\r\ndata: {"id":7,\r\ndata: "result":{"structuredContent":{"quotes":[]}}}\r\n\r\n';
  assert.deepEqual(parseRpc(sse, 'text/event-stream', 7), { structuredContent: { quotes: [] } });
  assert.throws(() => parseRpc('{"id":8,"result":{}}', 'application/json', 7), /matching/);
});

test('freshness is checked again after retries, not at request start', async () => {
  let clock = AT; let calls = 0;
  const r = await collectQuotes({ ...opts, now: () => clock, fetch: async (url, init) => {
    if (new URL(url).hostname === 'mis.twse.com.tw') {
      calls++;
      // One valid symbol at exactly five minutes old; other symbols trigger retries.
      return mis(SYMBOLS.slice(0, 1), { t: '09:25:00', tlong: String(AT.getTime() - 300000) });
    }
    clock = new Date(AT.getTime() + 2000);
    if (new URL(url).hostname === 'twse-mcp.taux.io') {
      const code = JSON.parse(init.body).params.arguments.codes[0];
      return relay(init, code === '3037' ? { time: '09:25:00' } : {});
    }
    throw new Error('independent feed unavailable');
  } });
  assert.equal(calls, 3); assert.equal(r.status.success, false);
  assert.ok(r.latest.missing_codes.includes('3037'));
  assert.equal(r.latest.quotes.some(q => q.code === '3037'), false);
  assert.equal(r.latest.complete, false);
});

test('stale/future official timestamps cannot be published; stale fallback remains incomplete', async () => {
  for (const tlong of [String(AT.getTime() + 60000), String(AT.getTime() - 301000), 'invalid']) {
    const r = await collectQuotes({ ...opts, fetch: async (url, init) => new URL(url).hostname === 'mis.twse.com.tw'
      ? mis(SYMBOLS, { tlong }) : relay(init, { date: '2026-11-02' }) });
    assert.equal(r.status.success, false); assert.equal(r.latest.quotes.length, 0);
  }
});

test('relay concurrency is bounded and one failed stock does not discard other stocks', async () => {
  let active = 0, maxActive = 0;
  const r = await collectQuotes({ ...opts, fetch: async (url, init) => {
    if (new URL(url).hostname === 'mis.twse.com.tw') throw new Error('offline');
    active++; maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setImmediate(resolve)); active--;
    if (JSON.parse(init.body).params.arguments.codes[0] === '3037') return new Response('', { status: 503 });
    return relay(init);
  } });
  assert.ok(maxActive <= 4); assert.ok(maxActive > 1);
  assert.equal(r.status.state, 'partial'); assert.equal(r.latest.quotes.length, 7);
  assert.deepEqual(r.latest.missing_codes, ['3037']);
});

test('outage invalidates old complete snapshot on disk and writes diagnostic status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'twse-test-'));
  const root = pathToFileURL(dir + '/');
  try {
    await writeFile(new URL('latest.json', root), JSON.stringify({ complete: true, quotes: [] }));
    const r = await run({ ...opts, root, fetch: async () => { throw new Error('source unavailable'); } });
    assert.equal(r.status.state, 'unavailable');
    const latest = JSON.parse(await readFile(new URL('latest.json', root)));
    assert.equal(latest.complete, false); assert.equal(latest.quotes.length, 0); assert.equal(latest.missing_codes.length, 8);
    assert.equal(JSON.parse(await readFile(new URL('status.json', root))).success, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('off-hours and weekends are explicit skips, with no network or fabricated success', async () => {
  for (const stamp of ['2026-11-03T08:59:59+08:00', '2026-11-03T13:35:01+08:00', '2026-11-03T16:00:00+08:00', '2026-11-07T09:30:00+08:00']) {
    const r = await collectQuotes({ now: () => new Date(stamp), fetch: async () => { assert.fail('must not fetch'); } });
    assert.equal(r.skipped, true); assert.equal(r.status.success, null); assert.equal(r.status.state, 'skipped_outside_session');
  }
  assert.equal(inQuoteWindow(new Date('2026-11-03T09:00:00+08:00')), true);
  assert.equal(inQuoteWindow(new Date('2026-11-03T13:35:00+08:00')), true);
});

test('publishing never replaces newer data with a slow or duplicated older run', async () => {
  const { shouldPublish } = await import('../scripts/should-publish-quotes.mjs');
  const current = { attempted_at: '2026-11-03T09:30:00+08:00' };
  assert.equal(shouldPublish({ attempted_at: '2026-11-03T09:29:00+08:00', completed_at: '2026-11-03T09:32:00+08:00' }, current), false);
  assert.equal(shouldPublish(current, current), false);
  assert.equal(shouldPublish({ attempted_at: '2026-11-03T09:31:00+08:00' }, current), true);
  assert.equal(shouldPublish({ attempted_at: 'invalid' }, current), false);
});

test('off-hours run preserves historical data but explicitly marks status skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'twse-test-'));
  const root = pathToFileURL(dir + '/');
  try {
    const old = JSON.stringify({ fetched_at: '2026-11-03T13:30:00+08:00', complete: true, quotes: [] });
    await writeFile(new URL('latest.json', root), old);
    await run({ root, now: () => new Date('2026-11-03T16:00:00+08:00'), fetch: () => assert.fail('must not fetch') });
    assert.equal(await readFile(new URL('latest.json', root), 'utf8'), old);
    assert.equal(JSON.parse(await readFile(new URL('status.json', root))).state, 'skipped_outside_session');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('damaged previous quote structure does not prevent a new successful fetch', async () => {
  const r = await collectQuotes({ ...opts, previous: { quotes: {} }, fetch: async () => mis() });
  assert.equal(r.status.success, true);
});

const yahoo = (code = '6147', market = 'otc', changes = {}) => ({ chart: { error: null, result: [{
  meta: { symbol: code + (market === 'otc' ? '.TWO' : '.TW'), currency: 'TWD',
    exchangeName: market === 'otc' ? 'TWO' : 'TAI', exchangeTimezoneName: 'Asia/Taipei',
    regularMarketTime: AT.getTime() / 1000, regularMarketPrice: 100,
    regularMarketDayHigh: 102, regularMarketDayLow: 98, regularMarketVolume: 100000,
    chartPreviousClose: 101, currentTradingPeriod: { regular: { start: AT.getTime() / 1000 - 1800 } }, ...changes },
  timestamp: [AT.getTime() / 1000 - 1800], indicators: { quote: [{ open: [99] }] }
}] } });
test('independent fallback validates identity, exchange, dates and original trade time', () => {
  assert.equal(yahooQuote(yahoo(), '6147', 'otc', AT).volume, 100);
  for (const changes of [{symbol:'3037.TW'}, {currency:'USD'}, {exchangeName:'TAI'},
    {regularMarketTime:AT.getTime()/1000-301}, {regularMarketTime:AT.getTime()/1000+1},
    {regularMarketTime:AT.getTime()/1000-86400}, {regularMarketPrice:0}]) {
    assert.throws(() => yahooQuote(yahoo('6147','otc',changes),'6147','otc',AT));
  }
});
test('independent fallback rescues only the failed symbol without altering valid official peers', async () => {
  const rescued = [];
  const r = await collectQuotes({...opts,fetch:async(url,init)=>{
    if(new URL(url).hostname==='mis.twse.com.tw')return mis(SYMBOLS.filter(s=>s.code!=='6147'));
    if(new URL(url).hostname==='twse-mcp.taux.io')return relay(init,{date:'2026-11-02'});
    if(new URL(url).hostname==='ws.api.cnyes.com')return Response.json({statusCode:503,data:[]});
    rescued.push(new URL(url).pathname);
    return new Response(JSON.stringify(yahoo()),{headers:{'content-type':'application/json'}});
  }});
  assert.equal(r.latest.complete,true);
  assert.equal(rescued.length,1);
  assert.equal(r.latest.quotes.find(q=>q.code==='6147').analysis_mode,'last_trade');
  assert.match(r.latest.quotes.find(q=>q.code==='3037').quote_source,/TWSE MIS/);
});

const cnyes = (code='6147', changes={}) => ({statusCode:200,data:[{
  '0':`TWS:${code}:STOCK`, '800013':`TWS:${code}:STOCK`, '200010':code,
  '200061':'COMMON', '200009':'test', '200007':AT.getTime()/1000,
  '6':100, '12':102, '13':98, '200013':125, ...changes,
}]});
test('Cnyes requires exact Taiwan stock identity and an original fresh trade time', () => {
  const q=cnyesQuote(cnyes(),'6147','otc',AT);
  assert.equal(q.last,100); assert.equal(q.volume,125);
  assert.equal(q.open,null); assert.equal(q.prev_close,null);
  assert.equal(q.bid,null); assert.equal(q.ask,null);
  for(const changes of [{'0':'TWS:3037:STOCK'},{'800013':'TWS:3037:STOCK'},
    {'200010':'3037'},{'200061':'INDEX'},{'200007':null},{'200007':String(AT.getTime()/1000)},
    {'200007':AT.getTime()/1000-301},{'200007':AT.getTime()/1000+1},
    {'200007':AT.getTime()/1000-86400},{'6':0}])
    assert.throws(()=>cnyesQuote(cnyes('6147',changes),'6147','otc',AT));
  assert.throws(()=>cnyesQuote(cnyes(),'6147','tse',AT));
  assert.equal(cnyesQuote(cnyes('6147',{'200007':AT.getTime()/1000-300}),'6147','otc',AT).last,100);
});
test('Cnyes rescues all missing stocks without overwriting fresh official peers or calling delayed Yahoo',async()=>{
  const rescued=[];
  const r=await collectQuotes({...opts,fetch:async(url,init)=>{
    const host=new URL(url).hostname;
    if(host==='mis.twse.com.tw')return mis(SYMBOLS.filter(s=>['3037','1802','8358'].includes(s.code)));
    if(host==='twse-mcp.taux.io')return relay(init,{date:'2026-11-02'});
    if(host==='ws.api.cnyes.com'){
      const code=new URL(url).pathname.split(':')[1]; rescued.push(code);
      return Response.json(cnyes(code));
    }
    assert.fail('must not call delayed Yahoo after successful Cnyes recovery');
  }});
  assert.equal(r.latest.complete,true);assert.equal(r.latest.quotes.length,8);
  assert.deepEqual(rescued.sort(),['1303','2408','3189','6147','8046']);
  assert.match(r.latest.quotes.find(q=>q.code==='3037').quote_source,/TWSE MIS/);
  assert.match(r.latest.quotes.find(q=>q.code==='3189').source_url,/cnyes/);
});
test('delayed Cnyes remains rejected and permits timestamp-validated Yahoo recovery',async()=>{
  const r=await collectQuotes({...opts,fetch:async(url,init)=>{
    const host=new URL(url).hostname;
    if(host==='mis.twse.com.tw')return mis(SYMBOLS.filter(s=>s.code!=='6147'));
    if(host==='twse-mcp.taux.io')return relay(init,{date:'2026-11-02'});
    if(host==='ws.api.cnyes.com')return Response.json(cnyes('6147',{'200007':AT.getTime()/1000-1200}));
    return Response.json(yahoo());
  }});
  assert.equal(r.latest.complete,true);
  assert.match(r.latest.quotes.find(q=>q.code==='6147').quote_source,/Yahoo/);
  assert.ok(r.status.errors.some(e=>e.includes('[cnyes:6147]')));
});

test('empty MIS batch recovers through symbol-specific official requests', async () => {
  const requested = [];
  const result = await collectQuotes({ ...opts, fetch: async url => {
    const channel = new URL(url).searchParams.get('ex_ch');
    requested.push(channel);
    if (channel.includes('|')) return mis([]);
    return mis(SYMBOLS.filter(s => channel === s.market + '_' + s.code + '.tw'));
  } });
  assert.equal(result.status.success, true);
  assert.equal(requested.length, 9);
  assert.equal(new Set(requested.slice(1)).size, 8);
});

test('repeated MIS transport failures recover through bounded symbol-specific requests', async () => {
  let batches = 0, active = 0, peak = 0;
  const requested = [];
  const result = await collectQuotes({ ...opts, fetch: async url => {
    const endpoint = new URL(url);
    assert.equal(endpoint.hostname, 'mis.twse.com.tw');
    const channel = endpoint.searchParams.get('ex_ch');
    if (channel.includes('|')) {
      const error = ++batches === 1 ? 'ECONNRESET' : 'ENOTFOUND';
      throw new TypeError('fetch failed', { cause: new Error(error) });
    }
    requested.push(channel);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return mis(SYMBOLS.filter(s => channel === s.market + '_' + s.code + '.tw'));
  } });
  assert.equal(batches, 2);
  assert.equal(requested.length, 8);
  assert.equal(new Set(requested).size, 8);
  assert.equal(peak, 4);
  assert.equal(result.status.success, true);
});

test('temporary Cnyes gateway failure retries only the unresolved symbol', async () => {
  let attempts = 0;
  const result = await collectQuotes({ ...opts, fetch: async (url, init) => {
    const endpoint = new URL(url);
    if (endpoint.hostname === 'mis.twse.com.tw') return mis(SYMBOLS.filter(s => s.code !== '8358'));
    if (endpoint.hostname === 'twse-mcp.taux.io') return relay(init, { date: '2026-11-02' });
    assert.equal(endpoint.hostname, 'ws.api.cnyes.com');
    assert.ok(endpoint.pathname.endsWith('TWS:8358:STOCK'));
    if (++attempts === 1) return new Response(null, { status: 502 });
    return Response.json(cnyes('8358'));
  } });
  assert.equal(attempts, 2);
  assert.equal(result.latest.complete, true);
  assert.match(result.latest.quotes.find(q => q.code === '8358').quote_source, /Cnyes/);
});

test('241–300s trade triggers independent backup without losing valid peers', async () => {
  const calls = [];
  const r = await collectQuotes({...opts,fetch:async(url,init)=>{
    const u=new URL(url); calls.push(u.hostname);
    if(u.hostname==='mis.twse.com.tw') return Response.json({msgArray: SYMBOLS.filter(s=>u.searchParams.get('ex_ch').includes(s.market+'_'+s.code+'.tw')).map(s=>({
      c:s.code, ex:s.market, d:'20261103', t:s.code==='3037'?'09:25:59':'09:30:00',
      tlong:String(s.code==='3037'?AT.getTime()-241000:AT.getTime()),z:'100',b:'-',a:'-'
    }))});
    if(u.hostname==='twse-mcp.taux.io')return relay(init,{time:'09:25:59'});
    if(u.hostname==='ws.api.cnyes.com')return Response.json(cnyes('3037'));
    assert.fail('Yahoo is unnecessary');
  }});
  assert.equal(r.latest.complete,true);
  assert.equal(r.status.send_ready_at_publication,true);
  assert.match(r.latest.quotes.find(q=>q.code==='3037').quote_source,/Cnyes/);
  assert.equal(r.latest.quotes.find(q=>q.code==='8046').selected_age_seconds,0);
  assert.ok(calls.includes('ws.api.cnyes.com'));
});
test('failed backups preserve a legal 241–300s quote but never authorize send', async () => {
  const r = await collectQuotes({...opts,fetch:async(url,init)=>{
    const u=new URL(url);
    if(u.hostname==='mis.twse.com.tw')return mis(SYMBOLS,{t:'09:25:30',tlong:String(AT.getTime()-270000)});
    if(u.hostname==='twse-mcp.taux.io')return relay(init,{date:'2026-11-02'});
    throw new Error('provider unavailable');
  }});
  assert.equal(r.status.success,true);
  assert.equal(r.latest.complete,true);
  assert.equal(r.status.send_ready_at_publication,false);
  assert.deepEqual(r.status.insufficient_send_buffer_codes,SYMBOLS.map(s=>s.code));
  assert.ok(r.latest.quotes.every(q=>q.selected_age_seconds===270));
});
test('fresh official one-sided book takes precedence over trade without send buffer', async () => {
  const r=await collectQuotes({...opts,fetch:async()=>mis(SYMBOLS,{t:'09:25:59',z:'604',b:'-',a:'605_'})});
  assert.equal(r.status.send_ready_at_publication,true);
  assert.ok(r.latest.quotes.every(q=>q.analysis_mode==='bid_ask_only'&&q.last_trade_time==='09:25:59'&&q.ask===605&&q.selected_age_seconds===0));
});
test('history remains separate through an outage and source rejection has original time', async () => {
  const initial=await collectQuotes({...opts,fetch:async()=>mis()});
  const later=new Date(AT.getTime()+600000);
  const r=await collectQuotes({...opts,now:()=>later,previous:initial.latest,fetch:async(url,init)=>{
    const u=new URL(url);
    if(u.hostname==='mis.twse.com.tw')return mis();
    if(u.hostname==='twse-mcp.taux.io')return relay(init,{date:'2026-11-02'});
    if(u.hostname==='ws.api.cnyes.com')return Response.json(cnyes(u.pathname.split(':')[1]));
    const symbol=u.pathname.split('/').at(-1),[code,exchange]=symbol.split('.');
    return Response.json(yahoo(code,exchange==='TWO'?'otc':'tse'));
  }});
  assert.equal(r.latest.complete,false);
  assert.equal(r.latest.quotes.length,0);
  assert.equal(r.latest.historical_last_verified['3037'].original_timestamp,'2026-11-03T09:30:00');
  assert.ok(r.status.source_observations['3037'].some(o=>o.source==='Cnyes'&&o.last_trade_age_seconds===600));
});
test('carry-forward cannot mislabel a trade from a different provider', () => {
  const prev=new Map([['3037',{date:'2026-11-03',last_trade:604,last_trade_time:'09:29:00',quote_source:'Cnyes'}]]);
  const q=normalize(raw({last:'-',bid:'-',ask:'605',quote_source:'MIS'}),'tse',prev,AT);
  assert.equal(q.last_trade,null);
  assert.equal(q.analysis_mode,'bid_ask_only');
});
test('subsecond expiry is conservative and future is rejected', () => {
  assert.equal(normalize(raw({time:'09:25:00'}),'tse',new Map(),new Date(AT.getTime()+1)).analysis_mode,'unusable');
  assert.equal(normalize(raw({time:'09:30:00'}),'tse',new Map(),new Date(AT.getTime()-1)).analysis_mode,'unusable');
});
