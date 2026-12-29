import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : undefined, max: 5 });
const dbReady = (async () => {
 if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured.');
 await pool.query('CREATE TABLE IF NOT EXISTS predictions (id BIGSERIAL PRIMARY KEY, signal_key TEXT UNIQUE NOT NULL, symbol TEXT NOT NULL, interval TEXT NOT NULL, source_time TEXT NOT NULL, entry DOUBLE PRECISION NOT NULL, direction TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), status TEXT NOT NULL DEFAULT \'pending\', exit_price DOUBLE PRECISION, outcome TEXT, settled_at TEXT)');
 await pool.query('CREATE INDEX IF NOT EXISTS predictions_symbol_interval_status_idx ON predictions(symbol, interval, status)');
 console.log('PostgreSQL history storage ready');
})();

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
let storeUpdatedAt = null;
const API = 'https://api.twelvedata.com';
// Serve only the dashboard; never expose server source or runtime files.
app.get('/', (_req,res) => res.sendFile(path.join(ROOT,'index.html')));

async function getPerformance(symbol, interval) {
 const result = await pool.query('SELECT signal_key AS key, symbol, interval, source_time AS "sourceTime", entry, direction, created_at AS "createdAt", status, exit_price AS exit, outcome, settled_at AS "settledAt" FROM predictions WHERE symbol=$1 AND interval=$2 AND status=\'settled\' ORDER BY id DESC LIMIT 500', [symbol, interval]);
 const rows=result.rows, wins=rows.filter(p=>p.outcome==='WIN').length, losses=rows.filter(p=>p.outcome==='LOSS').length, ties=rows.filter(p=>p.outcome==='TIE').length, decisive=wins+losses;
 return { tested:rows.length,wins,losses,ties,decisive,winRate:decisive?+(wins/decisive*100).toFixed(1):null,recent:rows.slice(0,30).map(p=>({...p,correct:p.outcome==='WIN'})) };
}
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
app.get('/api/health',async(_req,res)=>{try{await dbReady;await pool.query('SELECT 1');res.json({ok:true,service:'Trading Signal Analyzer',apiKeyConfigured:Boolean(process.env.TWELVE_DATA_API_KEY),database:'connected'})}catch(e){res.status(503).json({ok:false,error:e.message,database:'disconnected'})}});
app.get('/api/config',(_req,res)=>res.json({ok:true,apiKeyConfigured:Boolean(process.env.TWELVE_DATA_API_KEY),provider:'Twelve Data',otcSupported:false}));
app.get('/api/search',async(req,res)=>{try{const q=String(req.query.q||'').trim();if(q.length<2)return res.status(400).json({ok:false,error:'Enter at least 2 characters.'});const d=await td({path:'/symbol_search',query:{symbol:q}});res.json({ok:true,data:(d.data||[]).slice(0,15).map(x=>({symbol:x.symbol,name:x.instrument_name,exchange:x.exchange,country:x.country,type:x.instrument_type}))})}catch(e){res.status(502).json({ok:false,error:e.message})}});
app.get('/api/analyze',async(req,res)=>{try{
 const symbol=String(req.query.symbol||'EUR/USD').trim().toUpperCase();if(!/^[A-Z0-9._/-]{2,30}$/.test(symbol))throw new Error('Invalid symbol.');
 const interval=String(req.query.interval||'1min');if(!['1min','5min','15min'].includes(interval))throw new Error('Unsupported interval.');
 const d=await td({path:'/time_series',query:{symbol,interval,outputsize:'200',timezone:'UTC',order:'ASC'}});
 if(!Array.isArray(d.values)||d.values.length<60)throw new Error('Insufficient candle data returned for this symbol/timeframe.');
 await dbReady;
 const values=d.values;const result=analyze(values);
 const latest=values.at(-1);const key=symbol+'|'+interval+'|'+latest.datetime;
 if(result.direction!=='WAIT') await pool.query('INSERT INTO predictions(signal_key,symbol,interval,source_time,entry,direction) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(signal_key) DO NOTHING',[key,symbol,interval,latest.datetime,result.price,result.direction]);
 const pendingResult=await pool.query('SELECT id,source_time,entry,direction FROM predictions WHERE symbol=$1 AND interval=$2 AND status=\'pending\'',[symbol,interval]);
 for(const p of pendingResult.rows){const next=values.find(v=>v.datetime>p.source_time);if(!next)continue;const close=Number(next.close);const outcome=close===p.entry?'TIE':((p.direction==='UP'?close>p.entry:close<p.entry)?'WIN':'LOSS');await pool.query('UPDATE predictions SET status=\'settled\',exit_price=$1,outcome=$2,settled_at=$3 WHERE id=$4 AND status=\'pending\'',[close,outcome,next.datetime,p.id]);}
 storeUpdatedAt=new Date().toISOString();
 const performance=await getPerformance(symbol,interval);
 res.json({ok:true,symbol,interval,exchange:d.meta?.exchange||null,currency_base:d.meta?.currency_base||null,currency_quote:d.meta?.currency_quote||null,analysis:result,lastCandle:latest,updatedAt:storeUpdatedAt,performance,source:'Twelve Data'});
 }catch(e){res.status(502).json({ok:false,error:e.message})}});
app.listen(PORT,'0.0.0.0',()=>console.log('Trading Signal Analyzer listening on '+PORT));
