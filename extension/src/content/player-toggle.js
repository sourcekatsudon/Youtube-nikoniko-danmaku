// Native YouTube control bar toggle; independent of the hidden overlay.
(function(root){
const api=(function buildPlayerToggleAPI(){
  'use strict';
  function createPlayerToggle({document:doc,onToggle}){
    let button=null, enabled=true;
    const stop=e=>e.stopPropagation();
    function click(e){e.preventDefault();e.stopPropagation();onToggle(!enabled);}
    function key(e){if(e.key===' '||e.key==='Enter'||e.key==='Spacebar')e.stopPropagation();}
    function create(){
      const el=doc.createElement('button');
      el.type='button';
      el.textContent='弾幕';
      el.addEventListener('click',click);
      el.addEventListener('pointerdown',stop);
      el.addEventListener('dblclick',stop);
      el.addEventListener('keydown',key);
      el.addEventListener('keyup',key);
      return el;
    }
    function sync(value){
      enabled=Boolean(value);
      if(!button)return;
      const pressed=String(enabled);
      const label=enabled?'弾幕コメントを非表示にする':'弾幕コメントを表示する';
      if(button.getAttribute('aria-pressed')!==pressed)button.setAttribute('aria-pressed',pressed);
      if(button.getAttribute('aria-label')!==label)button.setAttribute('aria-label',label);
      if(button.title!==label)button.title=label;
    }
    function remove(){
      if(!button)return;
      if(button.parentNode)button.parentNode.removeChild(button);
      button.removeEventListener('click',click);
      button.removeEventListener('pointerdown',stop);
      button.removeEventListener('dblclick',stop);
      button.removeEventListener('keydown',key);
      button.removeEventListener('keyup',key);
      button=null;
    }
    function mount(player,value){
      if(!player){remove();return;}
      const controls=player.querySelector('.ytp-right-controls');
      const parent=controls||player;
      if(!button)button=create();
      const cls=controls?'ytp-button ytd-danmaku-toggle':'ytd-danmaku-toggle ytd-danmaku-toggle-fallback';
      if(button.className!==cls)button.className=cls;
      if(button.parentNode!==parent){
        if(controls)parent.insertBefore(button,parent.firstChild||null);
        else parent.appendChild(button);
      }
      sync(value);
    }
    return {mount,sync,remove};
  }
  return {createPlayerToggle};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=api;
root.YTDanmaku=root.YTDanmaku||{};root.YTDanmaku.PlayerToggle=api;
})(typeof globalThis!=='undefined'?globalThis:window);
