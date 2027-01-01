// BloodPulse worker + web server. No dependencies. Data only from Blood Client node.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RPC='https://node.bloodclient.app/state/rpc';
const WS='wss://node.bloodclient.app/state/ws';
const PUMP='6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PORT=process.env.PORT||8787;
const dir=path.dirname(fileURLToPath(import.meta.url));

const B58='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58decode(s){let n=0n;for(const c of s){const i=B58.indexOf(c);if(i<0)throw new Error('bad b58');n=n*58n+BigInt(i)}let hex=n.toString(16);if(hex.length%2)hex='0'+hex;const bytes=n===0n?[]:[...Buffer.from(hex,'hex')];let pad=0;while(s[pad]==='1')pad++;return Buffer.from([...Array(pad).fill(0),...bytes])}
const DISC={'181ec828051c0777':'launch','d6904cec5f8b31b4':'launch','66063d1201daebea':'buy','38fc74089edfcd5f':'buy','33e685a4017f83ad':'sell','9beae792ec9ea21e':'migrate'};
export function parsePumpIx(dataB58){
  try{const b=b58decode(dataB58);const disc=b.subarray(0,8).toString('hex');const type=DISC[disc]||'activity';
    const out={type,disc};
    if(type==='launch'){let o=8;const readStr=()=>{const len=b.readUInt32LE(o);o+=4;const v=b.subarray(o,o+len).toString('utf8');o+=len;return v};out.name=readStr();out.symbol=readStr();out.uri=readStr();}
    if((type==='buy'||type==='sell')&&b.length>=24){out.tokenAmount=b.readBigUInt64LE(8).toString();out.solLamports=b.readBigUInt64LE(16).toString();out.sol=Number(b.readBigUInt64LE(16))/1e9;}
    return out;
  }catch{return{type:'activity',disc:'unknown'}}
}

async function rpc(method,params=[]){
  const r=await fetch(RPC,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(20000)});
  const j=await r.json(); if(j.error)throw new Error(method+' '+JSON.stringify(j.error)); return j.result;
}

const state={slot:null,blockSlot:null,txPerBlock:null,connected:false,alerts:[],seen:new Set(),watch:[],whaleSol:5,startedAt:Date.now(),lastPoll:null,pollError:null,creators:new Map()};
const clients=new Set();
function push(ev,data){const s=`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;for(const res of clients)res.write(s)}
function addAlert(a){if(state.seen.has(a.signature))return;state.seen.add(a.signature);state.alerts.unshift(a);state.alerts=state.alerts.slice(0,200);push('alert',a)}

function connectWS(){
  const ws=new WebSocket(WS);
  ws.onopen=()=>{state.connected=true;push('health',health());
    ws.send(JSON.stringify({jsonrpc:'2.0',id:1,method:'slotSubscribe'}));
    ws.send(JSON.stringify({jsonrpc:'2.0',id:2,method:'blockSubscribe',params:['all',{commitment:'processed',encoding:'json',transactionDetails:'signatures',showRewards:false}]}));};
  ws.onmessage=e=>{try{const m=JSON.parse(e.data);
    if(m.method==='slotNotification'){state.slot=m.params.result.slot;push('health',health())}
    if(m.method==='blockNotification'){const v=m.params.result.value;state.blockSlot=v.slot;state.txPerBlock=v.block?.transactions?.length??null;push('health',health())}
  }catch{}};
  ws.onclose=()=>{state.connected=false;push('health',health());setTimeout(connectWS,3000)};
  ws.onerror=()=>{try{ws.close()}catch{}};
}
function health(){return{slot:state.slot,blockSlot:state.blockSlot,txPerBlock:state.txPerBlock,connected:state.connected,lastPoll:state.lastPoll,pollError:state.pollError,alerts:state.alerts.length,uptimeSec:Math.round((Date.now()-state.startedAt)/1000)}}

async function poll(){
  try{
    const targets=[PUMP,...state.watch];
    for(const target of targets){
      let sigs;
      try{sigs=await rpc('getSignaturesForAddress',[target,{limit:15}])}
      catch(e){const m=String(e.message).match(/\{.*\}/s);const data=m?JSON.parse(m[0]).data:null;
        sigs=(data?.unverifiedSignatures||[]).slice(0,15).map(s=>({...s,err:null,confirmationStatus:'unverified',blockTime:null}));
        if(!sigs.length)throw e;}
      for(const s of sigs.reverse()){
        if(s.err||state.seen.has(s.signature))continue;
        const tx=await rpc('getTransaction',[s.signature,{encoding:'json',maxSupportedTransactionVersion:0}]).catch(()=>null);
        if(!tx){state.seen.add(s.signature);continue}
        const keys=tx.transaction.message.accountKeys.map(k=>typeof k==='string'?k:k.pubkey);
        const signer=keys[0];
        let parsed={type:'activity'};let mint=keys.find(k=>k.endsWith('pump'))||null;
        const allIx=[...tx.transaction.message.instructions,
          ...(tx.meta?.innerInstructions||[]).flatMap(g=>g.instructions||[])];
        for(const ix of allIx){
          const p=parsePumpIx(ix.data);
          if(p.type!=='activity'){parsed=p;
            const accts=(ix.accounts||[]).map(i=>keys[i]); mint=accts.find(k=>k&&k.endsWith('pump'))||mint; break;}
        }
        if(parsed.type==='launch'&&mint)state.creators.set(mint,signer);
        const creator=mint?state.creators.get(mint):null;
        const flags=[];
        if(creator&&signer===creator&&parsed.type!=='launch')flags.push('dev-move');
        if(parsed.sol>=state.whaleSol)flags.push('whale');
        if(target!==PUMP)flags.push('watchlist');
        addAlert({signature:s.signature,slot:s.slot,blockTime:s.blockTime,status:s.confirmationStatus||'finalized',
          type:parsed.type,name:parsed.name||null,symbol:parsed.symbol||null,mint,signer,creator:creator||null,
          sol:parsed.sol??null,flags,latencySlots:state.slot?state.slot-s.slot:null,at:Date.now()});
      }
    }
    state.lastPoll=Date.now();state.pollError=null;
  }catch(e){state.pollError=String(e.message||e).slice(0,200)}
  push('health',health());
}

const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x');
  const json=(o,c=200)=>{res.writeHead(c,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};
  if(u.pathname==='/api/state')return json({health:health(),alerts:state.alerts,watch:state.watch,whaleSol:state.whaleSol});
  if(u.pathname==='/api/events'){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});res.write(`event: health\ndata: ${JSON.stringify(health())}\n\n`);clients.add(res);req.on('close',()=>clients.delete(res));return}
  if(u.pathname==='/api/watch'&&req.method==='POST'){let body='';for await(const c of req)body+=c;const j=JSON.parse(body||'{}');
    if(j.address&&/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(j.address)&&!state.watch.includes(j.address))state.watch.push(j.address);
    if(j.remove)state.watch=state.watch.filter(a=>a!==j.remove);
    if(j.whaleSol>0)state.whaleSol=Number(j.whaleSol);
    poll();return json({watch:state.watch,whaleSol:state.whaleSol})}
  if(u.pathname.startsWith('/api/holders/')){const mint=u.pathname.split('/')[3];
    try{const r=await fetch(`https://node.bloodclient.app/state/holders/${mint}`,{signal:AbortSignal.timeout(20000)});return json(await r.json(),r.status)}catch(e){return json({error:String(e)},502)}}
  if(u.pathname==='/api/rpc'&&req.method==='POST'){let body='';for await(const c of req)body+=c;const j=JSON.parse(body||'{}');
    const allowed=['blood_getFundingAncestry','blood_getTerminalSpoofs','blood_getProof','getAsset','blood_getLive'];
    if(!allowed.includes(j.method))return json({error:'method not allowed'},400);
    try{return json({result:await rpc(j.method,j.params||[])})}catch(e){return json({error:String(e.message||e)},502)}}
  const file=u.pathname==='/'?'index.html':u.pathname.slice(1);
  const fp=path.join(dir,'public',file);
  if(!fp.startsWith(path.join(dir,'public'))||!fs.existsSync(fp)){res.writeHead(404);return res.end('not found')}
  res.writeHead(200,{'Content-Type':file.endsWith('.html')?'text/html':'text/plain'});res.end(fs.readFileSync(fp));
});
if(process.argv[1]===fileURLToPath(import.meta.url)){
  server.listen(PORT,()=>console.log('BloodPulse http://localhost:'+PORT));
  connectWS(); poll(); setInterval(poll,8000);
}
