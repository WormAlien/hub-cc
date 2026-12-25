/* Рейтинг: выбор кандидатов принадлежит RankView. Здесь только представление и действия пользователя. */
(() => {
  'use strict';
  const api = '/__switch/api/rank';
  const фильтры = { model: '', query: '', filter: 'all' };
  const состояния = { stable:'Стабильно', unstable:'Перебои', down:'Сбой', limited:'Лимиты', unknown:'Нет данных', sparse:'Мало данных' };
  const доступ = { ready:'Есть доступ', empty:'Нет остатка', none:'Нет подключения', unknown:'Нужно проверить' };
  const условия = { unknown:'Условия неизвестны', open:'Регистрация открыта', closed:'Регистрация закрыта', invite:'По приглашению', paid:'Нужна оплата' };
  const источники = { local:'У меня', league:'Лига', catalog:'Каталог' };
  const порядок = { rank:'Рейтинг', label:'Провайдер', rate:'Успешность', success:'Ответы', members:'Установки', ttft:'До ответа', tps:'Токены/с', lastSuccess:'Последний успех' };
  let корень, данные, запрос, редактор = false, запись = false, направление = 1, сортировка = 'rank';
  const найти = селектор => корень.querySelector(селектор);
  const э = x => String(x ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const число = x => Number.isFinite(x) ? x.toLocaleString('ru-RU',{maximumFractionDigits:1}) : 'н/д';
  const дата = t => t ? new Date(t).toLocaleString('ru-RU',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}) : 'нет данных';
  const когда = t => t && Date.now()-t < 3600000 ? `${Math.max(0,Math.floor((Date.now()-t)/60000))} мин назад` : дата(t);
  const варианты = (словарь, выбор) => Object.entries(словарь).map(([k,v]) => `<option value="${э(k)}" ${k===выбор?'selected':''}>${э(v)}</option>`).join('');
  const модели = (список, пусто, выбор) => `<option value="">${пусто}</option>` + список.map(m => `<option ${m===выбор?'selected':''} value="${э(m)}">${э(m)}</option>`).join('');
  const пара = r => `data-provider="${э(r.provider)}" data-model="${э(r.model)}"`;
  const открыть = r => `<button type="button" class="pr-open" ${пара(r)} aria-label="Открыть ${э(r.label)}">Открыть ↗</button>`;
  const статус = r => `<span class="pr-${э(r.status)}">${э(состояния[r.status] || состояния.unknown)}</span>`;
  const скорость = r => r.ttft == null ? 'н/д' : `${число(r.ttft)} мс`;
  const доля = r => r.rate == null ? 'н/д' : `${число(r.rate)}%`;
  const каталог = () => данные.inventory.filter(x => !['local','custom'].includes(x.provider));
  const подтверждено = r => (данные.confirmed || []).some(x => x.provider===r.provider && x.model===r.model);
  const срез = (model='',query='',filter='all') => window.RankView.build(данные,{model,query,filter});

  const значки = new Map();
  let названия = [], скрытые = [];
  const {rated:естьРейтинг,measuredHere,modelListForCard}=window.RankView;

  function модель(p,primary=false) {
    const попытки=p.success+p.failure;
    const выборка=попытки?`${число(p.success)}/${число(попытки)}`:p.limit?'Лимиты':'Нет данных';
    const результат=попытки && p.rate!=null?доля(p):'';
    const источник=источники[p.source];
    const скоростьМодели=p.tps!=null?`${число(p.tps)} ток/с`:'';
    const hint=[p.model,источник,состояния[p.status],результат,выборка,скоростьМодели,'Сравнить'].filter(Boolean).join(' · ');
    return `<button type="button" class="pr-chip pr-model-line${primary?' pr-primary':''}" data-model="${э(p.model)}" title="${э(hint)}" aria-label="${э(hint)}">
      <span class="pr-line-title"><b>${э(p.model)}</b><strong>${результат}</strong></span>
      ${история(p)}
      <span class="pr-line-stats"><span>${источник} · ${выборка}</span><span>${скоростьМодели}</span></span>
    </button>`;
  }

  function история(r) {
    return `<span class="pr-history" role="group" aria-label="${э(r.model)}: доступность за 24 часа">${Array.from({length:24},(_,i)=>{
      const s=r.history?.[i] || 'unknown';
      const t=new Date(данные.generatedAt-(23-i)*3600000);
      const label=`${String(t.getHours()).padStart(2,'0')}:00 · ${s==='unknown'?'Нет данных':состояния[s] || состояния.unknown}`;
      return `<span class="pr-${э(s)}" role="img" title="${э(label)}" aria-label="${э(label)}"></span>`;
    }).join('')}</span>`;
  }

  function сводка(p) {
    const поле=(название,значение)=>`<div><dt>${название}</dt><dd>${значение}</dd></div>`;
    return `<dl class="pr-breakdown" aria-label="${э(p.model)} за выбранный период">
      ${поле('Успешно',число(p.success))}${поле('Сбои',число(p.failure))}${поле('Лимиты',число(p.limit))}
      ${Number.isFinite(p.ttft)?поле('Первый токен',скорость(p)):''}
    </dl>`;
  }

  function карточка(r,метка) {
    const icon=значки.get(r.provider) || r.label.slice(0,2);
    const {visible,more}=modelListForCard(r);
    const локально=measuredHere(r);
    const подпись=r.source==='catalog'?'Только в каталоге':локально?'У меня':состояния[r.status];
    const строка=метка || (r.lastSeen?когда(r.lastSeen):'');
    return `<article class="pr-row pr-${э(r.status)}" ${пара(r)}>
      <div class="pr-head"><span class="pr-icon" aria-hidden="true">${э(icon)}</span>
        <div><h3 title="${э(r.label)}">${э(r.label)}</h3><small title="${э(строка)}">${э(строка)}</small></div>
        <span class="pr-status" title="${r.source==='league'?'Статус первой модели':э(подпись)}">${э(подпись)}</span></div>
      ${visible.length?`<div class="pr-top">${visible.map((p,i)=>модель(p,i===0)).join('')}</div>`:''}
      ${visible.length===1?сводка(visible[0]):''}
      ${more.length?`<details class="pr-rest"><summary>${more.every(p=>p.source==='catalog')?'Без замеров':'Ещё'} (${more.length})</summary><div class="pr-models"></div></details>`:''}
      ${!r.pairs.length?'<small>Нет моделей в каталоге</small>':''}
      <div class="pr-actions">${открыть(r)}<button type="button" class="pr-more" aria-expanded="false" aria-label="Подробнее: ${э(r.label)}">Подробнее</button></div>
    </article>`;
  }

  function подробности(r) {
    const {mark:m,report:a,local:l} = r;
    const отметка = m ? `${typeof m.up==='boolean' ? (m.up?'Шлюз работает':'Шлюз недоступен') : условия[m.registration]}
      ${m.recommended?' · рекомендован':''} · ${дата(m.updatedAt)} ${m.expiresAt?'до '+дата(m.expiresAt):''}<br>${э(m.note)}` : 'Нет актуальной отметки';
    const публичный = каталог().find(x => x.provider===r.provider);
    return `<div class="pr-detail"><section><h4>${э(r.model || r.label)} · ${э(источники[r.source])}</h4>
      ${r.source==='catalog'?'':`<small>${э(доступ[r.access])}</small>`}
      ${r.lastSeen?`<p>Успехи: ${число(r.success)} · сбои: ${число(r.failure)} · лимиты: ${число(r.limit)}<br>До ответа: ${скорость(r)} · установок: ${число(r.members)}<br>Последний успех: ${дата(r.lastSuccess)}</p>`:''}
      ${l && r.source!=='local'?`<p>У меня: ${статус(l)} · ответы: ${число(l.success)} · лимиты: ${число(l.limit)}</p>`:''}</section>
      <section><h4>Владелец · ${m?.model?'модель':'провайдер'}</h4><p>${отметка}</p>
      <h4>Новые аккаунты за 7 дней</h4><p>${a?`Первый ответ: ${число(a.success)} (${дата(a.lastSuccess)}) · закрыто: ${число(a.closed)} · нужна оплата: ${число(a.paid)} · не получилось: ${число(a.failed)}`:'Недостаточно отчётов'}</p>
      ${публичный?`<button class="pr-report" ${пара(r)} ${данные.online?'':'disabled'}>Сообщить о регистрации</button>`:''}</section>
      </div>`;
  }

  function сетка(блок,строки,метки=new Map()) {
    const раскрыты = new Set([...блок.querySelectorAll('.pr-row:has(.pr-detail)')].map(x=>x.dataset.provider));
    const моделиОткрыты=new Set([...блок.querySelectorAll('.pr-rest[open]')].map(x=>x.closest('.pr-row').dataset.provider));
    блок.innerHTML=строки.map(r=>карточка(r,метки.get(r.provider))).join('');
    блок.querySelectorAll('.pr-more').forEach((b,i)=>{
      const rest=b.closest('.pr-row').querySelector('.pr-rest');
      if (rest) {
        rest.ontoggle=()=>{
          const box=rest.querySelector('.pr-models');
          if (!rest.open) box.replaceChildren();
          else box.innerHTML=modelListForCard(строки[i]).more.map(p=>модель(p)).join('');
        };
        rest.open=моделиОткрыты.has(строки[i].provider);
      }
      b.onclick=()=>{
        const card=b.closest('.pr-row'), detail=card.querySelector('.pr-detail');
        if (detail) detail.remove();
        else card.insertAdjacentHTML('beforeend',подробности(строки[i]));
        b.setAttribute('aria-expanded',String(!detail));
        b.textContent=detail?'Подробнее':'Свернуть';
      };
      if (раскрыты.has(строки[i].provider)) b.onclick();
    });
  }

  function сравнить(a,b) {
    const x=a[сортировка], y=b[сортировка];
    if (x==null || y==null) return Number(x==null)-Number(y==null);
    return направление * (typeof x==='string'?x.localeCompare(y,'ru'):x-y);
  }

  function список() {
    const q=фильтры.query.trim();
    фильтры.model=названия.find(m=>m===q) || названия.find(m=>m.toLowerCase()===q.toLowerCase()) || '';
    const query=фильтры.model?'':q;
    const слова=q.toLowerCase().split(/\s+/);
    const подсказки=q?названия.filter(m=>m!==фильтры.model && слова.every(s=>m.toLowerCase().includes(s))).slice(0,6):[];
    найти('.pr-suggest').innerHTML=подсказки.map(m=>`<button class="pr-chip" data-model="${э(m)}">${э(m)}</button>`).join('');
    const view=срез(фильтры.model,query,фильтры.filter);
    const {best,backup,connect}=данные.currentPairs
      ? window.RankView.build({...данные,pairs:данные.currentPairs,localPairs:данные.currentLocalPairs},{model:фильтры.model,query,filter:фильтры.filter})
      : view;
    const метки=new Map();
    for (const [r,label] of [[best,'Лучший сейчас'],[backup,'Резерв'],[connect,'Подключение']]) {
      if (r && view.rows.some(x=>x.provider===r.provider && x.model===r.model)) метки.set(r.provider,label);
    }
    const строки = view.rows.filter(естьРейтинг);
    const свои = view.rows.filter(measuredHere);
    скрытые = view.rows.filter(r=>!естьРейтинг(r) && !measuredHere(r));
    if (сортировка!=='rank') строки.sort(сравнить);
    else if (направление<0) строки.reverse();
    if (сортировка!=='rank') свои.sort(сравнить);
    else if (направление<0) свои.reverse();
    найти('.pr-direction').textContent = направление>0?'↑ По возрастанию':'↓ По убыванию';
    const период=найти('.pr-period').selectedOptions[0].textContent;
    найти('.pr-count').textContent = `${строки.length?'В рейтинге: '+строки.length:свои.length?'Мои результаты':'В рейтинге: 0'} · Успех за ${период}`;
    найти('.pr-alert').textContent=фильтры.model && строки.filter(r=>r.status==='down').length>=2 ? 'Сбой у нескольких провайдеров' : '';
    найти('.pr-empty').textContent=строки.length||свои.length?'':скрытые.length?'Пока мало данных для оценки.':'Совпадений нет. Измени поиск или фильтры.';
    найти('.pr-legend').hidden=!строки.length&&!свои.length;
    сетка(найти('.pr-cards'),строки,метки);
    найти('.pr-local-title').hidden=!строки.length||!свои.length;
    сетка(найти('.pr-local'),свои);
    const spoiler=найти('.pr-unrated');
    spoiler.hidden=!скрытые.length;
    spoiler.querySelector('summary').textContent=`Без рейтинга (${скрытые.length})`;
    if (spoiler.open) сетка(найти('.pr-other'),скрытые);
  }

  function показатьДанные() {
    const d=данные;
    названия=срез().models;
    найти('.pr-period').value=d.period;
    найти('.pr-info').textContent=`${d.online?'Лига':'Только мои данные'} · ${дата(d.generatedAt)}${d.error?' · '+d.error:''}`;
    найти('.pr-sharing').textContent=d.sharing?'Выключить отправку':'Настроить отправку';
    найти('.pr-sharing').disabled=false;
    найти('.pr-sent').textContent=d.sharing?`Отправка включена · последняя сводка: ${дата(d.lastSent)}`:'Отправка сводок выключена';
    найти('.pr-admin').hidden=!d.admin;
    список();
  }

  // Нативный диалог удерживает фокус и возвращает его на кнопку после закрытия.
  function форма(вид,заголовок,поля,действие) {
    const окно=найти('dialog');
    окно.innerHTML=`<form data-kind="${вид}"><h3 id="pr-title">${заголовок}</h3>${поля}
      <p role="alert"></p><div class="pr-flex"><button type="submit">${действие}</button><button type="button" class="pr-cancel">Отмена</button></div></form>`;
    окно.showModal();
    return окно.querySelector('form');
  }

  function согласие() {
    const пример=(данные.preview||[]).slice(0,1).map(({provider,model,at,success,failure,limit,ttft,tps})=>({provider,model,at,success,failure,limit,ttft,tps}));
    const rows=пример.length?пример:[{provider:'demo',model:'example',at:Math.floor(Date.now()/300000)*300000,success:4,failure:1,limit:0,ttft:310,tps:42}];
    форма('sharing','Отправлять сводки в Лигу?',`<p>Каждые 5 минут после согласия: публичные имена, время, счётчики и медианы. Без текстов, ключей, аккаунтов, адресов и баланса. Результаты видны от трёх установок. Отключение остановит отправку и очистит очередь.</p>
      <h4>Пример пакета ${пример.length?'':'(условные данные)'}</h4><pre>${э(JSON.stringify({rows},null,2))}</pre>`,'Включить отправку');
  }

  function отчёт(r) {
    const п=каталог().find(x=>x.provider===r.provider);
    const model=п.models.includes(r.model)?r.model:'';
    const можно=model && подтверждено(r);
    const f=форма('report','Удалось начать?',`<p>${э(п.label)} · ${э(model || 'весь провайдер')}. Добровольный отчёт в Лигу заменит предыдущий по провайдеру за 7 дней.</p>
      <label>Результат<select name="result" required><option value="">Выберите результат</option><option value="success" ${можно?'':'disabled'}>Получил первый ответ</option>
      <option value="closed">Регистрация закрыта</option><option value="paid">Нужна оплата</option><option value="failed">Не получилось</option></select></label>
      ${можно?'<label hidden><input type="checkbox" name="fresh"> Ответ получен с нового аккаунта</label>':'<p>Для первого ответа нужен локальный успех модели за 7 дней.</p>'}`,'Отправить отчёт');
    Object.assign(f.dataset,{provider:r.provider,model});
    f.onchange=()=>{
      const c=f.elements.fresh;
      if (c) c.required=!(c.parentElement.hidden=f.elements.result.value!=='success');
    };
  }

  function отметка() {
    if (!данные.admin) return сообщение('Для отметок нужны права владельца и связь с Лигой.');
    const список=каталог();
    if (!список.length) return сообщение('Публичный каталог пуст.');
    const f=форма('mark','Отметка владельца',`<label>Провайдер<select name="provider">${варианты(Object.fromEntries(список.map(p=>[p.provider,p.label])))}</select></label>
      <label>Модель<select name="model"></select></label><label>Регистрация<select name="registration">${варианты(условия)}</select></label>
      <label>Публичная заметка<textarea name="note" maxlength="240"></textarea></label><label>Действует до (местное время)<input name="expiresAt" type="datetime-local" required></label>
      <label><input type="checkbox" name="recommended"> Рекомендовать</label>`,'Сохранить отметку');
    const e=f.elements;
    function заполнить(смена) {
      const p=список.find(x=>x.provider===e.provider.value);
      if (смена) e.model.innerHTML=модели(p.models,'Весь провайдер',фильтры.model);
      const m=данные.marks.find(x=>x.provider===p.provider && x.model===e.model.value && x.expiresAt>Date.now());
      e.note.value=m?.note||'';
      e.registration.value=m?.registration||'unknown';
      e.recommended.checked=!!m?.recommended;
      const t=new Date(m?.expiresAt || Date.now()+86400000);
      e.expiresAt.value=new Date(+t-t.getTimezoneOffset()*60000).toISOString().slice(0,16);
    }
    e.provider.onchange=()=>заполнить(true);
    e.model.onchange=()=>заполнить(false);
    заполнить(true);
  }

  const сообщение = текст => { найти('.pr-live').textContent=текст; };
  async function обмен(путь,параметры) {
    const ответ=await fetch(api+путь,{cache:'no-store',...параметры});
    const d=await ответ.json().catch(()=>null);
    if (!ответ.ok || d?.ok!==true) throw Error(d?.error||'Не удалось получить данные рейтинга.');
    return d;
  }

  async function загрузить(итог='') {
    запрос?.abort();
    const текущий=запрос=new AbortController();
    сообщение('Обновляем рейтинг…');
    try {
      const d=await обмен('?period='+найти('.pr-period').value,{signal:текущий.signal});
      if (текущий!==запрос) return;
      данные=d;
      показатьДанные();
      сообщение(итог);
      if (редактор) { редактор=false; отметка(); }
    } catch (ошибка) {
      if (текущий!==запрос) return;
      if (данные) найти('.pr-period').value=данные.period;
      сообщение(`${итог} ${ошибка.message} ${данные?'Показан прошлый срез.':''} Нажмите «Обновить».`);
    } finally { if (текущий===запрос) запрос=null; }
  }

  async function отправить(вид,тело,f) {
    if (запись) return;
    запись=true;
    const кнопка=f?f.querySelector('[type=submit]'):найти('.pr-sharing');
    const статус=f?f.querySelector('[role=alert]'):найти('.pr-live');
    кнопка.disabled=true;
    статус.textContent='Сохраняем…';
    try {
      await обмен('/'+вид,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(тело)});
      if (f) найти('dialog').close();
      if (вид==='sharing') данные.sharing=тело.enabled;
      if (!корень.hidden) await загрузить(({sharing:тело.enabled?'Отправка включена':'Отправка выключена',mark:'Отметка сохранена',report:'Отчёт отправлен'})[вид]);
    } catch (ошибка) { статус.textContent=ошибка.message; }
    finally { запись=false; кнопка.disabled=false; }
  }

  function сохранить(event) {
    event.preventDefault();
    const f=event.target, e=f.elements;
    const {kind,provider,model}=f.dataset;
    if (kind==='sharing') return отправить(kind,{enabled:true},f);
    if (kind==='report') {
      const result=e.result.value;
      if (result==='success' && (!e.fresh?.checked || !подтверждено({provider,model}))) return;
      return отправить(kind,{provider,model,result},f);
    }
    if (kind!=='mark'||!данные.admin) return;
    const expiresAt=Date.parse(e.expiresAt.value);
    if (!(expiresAt>Date.now())) return f.querySelector('[role=alert]').textContent='Укажите будущую дату.';
    отправить(kind,{provider:e.provider.value,model:e.model.value,registration:e.registration.value,note:e.note.value.trim(),recommended:e.recommended.checked,expiresAt,updatedAt:Date.now()},f);
  }

  function каркас() {
    for (const nav of document.querySelectorAll('.nav-btn[data-tab]')) {
      значки.set(nav.dataset.tab,nav.querySelector('span')?.textContent.trim());
    }
    корень.innerHTML=`<header class="pr-flex"><h2>Рейтинг провайдеров</h2><button class="pr-refresh">Обновить</button></header>
      <div class="pr-live" role="status"></div>
      <div class="pr-search"><input type="search" class="pr-query" aria-label="Поиск по моделям и провайдерам" placeholder="Модель или провайдер" autocomplete="off" spellcheck="false">
      <button class="pr-toggle" aria-controls="pr-options" aria-expanded="false">Фильтры</button></div>
      <div class="pr-suggest pr-flex" aria-label="Подходящие модели"></div>
      <div id="pr-options" class="pr-flex" hidden>
        <label>Показать<select class="pr-filter">${варианты({all:'Все',ready:'Есть доступ',connect:'Можно подключить',issues:'Проблемы'})}</select></label>
        <label>Период<select class="pr-period">${варианты({'30m':'30 минут','24h':'24 часа','7d':'7 дней'})}</select></label>
        <label>Сортировка<select class="pr-sort">${варианты(порядок)}</select></label><button class="pr-direction">↑ По возрастанию</button><button class="pr-reset">Сбросить</button>
        <button class="pr-admin" hidden>Отметки владельца</button>
      </div>
      <div class="pr-alert" role="status"></div>
      <div class="pr-meta"><span class="pr-count" role="status"></span><div class="pr-legend" hidden>Аптайм за 24 ч<span class="pr-stable">Стабильно</span><span class="pr-unstable">Перебои</span><span class="pr-down">Сбой</span><span class="pr-unknown">Нет данных</span></div></div>
      <div class="pr-list"><section class="pr-cards" aria-label="Провайдеры с рейтингом"></section><p class="pr-empty"></p>
        <h3 class="pr-local-title" hidden>Мои результаты</h3><section class="pr-local" aria-label="Только локальные измерения"></section>
        <details class="pr-unrated" hidden><summary></summary><div class="pr-other"></div></details></div>
      <footer class="pr-flex"><span class="pr-info"></span><span class="pr-sent"></span><button class="pr-sharing" disabled>Настроить отправку</button></footer>
      <dialog aria-labelledby="pr-title"></dialog>`;
    найти('.pr-unrated').ontoggle=e=>{
      if (e.target.open) сетка(найти('.pr-other'),скрытые);
      else найти('.pr-other').replaceChildren();
    };
    найти('.pr-toggle').onclick=e=>{
      const options=найти('#pr-options');
      options.hidden=!options.hidden;
      e.currentTarget.setAttribute('aria-expanded',String(!options.hidden));
    };
    найти('.pr-refresh').onclick=()=>загрузить();
    найти('.pr-period').onchange=()=>загрузить();
    найти('.pr-query').oninput=e=>{ фильтры.query=e.target.value; if (данные) список(); };
    найти('.pr-filter').onchange=e=>{ фильтры.filter=e.target.value; if (данные) список(); };
    найти('.pr-sort').onchange=e=>{
      сортировка=e.target.value;
      направление=['rank','label','ttft'].includes(сортировка)?1:-1;
      if (данные) список();
    };
    найти('dialog').onsubmit=сохранить;
    найти('dialog').oncancel=e=>{ if (запись) e.preventDefault(); };
    корень.onclick=e=>{
      const b=e.target.closest('button');
      if (!b || !данные || запись) return;
      if (b.matches('.pr-direction')) { направление*=-1; список(); }
      if (b.matches('.pr-open')) window.rankOpenProvider(b.dataset.provider,b.dataset.model);
      if (b.matches('.pr-chip,.pr-reset')) {
        фильтры.query=найти('.pr-query').value=b.dataset.model||'';
        if (b.matches('.pr-reset')) {
          фильтры.filter=найти('.pr-filter').value='all';
          сортировка=найти('.pr-sort').value='rank'; направление=1;
          найти('.pr-period').value='30m';
          if (данные.period!=='30m') загрузить();
        }
        список();
        найти('.pr-query').focus();
      }
      if (b.matches('.pr-sharing')) данные.sharing?отправить('sharing',{enabled:false}):согласие();
      if (b.matches('.pr-report')) отчёт(b.dataset);
      if (b.matches('.pr-admin')) отметка();
      if (b.matches('.pr-cancel')) найти('dialog').close();
    };
  }

  let таймер;
  function автообновить() {
    if (!корень || корень.hidden || document.hidden || запись || запрос || найти('dialog').open || найти('.pr-list').contains(document.activeElement)) return;
    загрузить();
  }
  document.addEventListener('visibilitychange', автообновить);
  function show() {
    const узел=document.getElementById('provider-rank');
    if (!узел) return;
    if (корень!==узел) { корень=узел; каркас(); }
    корень.hidden=false;
    таймер ||= setInterval(автообновить, 60000);
    if (!найти('dialog').open) return загрузить();
  }
  function hide() {
    clearInterval(таймер); таймер=null;
    редактор=false;
    запрос?.abort(); запрос=null;
    if (корень) { найти('dialog').close(); корень.hidden=true; }
  }
  function showAdmin() { редактор=true; return show(); }
  window.ProviderRank={show,hide,showAdmin};
})();
