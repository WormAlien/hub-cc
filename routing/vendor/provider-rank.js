/* Рейтинг: выбор кандидатов принадлежит RankView. Здесь только представление и действия пользователя. */
(() => {
  'use strict';
  const api = '/__switch/api/rank';
  const фильтры = { model: '', query: '', filter: 'all' };
  const состояния = { stable:'✓ Стабильно', unstable:'! С перебоями', down:'× Сбой', limited:'◷ Лимиты', unknown:'? Нет свежих данных', sparse:'· Мало данных' };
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
  const открыть = r => `<button type="button" class="pr-open" ${пара(r)}>${r.access==='ready'?'Открыть модель':'К провайдеру'} ↗</button>`;
  const статус = r => `<span class="pr-${э(r.status)}">${э(состояния[r.status] || состояния.unknown)}</span>`;
  const скорость = r => r.ttft == null ? 'н/д' : `${число(r.ttft)} мс`;
  const доля = r => r.rate == null ? 'н/д' : `${число(r.rate)}%`;
  const каталог = () => данные.inventory.filter(x => !['local','custom'].includes(x.provider));
  const подтверждено = r => (данные.confirmed || []).some(x => x.provider===r.provider && x.model===r.model);
  const срез = (model='',query='',filter='all') => window.RankView.build(данные,{model,query,filter});

  function карточка(заголовок,r,причина,новый=false) {
    const шапка = `<h3>${заголовок}</h3>`;
    if (!r) return `<article>${шапка}<p>${причина}</p></article>`;
    const факт = новый ? `${э(условия[r.mark?.registration])} · первых ответов: ${число(r.report?.success)}` : `${статус(r)} · ${э(доступ[r.access])}`;
    return `<article>${шапка}<strong>${э(r.label)}</strong><code>${э(r.model)}</code>
      <div>${факт}</div><p>${доля(r)} · ${число(r.tps)} ток/с · ${скорость(r)}<br>${число(r.members)} уст. · ${когда(новый?r.report?.lastSuccess:r.lastSuccess)}</p>${открыть(r)}</article>`;
  }

  function подробности(r) {
    const {mark:m,report:a,local:l} = r;
    const отметка = m ? `${typeof m.up==='boolean' ? (m.up?'Шлюз работает':'Шлюз недоступен') : условия[m.registration]}
      ${m.recommended?' · рекомендован':''} · ${дата(m.updatedAt)} ${m.expiresAt?'до '+дата(m.expiresAt):''}<br>${э(m.note)}` : 'Нет актуальной отметки';
    const история = (r.history||[]).map((s,i) => {
      const подпись = `${i===23?'Текущий час':`${23-i} ч назад`}: ${s==='unknown'?'нет данных':состояния[s]}`;
      return `<span class="pr-${э(s)}" role="img" title="${э(подпись)}" aria-label="${э(подпись)}">${({stable:'✓',unstable:'!',down:'×'}[s]||'·')}</span>`;
    }).join('');
    const публичный = каталог().find(x => x.provider===r.provider);
    return `<div class="pr-detail"><section><h4>Ответы за период</h4>
      <p>Успехи: ${число(r.success)} · сбои: ${число(r.failure)} · лимиты: ${число(r.limit)} · ${число(r.tps)} ток/с</p>
      ${l?`<p>У меня: ${статус(l)} · ответы: ${число(l.success)} · лимиты: ${число(l.limit)} · последний успех: ${дата(l.lastSuccess)}</p>`:''}
      <h4>По часам за сутки</h4><div class="pr-history">${история || 'Истории пока нет'}</div>
      <p>✓ стабильно · ! перебои · × сбой · точка: нет данных</p>${открыть(r)}</section>
      <section><h4>Владелец · ${m?.model?'модель':'провайдер'}</h4><p>${отметка}</p>
      <h4>Новые аккаунты за 7 дней</h4><p>${a?`Первый ответ: ${число(a.success)} (${дата(a.lastSuccess)}) · закрыто: ${число(a.closed)} · нужна оплата: ${число(a.paid)} · не получилось: ${число(a.failed)}`:'Недостаточно отчётов'}</p>
      ${публичный?`<button class="pr-report" ${пара(r)} ${данные.online?'':'disabled'}>Сообщить о регистрации</button>`:''}</section>
      <section class="pr-wide"><h4>Модели провайдера</h4><div class="pr-flex">${r.pairs.map(p => `<button class="pr-chip" data-model="${э(p.model)}">${э(p.model)} · ${p.lastSuccess?'подтверждена':p.source==='catalog'?'заявлена':'без успехов'} · ${статус(p)}</button>`).join('')}</div></section></div>`;
  }

  function строка(r) {
    const неоднородно = !фильтры.model && new Set(r.pairs.filter(x=>!['unknown','sparse'].includes(x.status)).map(x=>x.status)).size>1;
    const попытки = (r.success||0)+(r.failure||0);
    const поле = (имя,значение) => `<span><small>${имя}</small>${значение}</span>`;
    return `<details class="pr-row" ${пара(r)}><summary><span><b>${э(r.label)}</b><code>${э(r.model)}</code></span>
      <span>${статус(r)}<code>${э(источники[r.source])}${неоднородно?' · часть моделей со сбоями':''}</code></span>
      ${поле('Ответы',попытки?`${число(r.success)} / ${число(попытки)} · ${доля(r)}`:'н/д')}
      ${поле('Установки',число(r.members))}${поле('До ответа',скорость(r))}${поле('Успех',когда(r.lastSuccess))}${поле('Мой доступ',э(доступ[r.access]))}</summary></details>`;
  }

  function сравнить(a,b) {
    const x=a[сортировка], y=b[сортировка];
    if (x==null || y==null) return Number(x==null)-Number(y==null);
    return направление * (typeof x==='string'?x.localeCompare(y,'ru'):x-y);
  }

  function список() {
    const строки = [...срез(фильтры.model,фильтры.query,фильтры.filter).rows];
    if (сортировка!=='rank') строки.sort(сравнить);
    else if (направление<0) строки.reverse();
    найти('.pr-direction').textContent = направление>0?'↑ По возрастанию':'↓ По убыванию';
    найти('.pr-count').textContent = `Провайдеров: ${строки.length}`;
    const блок = найти('.pr-list');
    const раскрыты = new Set([...блок.querySelectorAll('details[open]')].map(x=>x.dataset.provider));
    блок.innerHTML = строки.map(строка).join('') || '<p>Нет данных по этому выбору. Попробуйте другую модель или сбросьте фильтры.</p>';
    блок.querySelectorAll('details').forEach((узел,i) => {
      узел.ontoggle = () => {
        if (узел.open && узел.childElementCount===1) узел.insertAdjacentHTML('beforeend',подробности(строки[i]));
      };
      узел.open = раскрыты.has(строки[i].provider);
    });
  }

  function рекомендации() {
    const {best,backup,connect,rows} = данные.currentPairs
      ? window.RankView.build({...данные,pairs:данные.currentPairs,localPairs:данные.currentLocalPairs},{model:фильтры.model})
      : срез(фильтры.model);
    const сбой = фильтры.model && rows.filter(r=>r.status==='down').length>=2;
    const замена = сбой && best;
    найти('.pr-alert').innerHTML = сбой ? `Сбой у нескольких провайдеров. ${замена?`Доступно: ${э(замена.label)} · ${э(замена.model)} ${открыть(замена)}`:'Подтверждённой замены пока нет.'}` : '';
    найти('.pr-cards').innerHTML = карточка('Работать сейчас',best,'Нет стабильного варианта с подтверждённым доступом.') +
      карточка('Запасной вариант',backup,'Второй доступный провайдер пока не подтверждён.') +
      карточка('Где открыть аккаунт',connect,'Нужны свежие ответы, условия приёма и три подтверждения новых пользователей.',true);
    список();
  }

  function показатьДанные() {
    const d=данные;
    const все=срез();
    if (!все.models.includes(фильтры.model)) фильтры.model='';
    найти('.pr-model').innerHTML=модели(все.models,'Все модели',фильтры.model);
    найти('.pr-period').value=d.period;
    найти('.pr-info').textContent=`${d.online?'Лига и мои данные':'Лига недоступна. Только мои данные'} · ${дата(d.generatedAt)}. ${d.error||''}`;
    найти('.pr-sharing').textContent=d.sharing?'Выключить отправку':'Настроить отправку';
    найти('.pr-sharing').disabled=false;
    найти('.pr-sent').textContent=d.sharing?`Отправка включена · последняя сводка: ${дата(d.lastSent)}`:'Отправка сводок выключена';
    найти('.pr-admin').hidden=!d.admin;
    const чипы=[...new Set(все.rows.flatMap(r=>r.pairs.filter(p=>p.lastSuccess).map(p=>p.model)))].slice(0,6);
    найти('.pr-chips').innerHTML=чипы.map(m=>`<button class="pr-chip" data-model="${э(m)}">${э(m)}</button>`).join('');
    рекомендации();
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
    корень.innerHTML=`<header class="pr-flex"><h2>Рейтинг провайдеров</h2><button class="pr-refresh">Обновить</button><button class="pr-admin" hidden>Отметки владельца</button></header>
      <p class="pr-info"></p><div class="pr-live" role="status"></div>
      <div class="pr-flex"><label>Модель<select class="pr-model"><option value="">Все модели</option></select></label><div class="pr-chips pr-flex"></div></div>
      <div class="pr-alert" role="status"></div><section class="pr-cards" aria-label="Рекомендации сейчас"></section>
      <section class="pr-panel"><div class="pr-flex"><label>Поиск<input type="search" class="pr-query" placeholder="Провайдер или модель"></label>
      <label>Показать<select class="pr-filter">${варианты({all:'Все',ready:'Есть доступ',connect:'Можно подключить',issues:'Проблемы'})}</select></label>
      <label>Период<select class="pr-period">${варианты({'30m':'30 минут','24h':'24 часа','7d':'7 дней'})}</select></label>
      <label>Сортировка<select class="pr-sort">${варианты(порядок)}</select></label><button class="pr-direction">↑ По возрастанию</button><button class="pr-reset">Сбросить</button></div>
      <p><span class="pr-count" role="status"></span> · Статус за 30 минут. Ответы / попытки без лимитов, процент взвешен по установкам. До ответа: медиана. Автопроверок нет.</p>
      <div class="pr-list"></div></section><footer class="pr-flex"><span class="pr-sent"></span><button class="pr-sharing" disabled>Настроить отправку</button></footer>
      <dialog aria-labelledby="pr-title"></dialog>`;
    найти('.pr-refresh').onclick=()=>загрузить();
    найти('.pr-period').onchange=()=>загрузить();
    найти('.pr-query').oninput=e=>{ фильтры.query=e.target.value; if (данные) список(); };
    найти('.pr-filter').onchange=e=>{ фильтры.filter=e.target.value; if (данные) список(); };
    найти('.pr-model').onchange=e=>{ фильтры.model=e.target.value; if (данные) рекомендации(); };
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
        фильтры.query=найти('.pr-query').value='';
        фильтры.filter=найти('.pr-filter').value='all';
        фильтры.model=найти('.pr-model').value=b.dataset.model||'';
        рекомендации();
        найти('.pr-model').focus();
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
