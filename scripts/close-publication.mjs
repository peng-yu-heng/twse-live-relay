import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const markets = new Map([
  ['3037','tse'], ['8046','tse'], ['3189','tse'], ['1802','tse'],
  ['1303','tse'], ['2408','tse'], ['8358','otc'], ['6147','otc'],
]);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const dateFmt = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'});
const timeFmt = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});

export function closeTarget(now, explicit) {
  const today=dateFmt.format(now);
  const target=explicit??today;
  const instant=new Date(target+'T00:00:00Z');
  if(!datePattern.test(target)||!Number.isFinite(instant.getTime())||instant.toISOString().slice(0,10)!==target||target>today)
    throw Error('invalid/future TARGET_DATE');
  return target===today&&timeFmt.format(now)<'13:30'?null:target;
}
export function fullBar(r) {
  return Boolean(r&&[r.open,r.high,r.low,r.close].every(n=>Number.isFinite(n)&&n>0)&&
    r.low<=r.open&&r.open<=r.high&&r.low<=r.close&&r.close<=r.high&&
    Number.isFinite(r.volume_shares)&&r.volume_shares>=0);
}
export function isCompleteClose(s) {
  if(!(s?.complete===true&&s.price_type==='official_daily_close'&&datePattern.test(s.trading_date)&&
    Array.isArray(s.quotes)&&s.quotes.length===markets.size))return false;
  return [...markets].every(([code,market])=>s.quotes.some(q=>q?.code===code&&q.market===market&&q.date===s.trading_date&&fullBar(q)));
}
export function shouldPublish(name, candidate, current) {
  if(name==='close-status.json'){
    const valid=s=>datePattern.test(s?.trading_date)&&Number.isFinite(Date.parse(s?.attempted_at));
    if(!valid(candidate))return false;
    if(!valid(current))return true;
    return candidate.trading_date>current.trading_date ||
      (candidate.trading_date===current.trading_date && Date.parse(candidate.attempted_at)>Date.parse(current.attempted_at));
  }
  if(!isCompleteClose(candidate))return false;
  if(name!=='close-latest.json'&&name!=='close-'+candidate.trading_date+'.json')return false;
  if(!isCompleteClose(current))return true;
  return candidate.trading_date>current.trading_date ||
    (candidate.trading_date===current.trading_date && Date.parse(candidate.collected_at)>Date.parse(current.collected_at));
}
async function merge(staged,dest){
  for(const file of await readdir(staged)){
    if(!/^close-(?:status|latest|\d{4}-\d{2}-\d{2})\.json$/.test(file))continue;
    const next=await readFile(resolve(staged,file),'utf8'), out=resolve(dest,file);
    let prev=null;
    try{prev=JSON.parse(await readFile(out,'utf8'));}catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e;}
    if(shouldPublish(file,JSON.parse(next),prev))await writeFile(out,next);
  }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await merge(process.argv[2],process.argv[3]);
