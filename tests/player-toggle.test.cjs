const test=require('node:test');
const assert=require('node:assert/strict');
const api=require('../extension/src/content/player-toggle.js');
const run=function testToggle(api,assert){
  function el(){
    return {children:[],parentNode:null,attrs:{},listeners:{},className:'',title:'',
      get firstChild(){return this.children[0]||null;},
      querySelector(s){return s==='.ytp-right-controls'?this.controls||null:null;},
      setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k]??null;},
      addEventListener(k,fn){this.listeners[k]=fn;},removeEventListener(k,fn){if(this.listeners[k]===fn)delete this.listeners[k];},
      appendChild(c){return this.insertBefore(c,null);},
      insertBefore(c,b){if(c.parentNode)c.parentNode.removeChild(c);const i=b?this.children.indexOf(b):this.children.length;this.children.splice(i,0,c);c.parentNode=this;return c;},
      removeChild(c){this.children.splice(this.children.indexOf(c),1);c.parentNode=null;return c;}
    };
  }
  let checks=0;
  const check=(x,m)=>{assert(x,m);checks++;};
  const doc={createElement:el},player=el(),right=el(),native=el(),newPlayer=el();
  player.controls=right;player.appendChild(right);right.appendChild(native);
  let toggled=[];
  const t=api.createPlayerToggle({document:doc,onToggle:value=>{toggled.push(value);t.sync(value);}});
  t.mount(player,true);const btn=right.firstChild;
  check(btn!==native&&btn.textContent==='弾幕'&&btn.getAttribute('aria-pressed')==='true','native control, active');
  let prevented=0,stopped=0;const event={preventDefault(){prevented++;},stopPropagation(){stopped++;}};
  btn.listeners.click(event);
  check(toggled.join()==='false'&&btn.getAttribute('aria-pressed')==='false'&&prevented===1&&stopped===1,'click off, no playback click');
  btn.listeners.click(event);
  check(toggled.join()==='false,true'&&btn.getAttribute('aria-pressed')==='true','click on');
  t.sync(false);
  check(btn.getAttribute('aria-pressed')==='false'&&btn.title.includes('表示する'),'external storage sync');
  t.mount(player,false);
  check(right.children.length===2&&right.firstChild===btn,'idempotent mount');
  btn.listeners.keydown({...event,key:'Enter'});
  check(stopped===3,'keyboard event isolated');
  t.mount(newPlayer,false);
  check(newPlayer.firstChild===btn&&right.children.length===1&&btn.className.includes('fallback'),'fallback and remount');
  const newRight=el();newPlayer.controls=newRight;newPlayer.appendChild(newRight);t.mount(newPlayer,false);
  check(newRight.firstChild===btn&&!btn.className.includes('fallback'),'native controls become available');
  newRight.removeChild(btn);t.mount(newPlayer,true);
  check(newRight.firstChild===btn&&btn.getAttribute('aria-pressed')==='true','YouTube control rebuild');
  t.mount(null,true);
  check(!btn.parentNode&&Object.keys(btn.listeners).length===0,'cleanup');
  t.mount(player,false);
  check(right.firstChild!==native&&right.firstChild!==btn&&right.firstChild.getAttribute('aria-pressed')==='false','new page remount');
  t.remove();
  check(right.children.length===1,'destroy removes button');
  return checks;
};
test('Native player toggle, synchronization, remount, keyboard and cleanup',()=>assert.equal(run(api,assert.ok),12));
