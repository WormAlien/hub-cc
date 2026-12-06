"""GAZAI автorega — БЫСТРАЯ КОПИЯ. Рабочая ферма не тронута.

Чем отличается от `gazai_farm.py` (эталон в `versions/`), и почему это законно:

1. 🪤 ОДИН БРАУЗЕР НА ВСЮ ПАЧКУ. Замер 03.12: старт Camoufox = 15.8 с, а вся работа
   с сайтом = 13 с. То есть на каждый аккаунт эталон платит 16 с ни за что. Здесь
   браузер поднимается один раз, между аккаунтами чистим куки и кеш.
2. 🪤 НИКАКИХ СЛЕПЫХ ПАУЗ. В эталоне их 54 с (`sleep 10/5/5/5/8/8/5/4/4`). Здесь
   ждём фактическое условие с опросом 0.2 с. ВАЖНО: условия проверяют ТО ЖЕ, что
   ищет следующий клик (`/^email$/`, `/sign up/`), а НЕ контейнер `[role=dialog]`:
   диалог появляется раньше кнопок, и клик уходил в пустоту.
3. 🪤 НЕ ПРОВЕРЯТЬ ВИДИМОСТЬ поля капчи. `cf-turnstile-response` — `type=hidden`,
   у него `offsetParent` ВСЕГДА `null`. Ждём только наличие в DOM и длину значения.
4. 🪤 ВЕРИФИКАЦИЯ БЕЗ НАВИГАЦИИ: `fetch(link)` из той же страницы вместо полного
   `goto` (экономит ~11 с на аккаунт).
5. 🪤 ЛОГИН БЕЗ ПЕРЕЗАГРУЗКИ: форма открывается на текущей странице, второй `goto`
   на `/en` не нужен.

Совместимость: те же переменные окружения (`GAZAI_BANK`, `GAZAI_PROXIES`,
`GAZAI_NO_PROXY`, `GAZAI_HEADLESS`), тот же формат записи в банк, тот же
интерпретатор. Поэтому `gazai-routes.js` запускает её без изменений —
достаточно поменять `FARM_SCRIPT`.

Запуск: python gazai_farm_fast.py <сколько> <с_индекса>
"""
import json
import os
import random
import re
import string
import subprocess
import sys
import tempfile
import time

os.environ.setdefault('USERPROFILE', 'C:/Users/User')
os.environ.setdefault('HOMEDRIVE', 'C:')
os.environ.setdefault('HOMEPATH', '/Users/User')

from camoufox.sync_api import Camoufox

BANK = os.environ.get('GAZAI_BANK', 'gazai_bank.jsonl')
HERE = os.path.dirname(os.path.abspath(__file__))
# 🪤 Путь идёт внутрь JS-строки: обратные слэши там escape-последовательности,
# и node падает с MODULE_NOT_FOUND при верном пути. Поэтому прямые слэши.
HUB_ROOT = os.path.abspath(os.path.join(HERE, '..', '..')).replace(os.sep, '/')

REGISTER_ACTION = '7fb40f68601d825fa114aae09c24595e0ca61627d4'
LOGIN_ACTION = '7fd895c362416405d4d9c3880aac0269e68e16103c'
MAIL_PROVIDERS = ('instanttempemail', 'mail.tm')

POLL = 0.2          # шаг опроса браузерных условий, секунды
MAIL_TICK = 2.0     # шаг опроса почты


def log(*a):
    try:
        print(*a, flush=True)
    except Exception:
        pass


def rnd(n):
    return ''.join(random.choices(string.ascii_lowercase, k=n))


def pw():
    return 'Gz' + ''.join(random.choices(string.ascii_letters + string.digits, k=10)) + '!x'


def read_proxies(path):
    out = []
    if not path or not os.path.exists(path):
        return out
    with open(path, encoding='utf-8', errors='replace') as f:
        for line in f:
            s = line.strip()
            if s and not s.startswith('#'):
                out.append(s)
    return out


def proxy_alive(proxy, timeout=12):
    """Отдаёт ли прокси gazai.ai прямо сейчас.

    🪤 Публичный прокси живёт минуты и умирает МЕЖДУ скрейпом и запуском. Без пробы
    аккаунт платит 90 с таймаута `goto` за каждый сдохший адрес.

    🪤 Пробу делает `curl`, а НЕ `urllib`: `urllib.request.ProxyHandler` понимает только
    HTTP-прокси и на `socks5://` молча падает — первая версия забраковала все десять
    живых socks-адресов.
    """
    import subprocess
    try:
        r = subprocess.run(['curl', '-s', '-m', str(timeout), '-x', proxy, '-o', '-',
                            '-w', '%{http_code}', 'https://gazai.ai/api/base-models'],
                           capture_output=True, timeout=timeout + 6)
        return r.stdout.decode('utf-8', 'replace').strip().endswith('200')
    except Exception:
        return False


def proxy_alive_many(proxies, timeout=12):
    """Проверяет ВЕСЬ список ПАРАЛЛЕЛЬНО и возвращает живые.

    🪤 Источник прокси — скрейпер публичных списков, и такие адреса живут минуты.
    Замер за вечер: 12 адресов → 3 живых → через 10 минут 0 → ещё через 2 минуты 1
    (и это адрес, который минуту назад считался мёртвым). Поэтому список нельзя
    набирать заранее и идти по нему — но и проверять последовательно нельзя:
    последовательный перебор 12 мёртвых адресов = 152 с впустую (прогон 1300).
    Параллельно — те же 12 с на весь список.
    """
    if not proxies:
        return []
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=min(16, len(proxies))) as ex:
        flags = list(ex.map(lambda p: proxy_alive(p, timeout), proxies))
    return [p for p, ok in zip(proxies, flags) if ok]


def scrape_one_proxy(timeout=None):
    """Скрейпит ОДИН живой прокси прямо сейчас, под gazai.

    🪤 Зачем по одному, а не пачкой. Скрейпер отдаёт адреса, живые В МОМЕНТ проверки.
    Замер 03.12: набрали 6 живых — через 12 с осталось 2 — один умер ровно в момент
    использования, и аккаунт ушёл в `no_form`, а следующий остался без IP. Пачка,
    набранная заранее, к моменту N-го аккаунта уже мертва.
    Поэтому: скрейп одного (он же и валидируется против gazai.ai) -> сразу рега.
    Цена — ~10–30 с на аккаунт, но IP гарантированно свежий.
    """
    import subprocess
    root = os.path.dirname(os.path.abspath(__file__))
    work = os.path.abspath(os.path.join(root, '..', '..', 'tools', 'proxy-validator'))
    out = os.path.join(root, 'sessions', 'proxy-jit.txt')
    env = dict(os.environ, PYTHONIOENCODING='utf-8')
    try:
        r = subprocess.run(
            [sys.executable, '-m', 'proxy_scraper.find_for_host',
             '--host', 'gazai.ai', '--path', '/api/base-models',
             '--want', '1', '--json', '--out', out],
            cwd=work, env=env, capture_output=True, timeout=timeout or 180)
        txt = r.stdout.decode('utf-8', 'replace')
        # берём последнюю строку-JSON из вывода скрейпера
        for line in reversed(txt.strip().split('\n')):
            line = line.strip()
            if line.startswith('{'):
                doc = json.loads(line)
                px = doc.get('proxies') or []
                if px:
                    return px[0]
                break
    except Exception as e:
        log('  скрейп прокси не удался: %s' % str(e)[:80])
    return None


def _pick_proxy(state):
    """Следующий прокси: из проверенного списка, иначе JIT-скрейп."""
    if state.get('no_proxy'):
        return None
    prox = state['list']
    while state['used'] < len(prox):
        cand = prox[state['used']]; state['used'] += 1
        if proxy_alive(cand, timeout=8):
            return cand
        log('  %s умер между проверкой и использованием' % cand.split('@')[-1])
    t_s = time.time()
    p = scrape_one_proxy()
    if p:
        log('  свежий прокси подобран за %.1f с: %s'
            % (time.time() - t_s, p.split('@')[-1]))
    return p


def open_page(browser, state, tries=3):
    """Открывает gazai.ai через СВЕЖИЙ прокси, с повтором на новый адрес.

    🪤 Повтор обязателен: бесплатный прокси умирает между успешной пробой и `goto`.
    Прогон 1500: проба сказала True, а `Page.goto` упал по таймауту 90 с — аккаунт
    потерян из-за одного мёртвого адреса. Здесь на каждый такой случай берётся
    следующий прокси.
    """
    last = None
    for _ in range(max(1, tries)):
        proxy = _pick_proxy(state)
        if proxy is None and not state.get('no_proxy'):
            return None, None, None, 'no_proxy_left'
        ctx = browser.new_context(
            proxy={'server': proxy} if proxy else None, locale='en-US')
        pg = ctx.new_page()
        try:
            # Таймаут загрузки тоже тянем под прокси: 90 с не хватает, когда канал
            # медленный, и страница 780 КБ едет 30+ с.
            pg.goto('https://gazai.ai/en', wait_until='domcontentloaded',
                    timeout=int(90000 * max(1.0, SLOW_K / 2.5)))
            return ctx, pg, proxy, None
        except Exception as e:
            last = type(e).__name__
            log('    прокси %s не выдержал загрузку (%s) — беру новый'
                % (proxy.split('@')[-1] if proxy else 'direct', last))
            try:
                ctx.close()
            except Exception:
                pass
    return None, None, None, 'proxy_fail:' + str(last)


def _append_bank(rec):
    """Запись в банк одной строкой: ферма и роуты должны видеть один и тот же файл."""
    try:
        with open(BANK, 'a', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')
    except Exception as e:
        log('банк не записан: %s' % str(e)[:70])


# ── почта ────────────────────────────────────────────────────────────────────
NEWBOX_JS = '''
const ite=require("@ROOT@/freemodel/lib/instanttempemail.js");
const mtm=require("@ROOT@/freemodel/lib/mailtm.js");
(async()=>{const p=process.argv[2];
 const b=p==="mail.tm"?await mtm.createEmail():await ite.createEmail();
 console.log(JSON.stringify({provider:p,addr:b.address,token:b.token}));})()
 .catch(e=>console.log(JSON.stringify({error:String(e).slice(0,140)})));
'''

POLL_JS = '''
const ite=require("@ROOT@/freemodel/lib/instanttempemail.js");
const mtm=require("@ROOT@/freemodel/lib/mailtm.js");
(async()=>{const p=process.argv[2],tok=process.argv[3];
 const emails=p==="mail.tm"?await mtm.fetchInbox(tok):await ite.fetchInbox(tok);
 const out=[];
 for(const e of emails){
   let text="";
   try{ if(p==="mail.tm"){const f=await mtm.fetchMessage(tok,e.id).catch(()=>e);text=mtm.emailToText(f);}
        else text=ite.emailToText(e); }catch(err){}
   out.push({subject:String(e.subject||""),text:text.slice(0,6000)});
 }
 console.log(JSON.stringify(out));})()
 .catch(e=>console.log(JSON.stringify([{error:String(e).slice(0,140)}])));
'''


def _node(script, *args, timeout=120):
    fd, path = tempfile.mkstemp(suffix='.js')
    os.close(fd)
    try:
        open(path, 'w', encoding='utf-8').write(script.replace('@ROOT@', HUB_ROOT))
        r = subprocess.run(['node', path] + list(args), capture_output=True,
                           text=True, timeout=timeout)
        line = (r.stdout or '').strip().split(chr(10))[-1]
        return json.loads(line) if line else None
    except Exception:
        return None
    finally:
        try:
            os.remove(path)
        except Exception:
            pass


def mail_open(provider=None):
    order = [provider] if provider else list(MAIL_PROVIDERS)
    last = None
    for p in order:
        got = _node(NEWBOX_JS, p)
        if got and got.get('addr'):
            return got
        last = got
    raise RuntimeError('ящик не создан: %r' % (last,))


def mail_poll(box):
    return _node(POLL_JS, box['provider'], box['token']) or []


def wait_link(box, maxwait=120):
    """Ссылка подтверждения. Только `new-verification`: в письме первой идёт
    https://www.gazai.ai (логотип), и общий регексп хватает именно её."""
    t0 = time.time()
    while time.time() - t0 < maxwait:
        for m in mail_poll(box):
            if 'GAZAI' not in (m.get('subject') or '').upper():
                continue
            for l in re.findall(r"https?://[^\s\"'<>)\]]+", m.get('text') or ''):
                if 'new-verification' in l:
                    return l.rstrip('.,;')
        time.sleep(MAIL_TICK)
    return None


# ── браузер ──────────────────────────────────────────────────────────────────
JS_ACTION = """
async (args) => {
  const r = await fetch('/en', {method:'POST',
    headers:{'Content-Type':'text/plain;charset=UTF-8',
             'Next-Action':args.action,'Accept':'text/x-component'},
    body: JSON.stringify(args.body)});
  return {status:r.status, text:(await r.text()).slice(-900)};
}
"""

W = {
    'login_btn': "()=>[...document.querySelectorAll('button,a')].some(e=>/sign.?in|log.?in/i.test(e.innerText||''))",
    # 🪤 Ждём КНОПКУ, а не контейнер диалога: контейнер появляется раньше,
    # и клик по ещё не отрисованной кнопке уходит в пустоту.
    'email_btn': "()=>[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].some(e=>/^email$/i.test((e.innerText||'').trim()))",
    'signup_btn': "()=>[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].some(e=>/sign.?up/i.test((e.innerText||'').trim())&&e.offsetHeight>0)",
    'login_tab': "()=>[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].some(e=>/^login$/i.test((e.innerText||'').trim())&&e.offsetHeight>0)",
    # только наличие поля: hidden-элемент не имеет offsetParent никогда
    'token_field': "()=>!!document.querySelector('input[name=\"cf-turnstile-response\"]')",
    # 🪤 Поле имени есть ТОЛЬКО в форме регистрации. По нему отличаем «мы уже
    # на Create account» от «всё ещё на Login».
    'name_field': "()=>!!document.querySelector('[role=dialog] input[name=name]')",
    'password_field': "()=>!!document.querySelector('[role=dialog] input[type=password]')",
    # 🪤 Переключатель вкладки «Sign up» на форме логина. Именно он ведёт в
    # регистрацию; кнопка «Email» открывает логин.
    'signup_tab': "()=>[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].some(e=>/^sign up$/i.test((e.innerText||'').trim())&&e.offsetHeight>0)",
    'login_tab': "()=>[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].some(e=>/^login$/i.test((e.innerText||'').trim())&&e.offsetHeight>0)",
}

CLICK = {
    'login_btn': "()=>{const b=[...document.querySelectorAll('button,a')].find(e=>/sign.?in|log.?in/i.test(e.innerText||''));if(b)b.click();return !!b;}",
    'email_btn': "()=>{const b=[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].find(e=>/^email$/i.test((e.innerText||'').trim()));if(b)b.click();return !!b;}",
    'signup_btn': "()=>{const b=[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].find(e=>/sign.?up/i.test(e.innerText||''));if(b)b.click();return !!b;}",
    'login_tab': "()=>{const b=[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].find(e=>/^login$/i.test((e.innerText||'').trim()));if(b)b.click();return !!b;}",
    'signup_tab': "()=>{const b=[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].find(e=>/^sign up$/i.test((e.innerText||'').trim()));if(b)b.click();return !!b;}",
}

READ_TOKEN = """() => { const t=document.querySelector('input[name="cf-turnstile-response"]'); return t?(t.value||''):''; }"""


# 🎯 ЛОКАТОРЫ ДЛЯ НАСТОЯЩЕГО КЛИКА. Ключи те же, что у `W`/`CLICK`, но значение —
# функция, возвращающая Playwright Locator. Клик по нему идёт настоящим указателем,
# а не `element.click()` из JS (см. почему в docstring `click`).
# 🪤 Шаги ВНУТРИ диалога скоупим по `[role=dialog]`: кнопки `Login`/`Sign up` есть и в
# шапке страницы, и в диалоге, и без скоупа клик уходит в шапку.
def _dialog_btn(pg, name_pattern):
    """Кнопка внутри диалога по accessible name.

    🪤 `filter(has_text=...)` тут не годится: `.count()` вернул 0 при видимой кнопке
    «Email» (проверено 03.12) — фильтр по внутреннему тексту не совпал. `get_by_role`
    матчит по accessible name и на этой разметке работает.
    Скоуп по `[role=dialog]` нужен, потому что `Login`/`Sign up` есть и в шапке.
    """
    return pg.locator('[role=dialog]').get_by_role(
        'button', name=re.compile(name_pattern, re.I)).first


CLICK_LOC = {
    'login_btn': lambda pg: pg.get_by_role(
        'button', name=re.compile(r'^(log ?in|sign ?in)$', re.I)).first,
    'email_btn': lambda pg: _dialog_btn(pg, r'email'),
    'signup_btn': lambda pg: _dialog_btn(pg, r'sign ?up'),
    'login_tab': lambda pg: _dialog_btn(pg, r'^login$'),
    'signup_tab': lambda pg: _dialog_btn(pg, r'sign ?up'),
}


# 🪤 Множитель таймаутов ожидания. Через публичный socks-прокси та же страница
# грузится 19–31 с вместо 3 с (замер 03.12, два живых адреса). Таймауты, рассчитанные
# на домашний IP, дают `no_form` через прокси — форма ещё не доехала.
# Ставится в main(): 2.5 при работе через прокси, 1.0 без.
SLOW_K = 1.0


def wait_for(pg, key, timeout=25):
    end = time.time() + timeout * SLOW_K
    expr = W[key]
    while time.time() < end:
        try:
            if pg.evaluate(expr):
                return True
        except Exception:
            pass
        time.sleep(POLL)
    return False


def click(pg, key, settle=0.6):
    """Клик по кнопке НАСТОЯЩИМ указателем Playwright, с кадром после него.

    🪤 ГЛАВНАЯ ЛОВУШКА (поймана 03.12). Прежняя версия кликала программно, из JS:
    `pg.evaluate("() => { ... b.click() }")`. Это перестало открывать диалог Login:
    кнопка есть, `click()` возвращает `true`, а `[role=dialog]` не появляется —
    ещё и `bodyLen` растёт, то есть React что-то перерисовывает. При этом настоящий
    мышиный клик Playwright (`locator.click()`) диалог открывает.
    Симптом снаружи: `no_form` на обоих каналах, с прокси и напрямую, часами —
    и это ОЧЕНЬ легко списать на «троттлинг площадки» (я так и сделал, ошибся).
    Мораль: если программный клик перестал срабатывать, а элемент есть — пробовать
    настоящий указатель, а не искать внешнюю причину.

    🪤 Кадр после клика ОБЯЗАТЕЛЕН (A/B 03.12): без кадра 0/2 успешных и 65 с на
    провал, с кадром 0.6 — 2/2 за 4.6 с. Кнопки «Sign up»/«Login» есть на ВСЕХ
    экранах диалога, и без кадра клик попадает в кнопку ПРОШЛОГО экрана.
    """
    try:
        loc = CLICK_LOC[key](pg)
        if loc.count() == 0:
            return False
        loc.click(timeout=15000)
        ok = True
    except Exception as e:
        log('    клик %s не удался: %s' % (key, type(e).__name__))
        ok = False
    if settle:
        time.sleep(settle)
    return ok


def get_token(pg, timeout=90, not_equal=None):
    """Токен Turnstile со страницы.

    🪤 `not_equal` — токен, который брать НЕЛЬЗЯ. Turnstile-токен одноразовый, и после
    верификации страница НЕ перезагружается (мы убрали лишний `goto` ради скорости),
    поэтому в поле остаётся ТОКЕН ОТ SIGNUP — уже использованный. Прежняя версия
    отдавала его мгновенно, сервер отвечал `success.pleaseVerifyYourEmail`, и прогон
    писал `no_session` при ЖИВОМ подтверждённом аккаунте (поймано на 1031).
    Здесь ждём, пока в поле появится ДРУГОЕ значение.
    """
    end = time.time() + timeout
    while time.time() < end:
        try:
            tok = pg.evaluate(READ_TOKEN) or ''
        except Exception:
            tok = ''
        if len(tok) > 32 and tok != not_equal:
            return tok
        time.sleep(POLL)
    return ''


def session_of(pg):
    try:
        for c in pg.context.cookies('https://gazai.ai'):
            if c['name'] == '__Secure-authjs.session-token':
                return c['value']
    except Exception:
        pass
    return None


def open_signup(pg):
    """Довести страницу до формы Create account.

    🪤 РАСКЛАДКА ФОРМЫ (замерено живьём, шаг за шагом):
      экран 1: Google / Discord / X / Email / Sign up  ← вкладка по умолчанию = LOGIN
      клик Email      -> форма ЛОГИНА (email + password)
      клик Sign up    -> форма РЕГИСТРАЦИИ (name + email + password)

    То есть «Email» НЕ открывает регистрацию, а «Sign up» — переключатель вкладки.
    Прежний порядок (click Email -> wait name_field) ждал поле имени на логине,
    которого там нет: 25 с впустую, потом виджет уже не успевал создаться
    (поймано: `no_form` за 85 с, ноль аккаунтов). Правильный признак перехода —
    ЗАГОЛОВОК диалога, он меняется 'Login' -> 'Create an account'.
    """
    wait_for(pg, 'login_btn', 40)
    click(pg, 'login_btn')
    wait_for(pg, 'email_btn', 20)
    click(pg, 'email_btn')            # -> форма логина
    wait_for(pg, 'signup_tab', 20)    # ждём вкладку «Sign up» на форме логина
    click(pg, 'signup_tab')           # -> форма регистрации
    return wait_for(pg, 'name_field', 25) and wait_for(pg, 'token_field', 20)


def open_login(pg):
    """Открыть форму логина (на текущей странице, без goto).

    🪤 «Email» открывает ЛОГИН — это и есть нужный экран, переключатель не нужен.
    """
    wait_for(pg, 'login_btn', 20)
    click(pg, 'login_btn')
    wait_for(pg, 'email_btn', 20)
    click(pg, 'email_btn')
    return wait_for(pg, 'password_field', 25) and wait_for(pg, 'token_field', 20)


def main():
    N = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    start = int(sys.argv[2]) if len(sys.argv) > 2 else 10
    PROXIES = read_proxies(os.environ.get('GAZAI_PROXIES', ''))
    if os.environ.get('GAZAI_NO_PROXY') == '1':
        PROXIES = []
    MAX_TRIES = int(os.environ.get('GAZAI_TRIES', '6'))
    # 🪤 Через прокси сеть медленнее в разы: та же страница 19–31 с против 3 с.
    # Множитель считаем по ФАКТУ работы через прокси, а не по непустому файлу:
    # при пустом списке адрес подбирается JIT перед аккаунтом, и таймауты всё равно
    # должны быть растянуты (иначе `no_form` из прогона 1500 при SLOW_K=1.0).
    global SLOW_K
    use_proxy = os.environ.get('GAZAI_NO_PROXY') != '1'
    SLOW_K = float(os.environ.get('GAZAI_SLOW_K', '2.5' if use_proxy else '1.0'))
    log('быстрая ферма: прокси %d, аккаунтов %d, множитель таймаутов %.1f'
        % (len(PROXIES), N, SLOW_K))

    kw = dict(headless=os.environ.get('GAZAI_HEADLESS', '0') == '1',
              humanize=True, os=['windows'])
    kw['disable_coop'] = True
    kw['main_world_eval'] = True
    kw['i_know_what_im_doing'] = True
    kw.setdefault('window', (1280, 900))
    # 🪤 ПРОКСИ НЕ СТАВИТСЯ НА БРАУЗЕР. Он задаётся на КОНТЕКСТ ниже, по одному адресу
    # на аккаунт: `browser.new_context(proxy=...)`.
    # Прежняя версия вешала `proxy` на уровень браузера — то есть ОДИН адрес на всю
    # пачку, и все аккаунты выходили с одного IP. Это ломало главное требование:
    # «свой IP на каждую рег», и было прямой регрессией от ускорения.
    # geoip включаем только когда прокси реально есть: без него Camoufox лезет в сеть
    # за геоданными и тормозит старт.
    kw['geoip'] = bool(PROXIES)

    t_start = time.time()

    # 🪤 ПАРАЛЛЕЛЬНАЯ предпроверка ДО старта браузера. Прокси из скрейпера живут
    # минуты, поэтому мёртвые надо отбросить пачкой за 12 с, а не по одному в цикле:
    # последовательный перебор 12 мёртвых адресов съел 152 с на один аккаунт.
    if PROXIES:
        t_p = time.time()
        live = proxy_alive_many(PROXIES)
        log('  прокси: живых %d из %d за %.1f с' % (len(live), len(PROXIES), time.time() - t_p))
        PROXIES = live
        # 🪤 Не выходим при нуле живых: список — лишь кеш. Если он пуст, каждый аккаунт
        # получит адрес через `scrape_one_proxy()` непосредственно перед регой.
        if not PROXIES:
            log('  живых в списке нет — буду скрейпить по одному перед каждым аккаунтом')

    # 🎯 Состояние подбора прокси на всю пачку: список + сколько уже израсходовано.
    # `no_proxy` — явный отказ от прокси (GAZAI_NO_PROXY=1), чтобы не скрейпить зря.
    pstate = {'list': PROXIES, 'used': 0,
              'no_proxy': os.environ.get('GAZAI_NO_PROXY') == '1'}

    # 🪤 ОДИН браузер на всю пачку: старт Camoufox — 16 с, это дороже самой рег.
    with Camoufox(**kw) as browser:
        log('  браузер поднят за %.1f с' % (time.time() - t_start))

        for i in range(start, start + N):
            t_acc = time.time()
            rec = None
            box = None
            proxy = None
            ctx = None

            # 🎯 Прокси и открытие страницы — одной операцией с повтором на новый
            # адрес (см. `open_page`). Пачку прокси заранее не набираем: они умирают.
            try:
                box = mail_open()
                log('аккаунт %d: ящик %s (%s)' % (i, box['addr'], box['provider']))
            except Exception as e:
                log('аккаунт %d: ящик не получен (%s)' % (i, str(e)[:80]))
                rec = {'email': '', 'result': 'no_mailbox'}

            try:
                if rec is None:
                    name = 'gz' + rnd(6)
                    passwd = pw()
                    alias = box['addr']
                    rec = {'email': alias, 'name': name, 'pass': passwd, 'result': '?',
                           'proxy': None}
                    ctx, pg, proxy, err = open_page(browser, pstate, tries=MAX_TRIES)
                    if ctx is None:
                        rec['result'] = err or 'no_proxy'
                        raise StopIteration
                    rec['proxy'] = proxy.split('@')[-1] if proxy else None
                    if not open_signup(pg):
                        rec['result'] = 'no_form'
                        raise StopIteration
                    tok = get_token(pg, timeout=75)
                    if not tok:
                        rec['result'] = 'no_turnstile'
                        raise StopIteration
                    log('    токен %d символов (%.1f с)' % (len(tok), time.time() - t_acc))

                    reg = {}
                    for attempt in range(3):
                        reg = pg.evaluate(JS_ACTION, {'action': REGISTER_ACTION,
                                                      'body': [{'name': name, 'email': alias, 'password': passwd}, '/en', 'en', tok]})
                        txt = (reg or {}).get('text') or ''
                        if 'success' in txt or 'AUTH_INVALID_FIELDS' not in txt:
                            break
                        log('    AUTH_INVALID_FIELDS — повтор %d/3' % (attempt + 1))
                        tok = get_token(pg, timeout=60)
                        if not tok:
                            break
                    if 'success' not in ((reg or {}).get('text') or ''):
                        rec['result'] = 'reg_fail:' + ((reg or {}).get('text') or '')[-80:]
                        raise StopIteration

                    m = re.search(r'"userId":"([^"]+)"', (reg or {}).get('text') or '')
                    if m:
                        rec['uid'] = m.group(1)
                    log('    зарегистрирован: %s (%.1f с)' % (rec.get('uid') or '?', time.time() - t_acc))

                    link = wait_link(box)
                    if not link:
                        rec['result'] = 'no_verify'
                        raise StopIteration
                    log('    письмо получено (%.1f с)' % (time.time() - t_acc))

                    # 🪤 ВЕРИФИКАЦИЯ ТОЛЬКО НАВИГАЦИЕЙ, не fetch. Замер 03.12:
                    # `fetch(link)` отдаёт 200 и 531 КБ HTML, но токен НЕ применяется:
                    # React-обработчик маршрута не выполняется, и login отвечает
                    # `success.pleaseVerifyYourEmail` при ЖИВОМ аккаунте (прогон 1090:
                    # uid создан, сессии нет). `pg.goto(link)` выполняет обработчик —
                    # страница пишет «Account verified!», и вход проходит.
                    pg.goto(link, wait_until='domcontentloaded', timeout=90000)
                    for _ in range(100):
                        try:
                            if 'verified' in (pg.evaluate("() => (document.body.innerText||'').toLowerCase()") or ''):
                                break
                        except Exception:
                            pass
                        time.sleep(POLL)
                    log('    письмо+верификация (%.1f с)' % (time.time() - t_acc))

                    # после подтверждения страница другая — логин открываем заново
                    pg.goto('https://gazai.ai/en', wait_until='domcontentloaded', timeout=60000)
                    # 🪤 Первый аккаунт в пачке падал `no_login_form`: после верификации
                    # страница ещё догружается, и кнопка Login появляется позже, чем
                    # `open_login` её ищет. Ждём кнопку явно, до 40 с.
                    if not wait_for(pg, 'login_btn', 40):
                        rec['result'] = 'no_login_form'
                        return rec
                    if not session_of(pg):
                        if not open_login(pg):
                            rec['result'] = 'no_login_form'
                            raise StopIteration
                        try:
                            pg.fill('[role=dialog] input[type=email]', alias)
                            pg.fill('[role=dialog] input[type=password]', passwd)
                        except Exception:
                            pass
                        tok2 = get_token(pg, timeout=70, not_equal=tok)
                        lg = pg.evaluate(JS_ACTION, {'action': LOGIN_ACTION,
                                                     'body': [{'email': alias, 'password': passwd}, '/en', 'en', tok2]})
                        log('    login: %s' % ((lg or {}).get('text') or '')[-90:].replace('\n', ' '))

                    st = None
                    end = time.time() + 25
                    while time.time() < end:
                        st = session_of(pg)
                        if st:
                            break
                        time.sleep(POLL)
                    if not st:
                        rec['result'] = 'no_session'
                        raise StopIteration

                    try:
                        bal = pg.evaluate("""async () => { const r=await fetch('/api/me/token-balance'); return await r.json(); }""")
                    except Exception:
                        bal = {}
                    rec.update({'result': 'ok', 'balance': bal, 'session': st})
                    log('    ГОТОВ: %s | баланс %s | %.1f с' % (alias, bal, time.time() - t_acc))
            except StopIteration:
                pass
            except Exception as e:
                rec['result'] = 'crash:' + type(e).__name__ + ':' + str(e)[:70]
            finally:
                # 🎯 Контекст свой на аккаунт — закрываем его вместе с куками.
                # `clear_cookies` тут больше не нужен: новый аккаунт идёт в НОВОМ
                # контексте, со своим прокси и без cookies предыдущего. Иначе браузер
                # один на пачку, и второй аккаунт видел бы сессию первого.
                try:
                    if ctx is not None:
                        ctx.close()
                except Exception:
                    pass

            if rec is None:
                rec = {'email': '', 'result': 'no_proxy_left'}
            _append_bank(rec)

    log('ИТОГО %.1f с на %d аккаунт(ов), %.1f с на аккаунт' % (
        time.time() - t_start, N, (time.time() - t_start) / max(1, N)))
    print('DONE', flush=True)


if __name__ == '__main__':
    main()
