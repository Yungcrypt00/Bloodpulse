// BloodPulse worker + web server. No dependencies. Data only from Blood Client node.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RPC='https://node.bloodclient.app/state/rpc';
const WS='wss://node.bloodclient.app/state/ws';
const PUMP='6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PORT=process.env.PORT||8787;
const dir=path.dirname(fileURLToPath(import.meta.url));

const B58='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58decode(s){let n=0n;for(const c of s){const i=B58.indexOf(c);if(i<0)throw new Error('bad b58');n=n*58n+BigInt(i)}let hex=n.toString(16);if(hex.length%2)hex='0'+hex;const bytes=n===0n?[]:[...Buffer.from(hex,'hex')];let pad=0;while(s[pad]==='1')pad++;return Buffer.from([...Array(pad).fill(0),...bytes])}
// Anchor discriminators (sha256 "global:<name>" first 8 bytes), verified against live txs Jan 1 2027.
const DISC={
 '181ec828051c0777':['launch','create'],'d6904cec5f8b31b4':['launch','create_v2'],
 '66063d1201daebea':['buy','buy'],'38fc74089edfcd5f':['buy','buy_exact_sol_in'],
 'e1f7501ed5b38488':['buy','buy_exact_quote_in_v3'],'07051dc4f5176550':['buy','buy_v3'],
 '33e685a4017f83ad':['sell','sell'],'e1b4ec23fd98557c':['sell','sell_exact_sol_out'],
 '1c92de7726c469d5':['sell','sell_v3'],
 '9beae792ec9ea21e':['migrate','migrate'],
 'cf118af204221338':['fee','collect_creator_fee_v2'],'1416567bc61cdb84':['fee','collect_creator_fee'],
 '253a237ebe35e4c5':['fee','claim_cashback'],
};
export function parsePumpData(b,off=0){
  const disc=b.subarray(off,off+8).toString('hex');
  const hit=DISC[disc]; if(!hit) return null;
  const [type,name]=hit; const out={type,ixName:name,disc};
  try{
    if(type==='launch'){let o=off+8;const readStr=()=>{const len=b.readUInt32LE(o);if(len>400)throw new Error('str');o+=4;const v=b.subarray(o,o+len).toString('utf8');o+=len;return v};out.name=readStr();out.symbol=readStr();out.uri=readStr();
      // Embedded-disc false positives produce garbage strings; a real create has a metadata URI.
      if(!out.name||out.name.length>80||!out.symbol||out.symbol.length>20||!/^(https?:\/\/|ipfs:\/\/)/.test(out.uri))return null;}
    if((type==='buy'||type==='sell')&&b.length>=off+24){
      const a=b.readBigUInt64LE(off+8),c=b.readBigUInt64LE(off+16);
      // buy: tokens + max SOL. buy_exact_*: SOL in + min tokens. sell: tokens + min SOL out.
      if(out.ixName.startsWith('buy_exact')){out.sol=Number(a)/1e9;out.solLabel='in';out.tokenAmount=c.toString()}
      else{out.tokenAmount=a.toString();out.sol=Number(c)/1e9;out.solLabel=type==='buy'?'max':'min out'}
    }
  }catch{}
  if(out.sol>500){delete out.sol;delete out.solLabel} // embedded-disc false positive guard
  return out;
}
export function parsePumpIx(dataB58){try{return parsePumpData(b58decode(dataB58))||{type:'activity',disc:'unknown'}}catch{return{type:'activity',disc:'unknown'}}}
export function b58encode(buf){let n=0n;for(const b of buf)n=n*256n+BigInt(b);let s='';while(n>0n){s=B58[Number(n%58n)]+s;n/=58n}let pad=0;while(buf[pad]===0)pad++;return '1'.repeat(pad)+s}
// Metaplex metadata PDA for legacy SPL pump mints (no Token-2022 tokenMetadata extension).
const META_PROG='metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const ED_P=(1n<<255n)-19n, ED_D=((ED_P-121665n)*modPow(121666n,ED_P-2n,ED_P))%ED_P;
function modPow(b,e,m){let r=1n;b%=m;while(e>0n){if(e&1n)r=r*b%m;b=b*b%m;e>>=1n}return r}
function onCurve(buf){let y=0n;for(let i=31;i>=0;i--)y=(y<<8n)|BigInt(buf[i]);const sign=buf[31]>>7;y&=((1n<<255n)-1n);
  if(y>=ED_P)return false;const yy=y*y%ED_P;
  const x2=((yy-1n+ED_P)%ED_P)*modPow((ED_D*yy+1n)%ED_P,ED_P-2n,ED_P)%ED_P;
  let x=modPow(x2,(ED_P+3n)/8n,ED_P);
  if((x*x-x2)%ED_P!==0n)x=x*modPow(2n,(ED_P-1n)/4n,ED_P)%ED_P;
  if(((x*x-x2)%ED_P+ED_P)%ED_P!==0n)return false;
  return !(x===0n&&sign)}
export function pda(seeds,prog){
  const progB=b58decode(prog);
  for(let bump=255;bump>=0;bump--){
    const h=crypto.createHash('sha256');
    for(const s of seeds)h.update(s);
    h.update(Buffer.from([bump])).update(progB).update(Buffer.from('ProgramDerivedAddress'));
    const d=h.digest(); if(!onCurve(d))return b58encode(d);
  }return null}
export function metadataPda(mint){return pda([Buffer.from('metadata'),b58decode(META_PROG),b58decode(mint)],META_PROG)}
export function bondingCurvePda(mint){return pda([Buffer.from('bonding-curve'),b58decode(mint)],PUMP)}
// Pump bonding curve account: disc8, virtualTokenReserves, virtualSolReserves,
// realTokenReserves, realSolReserves, tokenTotalSupply (u64s), complete bool.
export function parseBondingCurve(buf){
  try{if(!buf||buf.length<49)return null;
    const u=o=>Number(buf.readBigUInt64LE(o));
    const vTok=u(8),vSol=u(16),rTok=u(24),supply=u(40);
    if(!vTok||!vSol||!supply)return null;
    return{mcapSol:(vSol/1e9)*(supply/vTok),
      bondingPct:Math.max(0,Math.min(100,(1-rTok/793100000000000)*100)),
      complete:buf[48]!==0,
      creator:buf.length>=81?b58encode(buf.subarray(49,81)):null};
  }catch{return null}}
export function parseMetaplex(buf){
  try{let o=65;const read=()=>{const len=buf.readUInt32LE(o);o+=4;if(len>400)return null;
      const v=buf.subarray(o,o+len).toString('utf8').replace(/\0+$/g,'').trim();o+=len;return v};
    const name=read(),symbol=read(),uri=read();
    if(!name||!symbol)return null;return{name:name.slice(0,80),symbol:symbol.slice(0,20),uri:uri||null};
  }catch{return null}}

export function classifyTx(tx){
  const keys=tx.transaction.message.accountKeys.map(k=>typeof k==='string'?k:k.pubkey);
  const loaded=[...(tx.meta?.loadedAddresses?.writable||[]),...(tx.meta?.loadedAddresses?.readonly||[])];
  const all=[...keys,...loaded];
  const signer=keys[0];
  let mint=all.find(k=>k&&k.endsWith('pump'))||null;
  let parsed=null,via=null;
  const ixs=[...tx.transaction.message.instructions,
    ...(tx.meta?.innerInstructions||[]).flatMap(g=>g.instructions||[])];
  for(const ix of ixs){
    let data; try{data=b58decode(ix.data||'')}catch{continue}
    const direct=all[ix.programIdIndex]===PUMP;
    // Direct pump ix: discriminator at 0. Aggregator-routed: pump disc embedded in router data.
    let p=direct?parsePumpData(data,0):null;
    if(!p){const hex=data.toString('hex');
      for(const d of Object.keys(DISC)){const at=hex.indexOf(d);if(at>=0&&at%2===0){p=parsePumpData(data,at/2);if(p)break}}}
    if(p){parsed=p;via=direct?'direct':'routed';
      const accts=(ix.accounts||[]).map(i=>all[i]);
      mint=accts.find(k=>k&&k.endsWith('pump'))||mint;
      if(p.type==='launch'||p.type==='buy'||p.type==='sell')break;
    }
  }
  return{signer,mint,parsed:parsed||{type:'activity'},via};
}

async function rpc(method,params=[]){
  let last;
  for(let i=0;i<2;i++){try{
    const r=await fetch(RPC,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(20000)});
    const j=await r.json(); if(j.error)throw new Error(method+' '+JSON.stringify(j.error)); return j.result;
  }catch(e){last=e;if(String(e.message).includes(method+' {'))throw e}}
  throw last;
}
async function rpcBatchTx(sigs){
  const out=new Array(sigs.length).fill(null);
  await Promise.all(Array.from({length:Math.ceil(sigs.length/50)},async(_,ci)=>{
    const batch=sigs.slice(ci*50,ci*50+50).map((s,j)=>({jsonrpc:'2.0',id:j,method:'getTransaction',
      params:[s,{encoding:'json',maxSupportedTransactionVersion:1,commitment:'processed'}]}));
    try{const r=await fetch(RPC,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(batch),signal:AbortSignal.timeout(20000)});
      const arr=await r.json(); if(Array.isArray(arr))for(const x of arr)out[ci*50+x.id]=x.result||null;
    }catch{}
  }));
  return out;
}

async function rpcBatch(calls,chunk=10){
  const out=new Array(calls.length).fill(null);
  await Promise.all(Array.from({length:Math.ceil(calls.length/chunk)},async(_,ci)=>{
    const batch=calls.slice(ci*chunk,ci*chunk+chunk).map((c,j)=>({jsonrpc:'2.0',id:j,method:c[0],params:c[1]}));
    try{const r=await fetch(RPC,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(batch),signal:AbortSignal.timeout(20000)});
      const arr=await r.json(); if(Array.isArray(arr))for(const x of arr)out[ci*chunk+x.id]=x.result||null;
    }catch{}
  }));
  return out;
}

const state={slot:null,blockSlot:null,txPerBlock:null,connected:false,alerts:[],seen:new Set(),watch:[],whaleSol:5,
  startedAt:Date.now(),lastPoll:null,pollError:null,creators:new Map(),scanned:0,classified:0,skippedBlocks:0,feedLag:null};
const clients=new Set();
function push(ev,data){const s=`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;for(const res of clients)res.write(s)}
// Coalesce coin snapshots: fetchMeta/cacheImage completions used to each push a
// full snapshot (~13/s live), so the phone re-rendered constantly while mcap
// (10s curve cadence) barely moved. One push per 700ms max, latest state wins.
let coinsPushTimer=null,coinsPushAt=0;
function pushCoins(){const wait=Math.max(0,700-(Date.now()-coinsPushAt));
 if(coinsPushTimer)return;
 coinsPushTimer=setTimeout(()=>{coinsPushTimer=null;coinsPushAt=Date.now();push('coins',coinsSnapshot())},wait)}
function health(){return{slot:state.slot,blockSlot:state.blockSlot,txPerBlock:state.txPerBlock,connected:state.connected,
  lastPoll:state.lastPoll,pollError:state.pollError,alerts:state.alerts.length,scanned:state.scanned,
  classified:state.classified,skippedBlocks:state.skippedBlocks,feedLag:state.feedLag,
  minMcapUsd:MIN_MCAP_USD,solUsd,trackedCoins:coins.size,
  uptimeSec:Math.round((Date.now()-state.startedAt)/1000)}}

// Coin aggregation for list view (original BloodPulse layout). Stats derive only from
// classified Blood-feed trades this session; name/symbol/image/mcap/holders from Blood getAsset.
const coins=new Map(); const enrichQueue=new Set();
// Quality gate (Cipher, Jan 1 2027): no shitty tokens. A coin only appears
// on ANY tab once its market cap is above $5k. Fresh launches start ~$1.7k
// and stay hidden in enrichment until they cross; coins that fall back
// below $5k disappear again on the next snapshot.
const MIN_MCAP_USD=5000;
// SOL/USD from Raydium SOL/USDC pool vault reserves read through Blood
// (pool 58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2, vaults verified on-chain
// Jan 1 2027). No price API: reserves are chain state Blood already serves.
let solUsd=null,solUsdAt=0;
async function fetchSolUsd(){
  if(Date.now()-solUsdAt<25000)return;
  try{
    const r=await rpc('getMultipleAccounts',[['DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz','HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz'],{encoding:'jsonParsed'}]);
    const [wsol,usdc]=(r?.value||[]).map(v=>v?.data?.parsed?.info?.tokenAmount?.amount);
    if(wsol&&usdc){const p=(Number(usdc)/1e6)/(Number(wsol)/1e9);
      if(p>1&&p<100000){solUsd=p;solUsdAt=Date.now()}}
  }catch{}
}
// Metadata URI from the create instruction is the fastest source of name/ticker/pfp:
// getAsset indexing lags brand-new mints by seconds to minutes, the URI is in the launch tx itself.
const GATEWAYS=['https://gateway.pinata.cloud/ipfs/','https://pump.mypinata.cloud/ipfs/','https://ipfs.io/ipfs/','https://dweb.link/ipfs/'];
function ipfsCid(u){const m=String(u||'').match(/(?:ipfs:\/\/|\/ipfs\/)([A-Za-z0-9]+(?:\/[^\s?#]*)?)/);return m?m[1]:null}
function imgUrl(u){if(!u)return null;const cid=ipfsCid(u);return cid?GATEWAYS[0]+cid:String(u)}
// Pulse ranking score, mirrors the client Pulse tab. Enrichment follows this order
// so the coins Cipher actually sees first get name/ticker/pfp first, on every tab.
function pulseScore(c){const recency=Math.max(0,1-(Date.now()-c.lastSeen)/300000);
  return c.volSol*recency+c.txns*.4+c.whales*8+c.devMoves*6+(c.launchAt?20:0)}
// Every row always has a pfp: real metadata image when known, otherwise a generated
// gradient avatar from the mint hash. Never a '?' placeholder.
function fallbackAvatar(c){
  let h=0; for(const ch of c.mint)h=(h*31+ch.charCodeAt(0))>>>0;
  const hue=h%360,hue2=(hue+70)%360;
  const letter=((c.symbol||c.name||c.mint||'B').replace(/[^A-Za-z0-9]/g,'')[0]||'B').toUpperCase();
  const svg=`<svg xmlns='http://www.w3.org/2000/svg' width='108' height='108'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='hsl(${hue},75%,42%)'/><stop offset='1' stop-color='hsl(${hue2},80%,26%)'/></linearGradient></defs><rect width='108' height='108' fill='url(#g)'/><circle cx='82' cy='24' r='26' fill='rgba(255,255,255,.16)'/><text x='54' y='72' font-family='Arial,sans-serif' font-size='52' font-weight='900' fill='#fff' text-anchor='middle'>${letter}</text></svg>`;
  return 'data:image/svg+xml;utf8,'+encodeURIComponent(svg);
}
// Server-side pfp cache: IPFS pfps take 4-8s (or fail) on the phone, so the
// worker fetches the real image once and serves it from /api/img/<mint>.
// Until then the row shows the generated avatar, never a blank or '?'.
const imgCache=new Map(); let imgBytes=0;
async function cacheImage(c){
  if(!c.image||imgCache.has(c.mint)||c.imgBusy)return;
  if(c.imgNext&&Date.now()<c.imgNext)return;
  c.imgBusy=true; c.imgTries=(c.imgTries||0)+1;
  const cid=ipfsCid(c.image);
  const urls=(cid?GATEWAYS.map(g=>g+cid):[c.image]).filter(u=>/^https:\/\//.test(u));
  try{
    const got=await Promise.any(urls.map(async u=>{
      const r=await fetch(u,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(15000)});
      if(!r.ok)throw new Error(r.status);
      const type=r.headers.get('content-type')||'';
      const buf=Buffer.from(await r.arrayBuffer());
      if(buf.length<100||buf.length>4000000)throw new Error('size');
      if(!type.startsWith('image/')&&!/^\x89PNG|^\xff\xd8|GIF8|RIFF/.test(buf.toString('latin1',0,8)))throw new Error('not image');
      return{buf,type:type.startsWith('image/')?type:'image/png'};}));
    imgCache.set(c.mint,got); imgBytes+=got.buf.length;
    while(imgBytes>40000000&&imgCache.size>1){const k=imgCache.keys().next().value;imgBytes-=imgCache.get(k).buf.length;imgCache.delete(k)}
    pushCoins();
  }catch{c.imgNext=Date.now()+Math.min(30000,3000*c.imgTries)}
  c.imgBusy=false;
}
let metaInFlight=0;
async function fetchMeta(c){
  if(!c.uri||c.metaBusy||metaInFlight>=14||(c.image&&c.name&&c.symbol))return;
  if(c.metaNext&&Date.now()<c.metaNext)return;
  c.metaBusy=true; metaInFlight++; c.metaTries=(c.metaTries||0)+1;
  const cid=ipfsCid(c.uri);
  const urls=(cid?GATEWAYS.map(g=>g+cid):[c.uri]).filter(u=>/^https:\/\//.test(u));
  // Race gateways: a fresh CID can take 4s+ on one gateway while another already has it pinned.
  try{
    const j=await Promise.any(urls.map(async u=>{
      const r=await fetch(u,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(12000)});
      if(!r.ok)throw new Error(r.status); return r.json();}));
    const clean=v=>v&&!String(v).includes('...')?String(v).trim():null;
    if(clean(j.name)&&!c.name)c.name=clean(j.name).slice(0,80);
    if(clean(j.symbol)&&!c.symbol)c.symbol=clean(j.symbol).slice(0,20);
    const img=j.image||j.image_url||j.img||j.picture||j.logo||j.icon||null;
    if(img&&!c.image){c.image=imgUrl(img);cacheImage(c)}
  }catch{}
  c.metaBusy=false; metaInFlight--;
  if(!c.image)c.metaNext=Date.now()+Math.min(15000,1500*c.metaTries); // retry, IPFS pinning lags launch
  pushCoins();
}
function coinFor(a){
  if(!a.mint)return null;
  let c=coins.get(a.mint);
  if(!c){c={mint:a.mint,name:a.name||null,symbol:a.symbol||null,image:null,uri:a.uri||null,creator:a.creator||null,
    firstSeen:a.at,lastSeen:a.at,launchAt:a.type==='launch'?a.at:null,buys:0,sells:0,txns:0,
    volSol:0,buySol:0,sellSol:0,maxSol:0,whales:0,devMoves:0,bundles:0,makers:new Set(),
    mcap:null,mcapFirst:null,mcapHist:[],holders:null,lastType:a.type,lastSol:a.sol,enrichedAt:0};
    coins.set(a.mint,c); enrichQueue.add(a.mint); if(c.uri)fetchMeta(c); scheduleEnrich();}
  return c;
}
function aggregate(a){
  const c=coinFor(a); if(!c)return;
  c.lastSeen=a.at;c.lastType=a.type;if(a.sol!=null)c.lastSol=a.sol;
  if(a.name&&!c.name)c.name=a.name; if(a.symbol&&!c.symbol)c.symbol=a.symbol;
  if(a.uri&&!c.uri){c.uri=a.uri;fetchMeta(c)}
  if(a.creator&&!c.creator)c.creator=a.creator;
  if(a.type==='launch'&&!c.launchAt)c.launchAt=a.at;
  if(a.signer)c.makers.add(a.signer);
  if(a.type==='buy'||a.type==='sell'){c.txns++;
    if(a.type==='buy'){c.buys++;c.buySol+=a.sol||0}else{c.sells++;c.sellSol+=a.sol||0}
    c.volSol+=a.sol||0; c.maxSol=Math.max(c.maxSol,a.sol||0);
    // Trade-price mcap fallback until bonding-curve reserves land.
    const tok=Number(a.tokenAmount||0)/1e6;
    if(a.sol>0&&tok>0){const m=(a.sol/tok)*1e9;
      if(m>1&&m<1000000){c.mcapSolTrade=m;c.mcapSolTradeAt=a.at;}}}
  if(a.flags.includes('whale'))c.whales++;
  if(a.flags.includes('dev-move'))c.devMoves++;
  if(a.flags.includes('bundle'))c.bundles++;
  if(coins.size>600){const old=[...coins.values()].sort((x,y)=>x.lastSeen-y.lastSeen).slice(0,200);
    for(const o of old)coins.delete(o.mint);}
}
const realName=v=>!!v&&!String(v).includes('...')&&!/^[1-9A-HJ-NP-Za-km-z]{6,}pump$/.test(String(v));
function noteMcapSol(c,m){
  if(!c.mcapSolFirst)c.mcapSolFirst=m;
  const usd=solUsd?m*solUsd:null;
  if(usd&&c.mcapHist[c.mcapHist.length-1]!==usd){c.mcapHist.push(usd);c.mcapHist=c.mcapHist.slice(-40)}
}
function coinView(c){
  // Market cap every row: bonding-curve reserves first (authoritative; the
  // $5k gate must not trip on a max-SOL buy or min-out sell trade price),
  // trade price only until the first curve read lands, launch seed (fresh
  // curve starts ~27.95 SOL) last. Below-gate curves re-read every ~2.5s,
  // so a crossing coin surfaces within seconds. Never a dash.
  const mcapSol=c.mcapSolCurve??c.mcapSolTrade??(c.launchAt?27.95:null);
  const mcap=mcapSol!=null&&solUsd?mcapSol*solUsd:c.mcap;
  const pct=(mcapSol&&c.mcapSolFirst)?(mcapSol-c.mcapSolFirst)/c.mcapSolFirst*100:null;
  const cached=imgCache.has(c.mint);
  return{mint:c.mint,name:c.name,symbol:c.symbol,
    image:cached?'/api/img/'+c.mint:fallbackAvatar(c),hasPfp:cached,creator:c.creator,
    firstSeen:c.firstSeen,lastSeen:c.lastSeen,launchAt:c.launchAt,buys:c.buys,sells:c.sells,txns:c.txns,
    volSol:+c.volSol.toFixed(3),netSol:+(c.buySol-c.sellSol).toFixed(3),maxSol:c.maxSol,
    whales:c.whales,devMoves:c.devMoves,bundles:c.bundles,makers:c.makers.size,
    mcap:mcap??null,mcapSol:mcapSol??null,
    bondingPct:c.bondingPct??(c.launchAt?0:null),complete:!!c.complete,
    pct:pct==null?null:+pct.toFixed(1),holders:c.holders,
    mcapHist:c.mcapHist.slice(-40),lastType:c.lastType,lastSol:c.lastSol};
}
function coinsSnapshot(){
  // A coin only appears once its real name AND ticker are known. Mint-address
  // placeholders never render; unresolved coins stay in enrichment (some mint
  // accounts are missing/lagging in Blood state) and surface when resolved.
  return[...coins.values()]
    .filter(c=>realName(c.name)&&realName(c.symbol)&&(c.mcapSolCurve!=null||c.launchAt||c.mcapSolTrade!=null))
    .sort((a,b)=>b.lastSeen-a.lastSeen).map(coinView)
    .filter(v=>v.mcap!=null&&v.mcap>MIN_MCAP_USD)
    .slice(0,120);
}
let enrichBusy=false,enrichTimer=null;
function scheduleEnrich(){if(enrichTimer)return;enrichTimer=setTimeout(()=>{enrichTimer=null;enrichCoins().catch(()=>{})},250)}
async function enrichCoins(){
  if(enrichBusy)return; // overlapping cycles hammered the Blood node and dropped responses
  enrichBusy=true;
  try{
  const now=Date.now();
  const byPulse=(a,b)=>pulseScore(b)-pulseScore(a);
  // 1) Metadata-URI fetches for coins still missing a pfp, top Pulse coins first.
  for(const c of[...coins.values()].filter(c=>c.uri&&!c.image).sort(byPulse).slice(0,24))fetchMeta(c);
  // 2) Name/ticker/URI for EVERY coin missing them, not just fresh launches:
  // pump mints are Token-2022 with a tokenMetadata extension readable via Blood
  // getAccountInfo/getMultipleAccounts jsonParsed. getAsset alone returns
  // placeholder names and no image for non-launch coins, which left Pulse unnamed.
  const needMeta=[...coins.values()]
    .filter(c=>(!c.name||!c.symbol||!c.uri)&&now-(c.metaAcctAt||0)>(c.name?6000:2500))
    .sort(byPulse).slice(0,60);
  const chunks=[];for(let i=0;i<needMeta.length;i+=10)chunks.push(needMeta.slice(i,i+10));
  await Promise.all(chunks.map(async chunk=>{
    for(const c of chunk)c.metaAcctAt=now;
    try{
      const r=await rpc('getMultipleAccounts',[chunk.map(c=>c.mint),{encoding:'jsonParsed'}]);
      (r?.value||[]).forEach((v,j)=>{
        const c=chunk[j]; if(!v){c.metaAcctAt=now-1500;return} // Blood state can lag a real mint; retry in ~1s
        const exts=v.data?.parsed?.info?.extensions||[];
        const md=exts.find(e=>e.extension==='tokenMetadata')?.state;
        if(!md)return;
        if(md.name&&!c.name)c.name=String(md.name).slice(0,80);
        if(md.symbol&&!c.symbol)c.symbol=String(md.symbol).slice(0,20);
        if(md.uri&&!c.uri){c.uri=md.uri;fetchMeta(c)}
        else if(c.uri&&!c.image)fetchMeta(c);
      });
    }catch{for(const c of chunk)c.metaAcctAt=now-3000} // retry soon, node drops big replies
  }));
  // 2b) Legacy SPL mints have no tokenMetadata extension: name/ticker/URI live
  // in the Metaplex metadata PDA. Also covers mints Blood returns null for.
  const needPda=[...coins.values()]
    .filter(c=>(!c.name||!c.symbol)&&now-(c.pdaAt||0)>4000)
    .sort(byPulse).slice(0,60);
  const pdaChunks=[];for(let i=0;i<needPda.length;i+=10)pdaChunks.push(needPda.slice(i,i+10));
  await Promise.all(pdaChunks.map(async chunk=>{
    for(const c of chunk){c.pdaAt=now;if(!c.pda)c.pda=metadataPda(c.mint)}
    try{
      const r=await rpc('getMultipleAccounts',[chunk.map(c=>c.pda),{encoding:'base64'}]);
      (r?.value||[]).forEach((v,j)=>{
        const c=chunk[j]; if(!v?.data?.[0])return;
        const md=parseMetaplex(Buffer.from(v.data[0],'base64'));
        if(!md)return;
        if(md.name&&!c.name)c.name=md.name;
        if(md.symbol&&!c.symbol)c.symbol=md.symbol;
        if(md.uri&&!c.uri){c.uri=md.uri;fetchMeta(c)}
        else if(c.uri&&!c.image)fetchMeta(c);
      });
    }catch{for(const c of chunk)c.pdaAt=now-3000}
  }));
  // 2c) Bonding-curve reserves for market cap + bonding % on every row.
  fetchSolUsd();
  const needCurve=[...coins.values()]
    .filter(c=>realName(c.name)&&realName(c.symbol)&&now-(c.curveAt||0)>(
      // Coins at/below the $5k gate (or not yet priced) re-read every ~2.5s so
      // they surface within seconds of crossing; visible coins every 2s so mcap visibly ticks.
      (!c.mcapSolCurve||!solUsd||c.mcapSolCurve*solUsd<=MIN_MCAP_USD*1.5)?1500:2000))
    .sort(byPulse).slice(0,160);
  const curveChunks=[];for(let i=0;i<needCurve.length;i+=10)curveChunks.push(needCurve.slice(i,i+10));
  await Promise.all(curveChunks.map(async chunk=>{
    for(const c of chunk){c.curveAt=now;if(!c.curve)c.curve=bondingCurvePda(c.mint)}
    try{
      const r=await rpc('getMultipleAccounts',[chunk.map(c=>c.curve),{encoding:'base64'}]);
      (r?.value||[]).forEach((v,j)=>{
        const c=chunk[j]; if(!v?.data?.[0])return;
        const bc=parseBondingCurve(Buffer.from(v.data[0],'base64'));
        if(!bc)return;
        c.mcapSolCurve=bc.mcapSol;c.curveReadAt=Date.now();c.bondingPct=+bc.bondingPct.toFixed(1);c.complete=bc.complete;
        if(bc.creator&&!c.creator){c.creator=bc.creator;state.creators.set(c.mint,bc.creator)}
        noteMcapSol(c,bc.mcapSol);
      });
    }catch{for(const c of chunk)c.curveAt=now-6000}
  }));
  // 2d) Cache real pfps server-side for visible coins, top Pulse first.
  for(const c of[...coins.values()].filter(c=>c.image&&!imgCache.has(c.mint)).sort(byPulse).slice(0,24))cacheImage(c);
  pushCoins();
  // 3) getAsset only for mcap/holders/creator on the most visible coins, small batches.
  const fresh=[...enrichQueue].slice(0,20);
  for(const m of fresh)enrichQueue.delete(m);
  const visible=[...coins.values()]
    .filter(c=>now-c.lastSeen<600000&&(c.mcap==null||now-c.enrichedAt>20000)&&now-c.enrichedAt>6000)
    .sort(byPulse).slice(0,20).map(c=>c.mint);
  const mints=[...new Set([...visible,...fresh])].slice(0,12);
  if(mints.length){
    const assets=await rpcBatch(mints.map(m=>['getAsset',[m]]),5);
    await Promise.all(assets.map(async(asset,i)=>{
      const c=coins.get(mints[i]); if(!c)return;
      c.enrichedAt=now;
      if(!asset)return;
      const md=asset.content?.metadata||{};
      const placeholder=v=>!v||String(v).includes('...')||String(v)===c.mint;
      if(md.name&&!placeholder(md.name)&&placeholder(c.name))c.name=md.name;
      if(md.symbol&&!placeholder(md.symbol)&&placeholder(c.symbol))c.symbol=md.symbol;
      const f=asset.blood_forensics||{};
      if(f.creator&&!c.creator)c.creator=f.creator;
      if(f.holders!=null)c.holders=f.holders;
      if(f.market_cap_usd>0){c.mcap=f.market_cap_usd;
        if(!c.mcapFirst)c.mcapFirst=f.market_cap_usd;
        if(c.mcapHist[c.mcapHist.length-1]!==f.market_cap_usd){c.mcapHist.push(f.market_cap_usd);c.mcapHist=c.mcapHist.slice(-40)}}
      const linkImg=asset.content?.links?.image||asset.content?.files?.[0]?.uri||null;
      if(linkImg&&!c.image){c.image=imgUrl(linkImg);cacheImage(c)}
      if(!c.image&&asset.content?.json_uri&&!c.uri){c.uri=asset.content.json_uri;fetchMeta(c)}
    }));
  }
  pushCoins();
  }finally{enrichBusy=false}
}

function makeAlert(sig,slot,status,tx,extraFlags=[]){
  const {signer,mint,parsed,via}=classifyTx(tx);
  if(parsed.type==='launch'&&mint)state.creators.set(mint,signer);
  const creator=mint?state.creators.get(mint):null;
  const flags=[...extraFlags];
  if(creator&&signer===creator&&parsed.type!=='launch')flags.push('dev-move');
  if(parsed.sol>=state.whaleSol&&(parsed.type==='buy'||parsed.type==='sell'))flags.push('whale');
  return{signature:sig,slot,blockTime:tx.blockTime||null,status,type:parsed.type,via,
    name:parsed.name||null,symbol:parsed.symbol||null,uri:parsed.uri||null,mint,signer,creator:creator||null,
    sol:parsed.sol??null,solLabel:parsed.solLabel||null,tokenAmount:parsed.tokenAmount||null,ixName:parsed.ixName||null,bundle:1,flags,
    latencySlots:state.slot?Math.max(0,state.slot-slot):null,at:Date.now()};
}
function emit(alerts){
  const fresh=alerts.filter(a=>!state.seen.has(a.signature));
  for(const a of fresh){state.seen.add(a.signature);push('alert',a)}
  if(fresh.length){state.alerts=[...fresh.reverse(),...state.alerts].slice(0,200)}
  if(state.seen.size>20000)state.seen=new Set([...state.seen].slice(-10000));
}

// Fresher feed: blockSubscribe mentions pump returns that block's pump signatures at the tip.
// (programSubscribe/accountSubscribe/logsSubscribe-mentions were silent in Jan 1 2027 spike;
//  all-logs is a sampled subset with no pump txs. Mentions block + batch getTransaction wins.)
let processing=false,pendingBlock=null;
async function processBlock(v){
  if(processing){if(pendingBlock)state.skippedBlocks++;pendingBlock=v;return}
  processing=true;
  try{
    const sigs=(v.block?.transactions||[]).map(t=>t.transaction.signatures[0]).filter(s=>s&&!state.seen.has(s)).slice(0,160);
    state.feedLag=state.slot?Math.max(0,state.slot-v.slot):null;
    if(sigs.length){
      const txs=await rpcBatchTx(sigs);
      const cands=[];
      txs.forEach((tx,i)=>{if(!tx||tx.meta?.err)return;state.scanned++;
        const a=makeAlert(sigs[i],v.slot,'processed',tx);
        if(a.type!=='activity')state.classified++;
        cands.push(a)});
      const seenKey=new Map();
      for(const a of cands){const k=a.signer+'|'+a.mint+'|'+a.type;const prev=seenKey.get(k);
        if(prev){prev.bundle=(prev.bundle||1)+1;if((prev.type==='buy'||prev.type==='sell')&&!prev.flags.includes('bundle'))prev.flags.push('bundle')}
        else seenKey.set(k,a)}
      for(const a of cands)if(a.type==='launch'||a.type==='buy'||a.type==='sell')aggregate(a);
      pushCoins(); // every block's trades surface within ~700ms (coalesced), not only launches
      const deduped=[...seenKey.values()];
      const prio=a=>(a.type==='launch'?100:0)+(a.flags.includes('whale')?50:0)+(a.flags.includes('dev-move')?40:0)+(a.sol||0);
      const keep=deduped.filter(a=>a.type==='launch'||a.flags.some(f=>f==='whale'||f==='dev-move'||f==='watchlist'))
        .concat(deduped.filter(a=>(a.type==='buy'||a.type==='sell')&&!a.flags.length)
          .sort((x,y)=>(y.sol||0)-(x.sol||0)).slice(0,4));
      emit(keep.sort((x,y)=>prio(y)-prio(x)).slice(0,10));
    }
    state.lastPoll=Date.now();state.pollError=null;
  }catch(e){state.pollError=String(e.message||e).slice(0,200)}
  processing=false;push('health',health());
  if(pendingBlock){const v2=pendingBlock;pendingBlock=null;processBlock(v2)}
}

function connectWS(){
  const ws=new WebSocket(WS);
  ws.onopen=()=>{state.connected=true;push('health',health());
    ws.send(JSON.stringify({jsonrpc:'2.0',id:1,method:'slotSubscribe'}));
    ws.send(JSON.stringify({jsonrpc:'2.0',id:2,method:'blockSubscribe',
      params:[{mentionsAccountOrProgram:PUMP},{commitment:'processed',encoding:'json',transactionDetails:'signatures',showRewards:false}]}));};
  ws.onmessage=e=>{try{const m=JSON.parse(e.data);
    if(m.method==='slotNotification'){state.slot=m.params.result.slot}
    if(m.method==='blockNotification'){const v=m.params.result.value;
      state.blockSlot=v.slot;state.txPerBlock=v.block?.transactions?.length??null;processBlock(v)}
  }catch{}};
  ws.onclose=()=>{state.connected=false;push('health',health());setTimeout(connectWS,3000)};
  ws.onerror=()=>{try{ws.close()}catch{}};
}

// Watchlist wallets/mints still poll signatures (low volume, fine at 8s).
async function pollWatch(){
  for(const target of state.watch){
    try{
      let sigs;
      try{sigs=await rpc('getSignaturesForAddress',[target,{limit:10}])}
      catch(e){const m=String(e.message).match(/\{.*\}/s);const data=m?JSON.parse(m[0]).data:null;
        sigs=(data?.unverifiedSignatures||[]).slice(0,10).map(s=>({...s,err:null,confirmationStatus:'unverified'}));
        if(!sigs.length)continue}
      const fresh=sigs.filter(s=>!s.err&&!state.seen.has(s.signature));
      if(!fresh.length)continue;
      const txs=await rpcBatchTx(fresh.map(s=>s.signature));
      const wa=fresh.map((s,i)=>txs[i]?makeAlert(s.signature,s.slot,s.confirmationStatus||'finalized',txs[i],['watchlist']):null).filter(Boolean);
      for(const a of wa)aggregate(a); emit(wa);
    }catch{}
  }
}

const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x');
  const json=(o,c=200)=>{res.writeHead(c,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};
  if(u.pathname==='/api/state')return json({health:health(),alerts:state.alerts,coins:coinsSnapshot(),watch:state.watch,whaleSol:state.whaleSol});
  if(u.pathname==='/api/events'){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});res.write(`event: health\ndata: ${JSON.stringify(health())}\n\n`);res.write(`event: coins\ndata: ${JSON.stringify(coinsSnapshot())}\n\n`);clients.add(res);req.on('close',()=>clients.delete(res));return}
  if(u.pathname==='/api/watch'&&req.method==='POST'){let body='';for await(const c of req)body+=c;const j=JSON.parse(body||'{}');
    if(j.address&&/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(j.address)&&!state.watch.includes(j.address))state.watch.push(j.address);
    if(j.remove)state.watch=state.watch.filter(a=>a!==j.remove);
    if(j.whaleSol>0)state.whaleSol=Number(j.whaleSol);
    pollWatch();return json({watch:state.watch,whaleSol:state.whaleSol})}
  if(u.pathname.startsWith('/api/img/')){const mint=u.pathname.split('/')[3];
    const hit=imgCache.get(mint);
    if(hit){res.writeHead(200,{'Content-Type':hit.type,'Cache-Control':'public,max-age=3600'});return res.end(hit.buf)}
    const c=coins.get(mint);
    const svg=c?decodeURIComponent(fallbackAvatar(c).split(',')[1]):'';
    res.writeHead(200,{'Content-Type':'image/svg+xml','Cache-Control':'no-cache'});return res.end(svg)}
  if(u.pathname.startsWith('/api/holders/')){const mint=u.pathname.split('/')[3];
    try{const r=await fetch(`https://node.bloodclient.app/state/holders/${mint}`,{signal:AbortSignal.timeout(20000)});return json(await r.json(),r.status)}catch(e){return json({error:String(e)},502)}}
  if(u.pathname==='/api/rpc'&&req.method==='POST'){let body='';for await(const c of req)body+=c;const j=JSON.parse(body||'{}');
    const allowed=['blood_getFundingAncestry','blood_getTerminalSpoofs','blood_getProof','getAsset','blood_getLive'];
    if(!allowed.includes(j.method))return json({error:'method not allowed'},400);
    try{return json({result:await rpc(j.method,j.params||[])})}catch(e){return json({error:String(e.message||e)},502)}}
  const file=u.pathname==='/'?'landing.html':(u.pathname==='/app'||u.pathname==='/app/')?'index.html':u.pathname.slice(1);
  const fp=path.join(dir,'public',file);
  if(!fp.startsWith(path.join(dir,'public'))||!fs.existsSync(fp)){res.writeHead(404);return res.end('not found')}
  res.writeHead(200,{'Content-Type':file.endsWith('.html')?'text/html':'text/plain','Cache-Control':'no-cache'});res.end(fs.readFileSync(fp));
});
if(process.argv[1]===fileURLToPath(import.meta.url)){
  server.listen(PORT,()=>console.log('BloodPulse http://localhost:'+PORT));
  connectWS(); fetchSolUsd(); setInterval(pollWatch,8000); setInterval(()=>{enrichCoins().catch(()=>{})},1500); setInterval(pushCoins,3000); setInterval(()=>push('health',health()),5000);
}
