/* FOS / FOS_METRICS: solo recuento Inhub. Independiente de TMS y Control HU. */
const norm=x=>String(x??'').replace(/^\uFEFF/,'').trim().toUpperCase();
function parseCsvLine(src){
 const out=[];let value='',quoted=false;
 for(let i=0;i<src.length;i++){const ch=src[i];if(quoted){if(ch==='"'&&src[i+1]==='"'){value+='"';i++}else if(ch==='"')quoted=false;else value+=ch}
 else if(ch==='"')quoted=true;else if(ch===','){out.push(value);value=''}else value+=ch}
 out.push(value);return out;
}
function parseInhubDate(raw){
 const m=String(raw??'').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
 if(!m)return null;
 const [y,mo,d,h,mi,se]=m.slice(1).map(Number);
 if(mo<1||mo>12||d<1||d>31||h>23||mi>59||(se||0)>59)return null;
 const dt=new Date(y,mo-1,d,h,mi,se||0);
 if(dt.getFullYear()!==y||dt.getMonth()!==mo-1||dt.getDate()!==d)return null;
 return {ts:dt.getTime(),date:y+'-'+String(mo).padStart(2,'0')+'-'+String(d).padStart(2,'0'),hour:h};
}
async function processFos(file,cfg){
 const decoder=new TextDecoder('utf-8'),site=cfg.site==='soldati'?'ARXCF1':'ARXBA3';
 let offset=0,rest='',headers=null,idx={},bad=0,other=0,nonShip=0,matched=0,maxInTs=null,minInTs=null,by=Array.from({length:24},()=>({tot:0,vol:null,big:null,sb:null})),seen=new Set(),dupes=0;
 function add(line){
  if(!line.trim())return;
  const row=parseCsvLine(line.replace(/\r$/,''));
  if(!headers){
    headers=row.map(norm);for(const name of ['TYPE','ENTITY_ID','INHUB_DATE','FACILITY_ID']){idx[name]=headers.indexOf(name);if(idx[name]<0)throw Error('CSV FOS: falta '+name+'. Seleccioná el archivo de métricas FOS.')}
    return;
  }
  if(norm(row[idx.TYPE])!=='SHIPMENT'){nonShip++;return}
  if(norm(row[idx.FACILITY_ID])!==site){other++;return}
  const dt=parseInhubDate(row[idx.INHUB_DATE]);
  if(!dt){bad++;return}
  if(cfg.date&&dt.date!==cfg.date)return;
  const ship=String(row[idx.ENTITY_ID]||'').trim();
  if(!ship){bad++;return}
  if(seen.has(ship)){dupes++;return}
  seen.add(ship);matched++;by[dt.hour].tot++;
  maxInTs=Math.max(maxInTs??dt.ts,dt.ts);minInTs=Math.min(minInTs??dt.ts,dt.ts);
 }
 const size=file.size,chunk=4*1024*1024;
 while(offset<size){
  const end=Math.min(size,offset+chunk),text=rest+decoder.decode(await file.slice(offset,end).arrayBuffer(),{stream:end<size});
  const lines=text.split('\n');rest=lines.pop()??'';for(const line of lines)add(line);offset=end;
  self.postMessage({type:'PROGRESS',progress:Math.min(99,Math.round(100*offset/size))});
 }
 if(rest.trim())add(rest);
 if(!headers)throw Error('CSV FOS sin encabezados.');
 if(!matched)throw Error('El CSV no contiene shipments del site '+site+' en la fecha seleccionada ('+(cfg.date||'todas')+').');
 return {kind:'fos',totalConPost:matched,by,maxInTs,minInTs,site,sourceName:file.name,missingDates:bad,otherSites:other,excludedHu:nonShip,duplicates:dupes,hasMeasurements:false};
}
self.onmessage=async e=>{if(e.data?.type!=='PROCESS_FOS')return;try{self.postMessage({type:'RESULT',result:await processFos(e.data.file,e.data.config||{})})}catch(err){self.postMessage({type:'ERROR',message:err.message||String(err)})}};
