import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const codes=['3037','8046','3189','1802','1303','2408','8358','6147'];
const date='2026-12-07';
const script=fileURLToPath(new URL('../scripts/build-technicals.mjs', import.meta.url));

test('latest complete official bars override duplicate history after Taiwan midnight', t=>{
  const temp=mkdtempSync(join(tmpdir(),'official-close-test-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  mkdirSync(join(temp,'quotes'));
  const save=(path, value)=>writeFileSync(join(temp,path),JSON.stringify(value));
  save('quotes/latest.json',{trading_date:date,quotes:codes.map(code=>({code,date,analysis_mode:'trade'}))});
  const quotes=codes.map((code,i)=>({code,market:i<6?'tse':'otc',date,open:120,high:122,low:109,close:110,volume_shares:4321}));
  save('quotes/close-latest.json',{complete:true,price_type:'official_daily_close',trading_date:date,quotes});
  const preload=join(temp,'stub.mjs');
  writeFileSync(preload,`
    const RealDate=Date;
    const now=RealDate.parse('2026-12-07T16:12:00Z');
    globalThis.Date=class extends RealDate {
      constructor(...args){super(...(args.length?args:[now]));}
      static now(){return now;}
    };
    const ts=Array.from({length:82},(_,i)=>RealDate.parse('2026-12-07T01:00:00Z')/1000-(81-i)*86400);
    globalThis.fetch=async()=>({ok:true,json:async()=>({chart:{result:[{
      timestamp:ts,indicators:{quote:[{open:ts.map(()=>129),high:ts.map(()=>131),
        low:ts.map(()=>125),close:ts.map(()=>130),volume:ts.map(()=>1000)}]}
    }]}})});
  `);
  const build=()=> {
    execFileSync(process.execPath,['--import',preload,script],{cwd:temp,stdio:'pipe'});
    return JSON.parse(readFileSync(join(temp,'analysis','technicals.json'),'utf8'));
  };
  const official=build();
  assert.equal(official.verification.official_close_date,date);
  assert.equal(official.stocks.length,8);
  for(const row of official.stocks){
    assert.equal(row.last_completed_date,date);
    assert.equal(row.last_completed_close,110);
    assert.equal(row.ma5,126);  // replaces the Yahoo session; it does not append twice.
    assert.equal(row.avg_volume5,1664.2);
  }
  const future='2026-12-09';
  save('quotes/close-latest.json',{complete:true,price_type:'official_daily_close',trading_date:future,quotes:quotes.map(q=>({...q,date:future}))});
  const invalid=build();
  assert.equal(invalid.verification.official_close_date,null);
  assert.ok(invalid.stocks.every(row=>row.last_completed_date===date&&row.last_completed_close===130));
});
