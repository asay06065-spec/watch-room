"use strict";
// Runs only in a local Web Worker. Video bytes are never sent to the server.
const utf8 = new TextDecoder();
const getText = a => utf8.decode(a).replace(/\0+$/g,"").trim();
function clean(s,ass) {
  if (ass && /\\p[1-9]/.test(s)) return "";
  return s.replace(/\{\\[^}]*\}/g,"").replace(/\\[Nn]/g,"\n").replace(/\\h/g," ")
    .replace(/<\/?(?:i|b|u|s|font|c|ruby|rt|v|lang)(?:[ .][^>]*)?>/gi,"")
    .replace(/<\d\d:[\d:.]+>/g,"").replace(/&lt;/gi,"<").replace(/&gt;/gi,">")
    .replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/\r/g,"")
    .split("\n").map(l=>l.trim()).filter(Boolean).join("\n").trim();
}
function time(s) {
  const m=s.trim().match(/^(?:(\d{1,3}):)?([0-5]?\d):([0-5]?\d)[,.](\d{1,3})$/);
  if(!m)return NaN;
  return (Number(m[1]||0)*3600+Number(m[2])*60+Number(m[3]))*1000+Number(m[4].padEnd(3,"0"));
}
function textFile(buf,ass){
  const b=new Uint8Array(buf);
  const enc=b[0]===255&&b[1]===254?"utf-16le":b[0]===254&&b[1]===255?"utf-16be":"utf-8";
  let raw;
  try {raw=new TextDecoder(enc,{fatal:true}).decode(b)}
  catch {raw=new TextDecoder("gb18030").decode(b)}
  raw=raw.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n");
  const cues=[];
  if(ass){
    for(const row of raw.split("\n")){
      if(!/^\s*Dialogue\s*:/i.test(row))continue;
      const a=row.split(",");
      cues.push([time(a[1]||""),time(a[2]||""),clean(a.slice(9).join(","),true)]);
    }
  }else{
    for(const row of raw.split(/\n[ \t]*\n+/)){
      const lines=row.trim().split("\n");
      const i=lines.findIndex(l=>l.includes("-->"));
      if(i<0)continue;
      const m=lines[i].match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if(m)cues.push([time(m[1]),time(m[2]),clean(lines.slice(i+1).join("\n"),false)]);
    }
  }
  return {cues};
}
function describe(t){
  const sample=t.cues.slice(0,180).map(c=>c[2]);
  const han=sample.filter(x=>/\p{Script=Han}/u.test(x)).length;
  const lat=sample.filter(x=>/[a-z]{2,} [a-z]{2,}/i.test(x)).length;
  const lang={chi:"中文",zho:"中文",zh:"中文",eng:"English",en:"English",spa:"Español",fre:"Français",fra:"Français",ita:"Italiano",jpn:"日本語",kor:"한국어",ger:"Deutsch",deu:"Deutsch",rus:"Русский"};
  if (t.name && !/https?:|www\.|[\\/]/i.test(t.name) && t.name.length<=30)return t.name;
  if(han && lat>sample.length*.18 && han>sample.length*.18)return "中英双语";
  if(sample.some(x=>/[\u3040-\u30ff]/.test(x)))return "日本語";
  if(han && han>sample.length*.2)return "中文";
  return lang[t.lang] || (sample.filter(x=>/\b(the|and|this|you|of|it|have|we|to|are|is)\b/i.test(x)).length>sample.length*.18 ? "English" : "字幕");
}
function finish(t){
  t.cues=t.cues.filter(c=>c[2]&&Number.isFinite(c[0])).sort((a,b)=>a[0]-b[0]);
  for(let i=0;i<t.cues.length;i++){
    const c=t.cues[i];
    if(c[1]===null)c[1]=Math.min(c[0]+4000,t.cues[i+1]?.[0]??Infinity);
  }
  t.cues=t.cues.filter(c=>c[0]>=0&&Number.isSafeInteger(c[1])&&c[1]>c[0]);
  if(!t.cues.length)return null;
  if(t.cues.length>15000 || t.cues.some(c=>c[2].length>2000))throw Error("单条字幕轨过大，请精简后重试。");
  return {label:describe(t),cues:t.cues};
}
function matroska(size,read,progress){
  let start=-1, data=new Uint8Array(), last=-1;
  function bytes(p,length){
    if(p<0||length<0||length>8388608||p+length>size)throw Error("文件不完整或字幕块过大。");
    if(start<0 || p<start || p+length>start+data.length){
      start=p;
      data=new Uint8Array(read(p,Math.min(size,p+8388608)));
      const n=Math.floor(100*p/size);
      if(n!==last){last=n;progress(n)}
    }
    return data.subarray(p-start,p-start+length);
  }
  function vint(p,id=false){
    const first=bytes(p,1)[0];
    let n=1,bit=128;
    while(bit&&!(first&bit)){bit>>=1;n++}
    if(!bit || (id&&n>4))throw Error("MKV 结构无法识别。");
    let value=id?first:first&(bit-1);
    let unknown=!id&&value===bit-1;
    for(let i=1;i<n;i++){const b=bytes(p+i,1)[0]; value=value*256+b;unknown=unknown&&b===255}
    return {value,n,unknown};
  }
  function element(p,limit){
    const id=vint(p,true), length=vint(p+id.n);
    const from=p+id.n+length.n;
    const to=length.unknown?limit:from+length.value;
    if(to>limit||to<from)throw Error("MKV 数据损坏或没有下载完整。");
    return {id:id.value,from,to,unknown:length.unknown};
  }
  function* each(box){for(let p=box.from;p<box.to;){const e=element(p,box.to);yield e;p=e.to}}
  function uint(e){let v=0;for(const b of bytes(e.from,e.to-e.from))v=v*256+b;return v}
  const str=e=>getText(bytes(e.from,e.to-e.from));
  const root={from:0,to:size};
  if(element(0,size).id!==0x1a45dfa3)throw Error("请选择有效的 MKV 文件。");
  let scale=1, duration=0;
  const tracks=new Map(), warnings=[];
  function readTracks(parent){
    for(const entry of each(parent)){
      if(entry.id!==0xae)continue;
      const a=new Map([...each(entry)].map(e=>[e.id,e]));
      if(!a.has(0x83)||uint(a.get(0x83))!==17)continue;
      const no=uint(a.get(0xd7)), codec=str(a.get(0x86));
      const lang=a.get(0x22b59d)||a.get(0x22b59c);
      if(!/^S_(?:TEXT\/(?:ASS|SSA|UTF8|WEBVTT)|ASS|SSA)$/.test(codec)||a.has(0x6d80)){
        const type=codec==="S_HDMV/PGS"?"PGS 图片":codec==="S_VOBSUB"?"VobSub 图片":a.has(0x6d80)?"压缩或加密":codec;
        warnings.push("轨道 "+no+" 是"+type+"字幕，请改选外挂文字字幕。");continue;
      }
      tracks.set(no,{number:no,codec,lang:lang?str(lang).split("-")[0]:"",name:a.has(0x536e)?str(a.get(0x536e)):"",delay:a.has(0x56aa)?uint(a.get(0x56aa))/1e6:0,cues:[]});
    }
  }
  function block(e,ts,d){
    const no=vint(e.from), t=tracks.get(no.value);
    if(!t)return;
    const from=e.from+no.n, h=bytes(from,3);
    if(h[2]&6)throw Error("此字幕使用了分组编码，请使用外挂字幕。");
    const rel=((h[0]<<8)|h[1])<<16>>16;
    const begin=Math.round((ts+rel)*scale-t.delay);
    const end=d===undefined?null:Math.round((ts+rel+d)*scale-t.delay);
    const ass=/ASS|SSA/.test(t.codec);
    let text=getText(bytes(from+3,e.to-from-3));
    if(ass)text=text.split(",").slice(8).join(",");
    const body=clean(text,ass);
    if(body)t.cues.push([Math.max(0,begin),end,body]);
    if(t.cues.length>15000)throw Error("字幕条目过多，请选择独立字幕文件。");
  }
  function cluster(parent){
    let ts=0;
    for(let p=parent.from;p<parent.to;){
      const e=element(p,parent.to);
      if(e.id===0x1f43b675)return p;
      if(e.id===0xe7)ts=uint(e);
      if(e.id===0xa3)block(e,ts);
      if(e.id===0xa0){
        let b,d;
        for(const child of each(e)){
          if(child.id===0xa1)b=child;
          if(child.id===0x9b)d=uint(child);
        }
        if(b)block(b,ts,d);
      }
      p=e.to;
    }
    return parent.to;
  }
  for(const segment of each(root)){
    if(segment.id!==0x18538067)continue;
    for(let p=segment.from;p<segment.to;){
      const e=element(p,segment.to);
      if(e.id===0x1549a966){
        for(const x of each(e)){
          if(x.id===0x2ad7b1)scale=uint(x)/1e6;
          if(x.id===0x4489){
            const view=bytes(x.from,x.to-x.from), dv=new DataView(view.buffer,view.byteOffset,view.byteLength);
            duration=view.length===4?dv.getFloat32(0):dv.getFloat64(0);
          }
        }
      }
      if(e.id===0x1654ae6b)readTracks(e);
      if(e.id===0x1f43b675){
        if(!tracks.size)break;
        p=cluster(e);
      }else p=e.to;
    }
    break;
  }
  return {tracks:[...tracks.values()],warnings,duration:duration*scale/1000};
}
function parseFile(name,size,read,progress){
  const ext=name.toLowerCase().split(".").pop();
  let result;
  if(ext==="mkv"||ext==="mks")result=matroska(size,read,progress);
  else if(["srt","vtt","ass","ssa"].includes(ext)){
    if(size>8000000)throw Error("字幕文件过大，请确认没有选错。");
    result={tracks:[textFile(read(0,size),ext==="ass"||ext==="ssa")],warnings:[]};
  }else throw Error("请选择 MKV 或 SRT、ASS、SSA、VTT 字幕。");
  result.tracks=result.tracks.map(finish).filter(Boolean);
  if(!result.tracks.length&&!result.warnings.length)result.warnings.push("没有找到可用的文字字幕，请另选外挂字幕。");
  return result;
}
if(typeof module!=="undefined")module.exports={parseFile};
else self.onmessage=e=>{
  const f=e.data, reader=new FileReaderSync();
  try{
    const result=parseFile(f.name,f.size,(a,b)=>reader.readAsArrayBuffer(f.slice(a,b)),progress=>postMessage({progress}));
    postMessage({result});
  }catch(err){postMessage({error:err.message||"读取失败，请尝试外挂字幕。"})}
};

