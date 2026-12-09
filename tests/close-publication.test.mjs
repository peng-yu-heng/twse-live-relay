import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {closeTarget,isCompleteClose,shouldPublish} from '../scripts/close-publication.mjs';

const date='2026-12-08';
const snapshot=(trading_date=date,collected_at='2026-12-08T14:57:00Z')=>({
  trading_date,collected_at,complete:true,price_type:'official_daily_close',
  quotes:['3037','8046','3189','1802','1303','2408','8358','6147'].map((code,i)=>({
    code,market:i<6?'tse':'otc',date:trading_date,open:51,high:55,low:48,close:52,volume_shares:5100,
  })),
});
test('delayed pre-session run skips same-day fetch, but historical recovery is allowed',()=>{
  const nextMorning=new Date('2026-12-08T19:27:21Z');
  assert.equal(closeTarget(nextMorning),null);
  assert.equal(closeTarget(nextMorning,date),date);
  assert.equal(closeTarget(nextMorning,'2026-12-09'),null);
  assert.equal(closeTarget(new Date('2026-12-09T05:29:59Z')),null);
  assert.equal(closeTarget(new Date('2026-12-09T05:30:00Z')),'2026-12-09');
  assert.throws(()=>closeTarget(nextMorning,'2026-12-10'),/future/);
  assert.throws(()=>closeTarget(nextMorning,'2026-11-31'),/invalid/);
});
test('dated and latest snapshots require all eight same-date full bars',()=>{
  const good=snapshot();
  assert.equal(isCompleteClose(good),true);
  for(const bad of [
    {...good,quotes:good.quotes.slice(0,7)},
    {...good,quotes:good.quotes.map((q,i)=>i===7?{...q,open:null,high:null,low:null,volume_shares:null}:q)},
    {...good,quotes:good.quotes.map((q,i)=>i===7?{...q,date:'2026-12-07'}:q)},
    {...good,quotes:good.quotes.map((q,i)=>i===7?{...q,low:60}:q)},
  ]){
    assert.equal(isCompleteClose(bad),false);
    assert.equal(shouldPublish('close-2026-12-08.json',bad,good),false);
    assert.equal(shouldPublish('close-latest.json',bad,good),false);
  }
});
test('publisher checks main on retry and preserves newer data and status',t=>{
  const temp=mkdtempSync(join(tmpdir(),'close-publish-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const stage=join(temp,'stage'), main=join(temp,'main');mkdirSync(stage);mkdirSync(main);
  const newer=snapshot('2026-12-09','2026-12-09T06:15:00Z');
  const dated='close-2026-12-08.json';
  const lateAttempt={trading_date:date,attempted_at:'2026-12-09T06:40:00Z',success:false};
  const recentStatus={trading_date:'2026-12-09',attempted_at:'2026-12-09T06:15:00Z',success:true};
  function save(root,file,x){writeFileSync(join(root,file),JSON.stringify(x));}
  function read(file){return JSON.parse(readFileSync(join(main,file),'utf8'));}
  const good=snapshot();
  save(main,dated,good);save(main,'close-latest.json',newer);save(main,'close-status.json',recentStatus);
  save(stage,dated,{...good,quotes:good.quotes.slice(0,7)});
  save(stage,'close-latest.json',good);save(stage,'close-status.json',lateAttempt);
  const merge=()=>execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/close-publication.mjs',import.meta.url)),stage,main]);
  merge();
  assert.deepEqual(read(dated),good);
  assert.deepEqual(read('close-latest.json'),newer);
  assert.deepEqual(read('close-status.json'),recentStatus);
  const correction=snapshot(date,'2026-12-08T16:00:00Z');
  save(stage,dated,correction);merge();
  assert.deepEqual(read(dated),correction);
  assert.deepEqual(read('close-latest.json'),newer);
});
