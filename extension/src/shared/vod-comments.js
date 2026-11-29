// Same-origin YouTube video comments and deterministic danmaku scheduling.
(function(root){
const createYouTubeVodAPI=function makeVodAPI() {
  'use strict';
  const LIMIT=500;
  function normalize(value) {
    if(typeof value!=='string')return '';
    return Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim()).slice(0,160).join('');
  }
  function timestamp(text) {
    const m=String(text).match(/(?:^|[^\d:])(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(?![\d:])/);
    if(!m||m[1]&&Number(m[2])>=60)return null;
    return Number(m[1]||0)*3600+Number(m[2])*60+Number(m[3]);
  }
  function hash(s) {
    let h=2166136261;
    for(let i=0;i<s.length;i++) h=Math.imul(h^s.charCodeAt(i),16777619);
    return h>>>0;
  }
  function walk(root,visit) {
    const stack=[root];let n=0;
    while(stack.length&&n++<180000){
      const v=stack.pop();
      if(!v||typeof v!=='object')continue;
      if(visit(v)===false)continue;
      const a=Object.values(v);
      for(let i=a.length-1;i>=0;i--) if(a[i]&&typeof a[i]==='object')stack.push(a[i]);
    }
  }
  function textOf(v){
    if(typeof v==='string')return v;
    if(!v||typeof v!=='object')return '';
    if(typeof v.content==='string')return v.content;
    if(typeof v.simpleText==='string')return v.simpleText;
    if(Array.isArray(v.runs))return v.runs.map(x=>x.text||x.emoji?.shortcuts?.[0]||'').join('');
    return '';
  }
  function commentsFromJSON(root){
    const result=[];
    walk(root,v=>{
      if(v.commentEntityPayload){
        const p=v.commentEntityPayload.properties||{};
        const text=normalize(textOf(p.content));
        if(text)result.push({text,id:p.commentId||v.commentEntityPayload.key||null});
      }
      if(v.commentRenderer){
        const r=v.commentRenderer,text=normalize(textOf(r.contentText));
        if(text)result.push({text,id:r.commentId||null});
      }
    });
    return result;
  }
  function continuation(root){
    const sections=[];
    walk(root,v=>{
      for(const key of ['itemSectionRenderer','appendContinuationItemsAction','reloadContinuationItemsCommand']){
        const s=v[key];
        if(!s||typeof s!=='object')continue;
        const label=String(s.targetId||s.sectionIdentifier||'');
        if(/comment(?:s|-item)?-section|comment-item-section/.test(label))sections.push(s);
        else if(key!=='itemSectionRenderer'&&!label&&Array.isArray(s.continuationItems)&&s.continuationItems.some(x=>x.commentThreadRenderer||x.commentViewModel||x.commentsHeaderRenderer))sections.push(s);
      }
    });
    for(const section of sections){
      let token=null;
      walk(section,v=>{
        if(token||v.commentRepliesRenderer||v.commentThreadRenderer||v.commentViewModel||v.commentsHeaderRenderer)return false;
        const c=v.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if(typeof c==='string'&&c.length>0&&c.length<20000){token=c;return false;}
      });
      if(token)return token;
    }
    return null;
  }
  function jsonAt(source,at){
    let start=at;
    while(start<source.length&&/\s/.test(source[start]))start++;
    if(source[start]!=='{')return null;
    let depth=0,quoted=false,escaped=false;
    for(let i=start;i<source.length;i++){
      const c=source[i];
      if(quoted){
        if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;
      }else if(c==='"')quoted=true;else if(c==='{')depth++;else if(c==='}'&&--depth===0){
        try{return JSON.parse(source.slice(start,i+1));}catch{return null;}
      }
    }
    return null;
  }
  function watchData(html){
    const m=/(?:\bytInitialData\b|window\["ytInitialData"\])\s*=\s*/g;
    let match,initial=null;
    while((match=m.exec(html))){initial=jsonAt(html,m.lastIndex);if(initial)break;}
    const c=/\bytcfg\.set\s*\(\s*/g;
    let config={};
    while((match=c.exec(html))){const x=jsonAt(html,c.lastIndex);if(x)Object.assign(config,x);}
    const client=config.INNERTUBE_CONTEXT?.client||{};
    const version=client.clientVersion||config.INNERTUBE_CLIENT_VERSION;
    const key=typeof config.INNERTUBE_API_KEY==='string'&&/^[A-Za-z0-9_-]{10,100}$/.test(config.INNERTUBE_API_KEY)?config.INNERTUBE_API_KEY:'';
    const context=typeof version==='string'&&/^[\d.]{3,40}$/.test(version)?{client:{clientName:'WEB',clientVersion:version,hl:typeof client.hl==='string'?client.hl:'ja',gl:typeof client.gl==='string'?client.gl:'JP'}}:null;
    return {initial,context,key};
  }
  function createPool(){
    const rows=new Map();
    return {
      add(entries){
        for(const item of entries){
          if(rows.size>=LIMIT)break;
          const text=normalize(item?.text);
          if(text&&!rows.has(text))rows.set(text,{text,at:timestamp(text)});
        }
      },
      get size(){return rows.size;},
      values(){return [...rows.values()];}
    };
  }
  function createSchedule(){
    let last=null,lastWall=null,lastSlot=null,lastStep=null;
    const sent=new Set();
    let cachedInput=null,cachedId=null,ordered=[];
    function reset(){last=null;lastWall=null;lastSlot=null;lastStep=null;sent.clear();}
    function tick({videoId,time,duration,wall,rate=1,density=60,rows,budget=8}){
      if(!Number.isFinite(time)||!Number.isFinite(duration)||duration<=0)return {items:[],reset:false};
      const jump=last!==null&&(time<last-0.25||time-last>Math.max(2.5,(wall-lastWall)/1000*Math.max(1,rate)+1.5));
      if(jump)reset();
      const previous=last===null?time-0.85:last;
      last=time;lastWall=wall;
      const items=[];
      const cap=Math.max(0,Math.min(8,Math.floor(budget)));
      if(!cap)return {items,reset:jump};
      const anchored=rows.filter(r=>r.at!==null&&r.at<=duration&&r.at>previous-0.04&&r.at<=time+0.08&&!sent.has(r.text)).sort((a,b)=>a.at-b.at);
      for(const r of anchored.slice(0,cap)){items.push(r);sent.add(r.text);}
      if(cachedInput!==rows||cachedId!==videoId){
        cachedInput=rows;cachedId=videoId;
        ordered=rows.map(r=>({r,h:hash(videoId+'\u0000'+r.text)})).sort((a,b)=>a.h-b.h||a.r.text.localeCompare(b.r.text)).map(x=>x.r);
      }
      const plain=ordered.filter(r=>r.at===null||r.at>duration);
      const step=Math.max(0.12,8/Math.max(5,density));
      const slot=Math.floor(time/step);
      if(lastStep!==step){lastSlot=slot-1;lastStep=step;}
      if(lastSlot===null)lastSlot=slot-1;
      if(plain.length){
        for(let i=Math.max(lastSlot+1,slot-5);i<=slot&&items.length<cap;i++){
          const index=((i%plain.length)+plain.length)%plain.length;
          items.push(plain[index]);
        }
      }
      lastSlot=slot;
      return {items,reset:jump};
    }
    return {tick,reset};
  }
  function readDOM(doc){
    if(!doc||typeof doc.querySelectorAll!=='function')return [];
    const result=[];
    for(const el of doc.querySelectorAll('ytd-comments ytd-comment-view-model #content-text, ytd-comments ytd-comment-renderer #content-text, ytd-comments yt-comment-view-model #content-text')){
      const text=normalize(el.textContent);
      if(text)result.push({text});
      if(result.length>=LIMIT)break;
    }
    return result;
  }
  function createSource({window:win,document:doc}){
    let id=null,pool=createPool(),schedule=createSchedule(),abort=null,started=false,lastScan=-Infinity,cachedRows=[],mode=false;
    function reset(){
      if(abort)abort.abort();
      id=null;pool=createPool();schedule.reset();abort=null;started=false;lastScan=-Infinity;cachedRows=[];mode=false;
    }
    function add(rows){const n=pool.size;pool.add(rows);if(n!==pool.size)cachedRows=pool.values();}
    async function load(videoId,controller,localPool){
      const origin=win.location.origin;
      if(!['https://www.youtube.com','https://youtube.com'].includes(origin)||!/^[A-Za-z0-9_-]{11}$/.test(videoId))return;
      async function request(path,init){
        if(controller.signal.aborted)throw Error('aborted');
        if(!/^\/(?:watch\?v=[A-Za-z0-9_-]{11}|youtubei\/v1\/next\?prettyPrint=false(?:&key=[A-Za-z0-9_-]+)?)$/.test(path))throw Error('disallowed endpoint');
        const timer=win.setTimeout(()=>controller.abort(),15000);
        try{
          const response=await win.fetch(origin+path,{...init,credentials:'same-origin',redirect:'error',signal:controller.signal});
          if(!response.ok)throw Error('YouTube HTTP '+response.status);
          return init?.method==='POST'?await response.json():await response.text();
        }finally{win.clearTimeout(timer);}
      }
      const accept=rows=>{if(!controller.signal.aborted&&id===videoId&&pool===localPool)add(rows);};
      const html=await request('/watch?v='+videoId);
      const data=watchData(html);
      if(!data.initial)return;
      accept(commentsFromJSON(data.initial));
      let token=continuation(data.initial);
      if(!data.context)return;
      const seen=new Set();
      for(let page=0;page<15&&token&&!seen.has(token)&&pool===localPool&&pool.size<LIMIT&&!controller.signal.aborted;page++){
        seen.add(token);
        const response=await request('/youtubei/v1/next?prettyPrint=false'+(data.key?'&key='+data.key:''),{
          method:'POST',
          headers:{'Content-Type':'application/json','X-Youtube-Client-Name':'1','X-Youtube-Client-Version':data.context.client.clientVersion},
          body:JSON.stringify({context:data.context,continuation:token})
        });
        accept(commentsFromJSON(response));
        token=continuation(response);
        if(token&&page<14)await new Promise(resolve=>win.setTimeout(resolve,550));
      }
    }
    function poll({videoId,video,player,enabled,live,wall,density,budget}){
      if(videoId!==id){reset();id=videoId;}
      const ad=!!(player?.classList?.contains('ad-showing')||player?.classList?.contains('ad-interrupting'));
      const flexy=doc?.querySelector?.('ytd-watch-flexy[video-id]');
      const wrong=flexy?.getAttribute?.('video-id')&&flexy.getAttribute('video-id')!==videoId;
      const active=!!(videoId&&video&&enabled&&!live&&!ad&&!wrong&&!doc?.hidden&&Number.isFinite(video.duration)&&video.duration>0);
      if(!active){
        const changed=mode;mode=false;schedule.reset();
        return {items:[],reset:changed,active:false,count:pool.size};
      }
      mode=true;
      if(wall-lastScan>=1000){lastScan=wall;add(readDOM(doc));}
      if(!started&&win?.fetch&&win?.AbortController&&win?.location){
        started=true;abort=new win.AbortController();load(videoId,abort,pool).catch(()=>{});
      }
      if(video.seeking){schedule.reset();return {items:[],reset:true,active:true,count:pool.size};}
      if(video.paused)return {items:[],reset:false,active:true,count:pool.size};
      const result=schedule.tick({videoId,time:video.currentTime,duration:video.duration,wall,rate:video.playbackRate,density,rows:cachedRows,budget});
      return {...result,active:true,count:pool.size};
    }
    return {poll,reset};
  }
  return {normalize,timestamp,commentsFromJSON,continuation,watchData,createPool,createSchedule,readDOM,createSource};
};
const api=createYouTubeVodAPI(); if(typeof module!=='undefined'&&module.exports)module.exports=api; root.YTDanmaku=root.YTDanmaku||{}; root.YTDanmaku.Vod=api;
})(typeof globalThis!=='undefined'?globalThis:window);
