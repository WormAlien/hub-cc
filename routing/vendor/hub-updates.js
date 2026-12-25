(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const popup = el('hub-update-notice'), badge = el('dash-update-badge'), button = el('dash-update-btn');
  const hint = el('dash-update-hint'), gitHint = hint.textContent;
  const dot = el('hub-update-dot');
  const dismissed = 'hub-update-dismissed-v1';
  const interval = 30 * 60000;
  // Most tabs still use the legacy 980px mobile layout. Scale only the notice
  // when the browser shrinks that layout to the phone display.
  function resizeNotice() {
    const ratio = screen.width > 0 && screen.width < 700 ? innerWidth / screen.width : 1;
    const zoom=String(Math.max(1,Math.min(2.7,ratio)));
    popup.style.zoom=zoom;
    el('dash-update-card').style.zoom=zoom;
  }
  window.addEventListener('resize',resizeNotice);
  resizeNotice();
  let busy = 0, revision = '', pending, timer, lastCheck = 0, generation = 0;
  function close(remember = false) {
    clearTimeout(timer);
    popup.hidden = true;
    if (remember) try { localStorage.setItem(dismissed,revision); } catch {}
  }
  function autoClose() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!popup.matches(':hover,:focus-within')) close();
    },12000);
  }
  popup.addEventListener('pointerleave',autoClose);
  popup.addEventListener('focusout',autoClose);
  popup.addEventListener('keydown',e=>{ if(e.key==='Escape') close(true); });
  el('hub-update-close').onclick=()=>close(true);
  el('hub-update-open').onclick=()=>{
    close(true);
    showTab('settings');
    requestAnimationFrame(()=>{
      const card = el('dash-update-card');
      card.focus({preventScroll:true});
      card.scrollIntoView({block:'center',behavior:'instant'});
    });
  };
  window.addEventListener('storage',e=>{ if(e.key===dismissed && e.newValue===revision) close(); });
  function render(d,manual) {
    const archive = d.method==='http';
    button.hidden=archive;
    button.disabled=archive || d.upToDate || !!d.diverged;
    hint.textContent=archive ? 'Установка без Git. Для обновления запусти node hub.js update в папке хаба.' : gitHint;
    dot.hidden=d.upToDate;
    badge.className='text-xs font-medium '+(d.upToDate?'text-emerald':'text-amber');
    if (d.upToDate) {
      close(); revision='';
      badge.textContent=`Актуальная версия · ${d.local}`;
      return;
    }
    const info = d.diverged ? 'Ветки разошлись. Проверь локальные изменения.' : archive ? 'Новая версия' : `Новых коммитов: ${d.behind}`;
    badge.textContent=`${info} · ${d.local} → ${d.remote}`;
    const next=d.revision || d.remote;
    if (next===revision) return;
    close(); revision=next;
    if (manual || document.hidden || document.querySelector('[data-tab-content="settings"].active')) return;
    try { if (localStorage.getItem(dismissed)===revision) return; } catch {}
    resizeNotice();
    popup.hidden=false;
    popup.querySelector('.update-body').textContent=badge.textContent;
    autoClose();
  }
  function check(manual=false) {
    if (busy || (!manual && (document.hidden || Date.now()-lastCheck<interval))) return;
    if (pending) return pending;
    lastCheck=Date.now();
    const id=generation;
    if (manual) { badge.textContent='Проверяю…'; button.disabled=true; }
    pending=fetch('/__switch/api/dashboard/update-check'+(manual?'?force=1':''),{cache:'no-store'})
      .then(async r=>{
        const d=await r.json();
        if (!r.ok || typeof d.upToDate!=='boolean' || !d.local || !d.remote) throw Error();
        if (generation===id) render(d,manual);
      }).catch(()=>{
        if (generation!==id) return;
        if (manual || !revision) {
          badge.textContent='Не удалось проверить версию. Повтори позже.';
          badge.className='text-xs text-muted';
        }
      }).finally(()=>{ if (generation===id) pending=null; });
    return pending;
  }
  window.HubUpdates={check,pause(){busy++; generation++; pending=null;close();},
    resume(){busy=Math.max(0,busy-1);}, installed(){close();dot.hidden=true;revision='';lastCheck=Date.now();}};
  setTimeout(()=>check(),5000);
  setInterval(()=>check(),60000);
  document.addEventListener('visibilitychange',()=>{ if (!document.hidden) check(); });
})();
