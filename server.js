import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const store = { predictions: [], updatedAt: null };
const API = 'https://api.twelvedata.com';
// Serve only the dashboard; never expose server source or runtime files.
app.get('/', (_req,res) => res.sendFile(path.join(ROOT,'index.html')));

function readStore(){return store}
function writeStore(next){store.predictions=next.predictions;store.updatedAt=next.updatedAt}
function clamp(n,a,b){return Math.max(a,Math.min(b,n))}
function ema(values,period){const k=2/(period+1);let v=values[0];for(let i=1;i<values.length;i++)v=values[i]*k+v*(1-k);return v}
function rsi(values,period=14){if(values.length<=period)return null;let gain=0,loss=0;for(let i=1;i<=period;i++){const d=values[i]-values[i-1];if(d>0)gain+=d;else loss-=d}let ag=gain/period,al=loss/period;for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1];ag=(ag*(period-1)+Math.max(d,0))/period;al=(al*(period-1)+Math.max(-d,0))/period}return al===0?100:100-100/(1+ag/al)}
function analyze(values){
 // Twelve Data is requested with order=ASC: preserve oldest-to-newest order.
 const closes=values.map(x=>Number(x.close)), highs=values.map(x=>Number(x.high)), lows=values.map(x=>Number(x.low)), vols=values.map(x=>Number(x.volume)||0);
 if(closes.length<60)throw new Error('At least 60 candles are required for a stable analysis.');
 const last=closes.at(-1), prev=closes.at(-2), e9=ema(closes.slice(-80),9),e21=ema(closes.slice(-100),21),e50=ema(closes.slice(-150),50);
 const fast=ema(closes.slice(-80),12),slow=ema(closes.slice(-100),26),macd=fast-slow;
 const macdSeries=[];for(let i=30;i<closes.length;i++)macdSeries.push(ema(closes.slice(0,i+1).slice(-80),12)-ema(closes.slice(0,i+1).slice(-100),26));
 const signal=ema(macdSeries.slice(-30),9),r=rsi(closes,14);
 const recentHigh=Math.max(...highs.slice(-30)),recentLow=Math.min(...lows.slice(-30));
 const avgVol=vols.slice(-21,-1).reduce((a,b)=>a+b,0)/20,volNow=vols.at(-1);
 let score=0,reasons=[];
 if(last>e9){score++;reasons.push('Price above EMA 9')}else{score--;reasons.push('Price below EMA 9')}
 if(e9>e21){score++;reasons.push('EMA 9 above EMA 21')}else{score--;reasons.push('EMA 9 below EMA 21')}
 if(e21>e50){score++;reasons.push('EMA 21 above EMA 50')}else{score--;reasons.push('EMA 21 below EMA 50')}
 if(macd>signal){score++;reasons.push('MACD above signal')}else{score--;reasons.push('MACD below signal')}
 if(r!==null){if(r>=52&&r<70){score++;reasons.push('RSI bullish momentum')}else if(r<=48&&r>30){score--;reasons.push('RSI bearish momentum')}else if(r>=70||r<=30){reasons.push('RSI extreme: reversal risk')}}
 if(volNow&&avgVol&&volNow>avgVol*1.2)reasons.push('Volume above recent average');
 let direction=score>=2?'UP':score<=-2?'DOWN':'WAIT';
 const strength=Math.round(Math.abs(score)/5*100);
 const atrRanges=[];for(let i=Math.max(1,closes.length-14);i<closes.length;i++)atrRanges.push(Math.max(highs[i]-lows[i],Math.abs(highs[i]-closes[i-1]),Math.abs(lows[i]-closes[i-1])));
 const atr=atrRanges.reduce((a,b)=>a+b,0)/(atrRanges.length||1);
 return {direction,strength,score,price:last,changePct:prev?((last-prev)/prev*100):0,indicators:{rsi:r===null?null:+r.toFixed(2),ema9:+e9.toFixed(6),ema21:+e21.toFixed(6),ema50:+e50.toFixed(6),macd:+macd.toFixed(6),macdSignal:+signal.toFixed(6),atr:+atr.toFixed(6),volume:volNow,averageVolume:+avgVol.toFixed(2),support:+recentLow.toFixed(6),resistance:+recentHigh.toFixed(6)},reasons,candles:values.length,disclaimer:'Rule-based technical analysis, not a guaranteed prediction. WAIT means signals are mixed.'};
}
async function td(params){
 const key=process.env.TWELVE_DATA_API_KEY;
 if(!key)throw new Error('Twelve Data API key is not configured on Render. Add TWELVE_DATA_API_KEY in Environment.');
 const url=new URL(API+params.path);for(const [k,v] of Object.entries(params.query))url.searchParams.set(k,v);url.searchParams.set('apikey',key);
 const response=await fetch(url,{signal:AbortSignal.timeout(15000),headers:{accept:'application/json'}});
 const data=await response.json();if(!response.ok||data.status==='error'||data.code)throw new Error(data.message||'Twelve Data request failed');return data;
}
app.get('/api/health',(_req,res)=>res.json({ok:true,service:'Trading Signal Analyzer',apiKeyConfigured:Boolean(process.env.TWELVE_DATA_API_KEY)}));
app.get('/api/config',(_req,res)=>res.json({ok:true,apiKeyConfigured:Boolean(process.env.TWELVE_DATA_API_KEY),provider:'Twelve Data',otcSupported:false}));
app.get('/api/search',async(req,res)=>{try{const q=String(req.query.q||'').trim();if(q.length<2)return res.status(400).json({ok:false,error:'Enter at least 2 characters.'});const d=await td({path:'/symbol_search',query:{symbol:q}});res.json({ok:true,data:(d.data||[]).slice(0,15).map(x=>({symbol:x.symbol,name:x.instrument_name,exchange:x.exchange,country:x.country,type:x.instrument_type}))})}catch(e){res.status(502).json({ok:false,error:e.message})}});
app.get('/api/analyze',async(req,res)=>{try{
 const symbol=String(req.query.symbol||'EUR/USD').trim().toUpperCase();if(!/^[A-Z0-9._/-]{2,30}$/.test(symbol))throw new Error('Invalid symbol.');
 const interval=String(req.query.interval||'1min');if(!['1min','5min','15min'].includes(interval))throw new Error('Unsupported interval.');
 const d=await td({path:'/time_series',query:{symbol,interval,outputsize:'200',timezone:'UTC',order:'ASC'}});
 if(!Array.isArray(d.values)||d.values.length<60)throw new Error('Insufficient candle data returned for this symbol/timeframe.');
 const values=d.values;const result=analyze(values);const store=readStore();
 const latest=values.at(-1);const key=symbol+'|'+interval+'|'+latest.datetime;
 if(!store.predictions.some(p=>p.key===key)&&result.direction!=='WAIT'){
  store.predictions.unshift({key,symbol,interval,sourceTime:latest.datetime,entry:result.price,direction:result.direction,createdAt:new Date().toISOString(),status:'pending'});
  store.predictions=store.predictions.slice(0,500);
 }
 // Settle a prior signal only after a later candle exists.
 for(const p of store.predictions){if(p.status!=='pending'||p.symbol!==symbol||p.interval!==interval)continue;const next=values.find(v=>v.datetime>p.sourceTime);if(next){const close=Number(next.close);p.exit=close;p.actualMove=close-p.entry;p.outcome=close===p.entry?'TIE':((p.direction==='UP'?close>p.entry:close<p.entry)?'WIN':'LOSS');p.correct=p.outcome==='WIN';p.status='settled';p.settledAt=next.datetime;}}
 store.updatedAt=new Date().toISOString();writeStore(store);
 const settled=store.predictions.filter(p=>p.symbol===symbol&&p.interval===interval&&p.status==='settled');
 const wins=settled.filter(p=>p.outcome==='WIN'||(p.outcome===undefined&&p.correct)).length;
 const losses=settled.filter(p=>p.outcome==='LOSS'||(p.outcome===undefined&&!p.correct&&p.exit!==p.entry)).length;
 const ties=settled.filter(p=>p.outcome==='TIE'||p.exit===p.entry).length;
 const decisive=wins+losses;
 res.json({ok:true,symbol,interval,exchange:d.meta?.exchange||null,currency_base:d.meta?.currency_base||null,currency_quote:d.meta?.currency_quote||null,analysis:result,lastCandle:latest,updatedAt:store.updatedAt,performance:{tested:settled.length,wins,losses,ties,decisive,winRate:decisive?+(wins/decisive*100).toFixed(1):null,recent:settled.slice(0,30)},source:'Twelve Data'});
 }catch(e){res.status(502).json({ok:false,error:e.message})}});
app.listen(PORT,'0.0.0.0',()=>console.log('Trading Signal Analyzer listening on '+PORT));
