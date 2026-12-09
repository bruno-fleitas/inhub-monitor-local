import { state } from '../core/state.js';
import { huConfig } from '../core/config.js';
import { tmsHourlyVelocity } from './tms.js';

export const inhubSource=site=>state.sites[site].tms||state.sites[site].fosInhub||null;
export const inhubStart=site=>Math.max(0,Math.min(23,Number(huConfig(site).inhubStartHour??0)));
const key=(site,start)=>'inhub_manual_v2_'+site+'_'+(state.config.analysisDate||'sin_fecha')+'_'+start;
export function getManual(site,start=inhubStart(site)){
 try { const x=JSON.parse(localStorage.getItem(key(site,start))||'null');if(!x)return {total:null,hour:null};
   return {total:Number.isSafeInteger(x.total)&&x.total>=0?x.total:null,hour:Number.isSafeInteger(x.hour)&&x.hour>=0?x.hour:null};
 } catch {return {total:null,hour:null}}
}
export function setManual(site,start,total,hour){
 const valid=x=>x===null||(Number.isSafeInteger(x)&&x>=0);
 if(!valid(total)||!valid(hour))throw Error('Las cantidades deben ser enteras, no negativas y sin separadores.');
 localStorage.setItem(key(site,start),JSON.stringify({total,hour}));
}
export function clearManual(site,start){localStorage.removeItem(key(site,start))}
export function resetManualForSite(site){for(let h=0;h<24;h++)clearManual(site,h)}
export function inhubStats(site){
 const t=inhubSource(site),start=inhubStart(site),manual=getManual(site,start);
 const base=t?.by?.length?t.by.reduce((sum,row,h)=>sum+(h>=start?Number(row.tot||0):0),0):(t?.totalConPost??null);
 const total=manual.total??base;
 const ts=t?.maxInTs??null;
 const speedBase=tmsHourlyVelocity(t);
 const hour=ts===null?null:new Date(ts).getHours();
 const minutes=ts===null?null:(ts-new Date(ts).setMinutes(0,0,0))/60000;
 const hourBase=hour===null?null:Number(t?.by?.[hour]?.tot??0);
 let speed=speedBase,method='csv';
 if(manual.hour!==null&&minutes>0){speed=manual.hour*60/minutes;method='manual-hour'}
 else if(manual.hour!==null){speed=null;method='manual-hour'}
 else if(manual.total!==null){
   speed=base>0&&Number.isFinite(speedBase)?speedBase*manual.total/base:null;
   method='estimated';
 }
 return {t,start,base,total,manual,hour,hourBase,minutes,speed,method,ts};
}
