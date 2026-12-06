import os,sys,json,time,random,string,imaplib,email,re,secrets
os.environ.setdefault('USERPROFILE','C:/Users/User');os.environ.setdefault('HOMEDRIVE','C:');os.environ.setdefault('HOMEPATH','/Users/User')
from camoufox.sync_api import Camoufox
import urllib.request

BANK=os.environ.get('GAZAI_BANK','gazai_bank.jsonl')
# 🪤 Донора-ящика больше нет: каждый аккаунт получает СВОЙ временный gmail от SmailPro.

def log(*a):
    try: print(*a,flush=True)
    except Exception: pass

def read_proxies(path):
    """Список прокси: одна строка = один адрес, `#` и пустые пропускаются."""
    out=[]
    if not path or not os.path.exists(path): return out
    with open(path,encoding='utf-8',errors='replace') as f:
        for line in f:
            s=line.strip()
            if s and not s.startswith('#'): out.append(s)
    return out

def cuid(): return 'cmx'+''.join(secrets.choice('abcdefghijklmnopqrstuvwxyz0123456789') for _ in range(21))
def rnd(n): return ''.join(random.choices(string.ascii_lowercase,k=n))
def pw(): return 'Gz'+''.join(random.choices(string.ascii_letters+string.digits,k=10))+'!x'
MAIL_HELPER = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                            '..', 'uncensoredlabs', 'farm', 'uc_mail_smailpro.py')
GAZAI_HOST = 'gazai.ai'

# ── почта: провайдеры хаба ────────────────────────────────────────────────
# 🪤 Почему не SmailPro и не IMAP-донор (оба проверены и отброшены живьём):
#   smailpro  — тело письма отдаёт /app/message с заголовком x-captcha, а токен
#               Turnstile для него (sitekey 0x4AAAAAAABIS_gEec2IwOhI, action
#               smailpro_message) нельзя получить из Camoufox: window.turnstile
#               не виден из evaluate (изолированный мир), Alpine тоже. Клик по
#               письму в UI не помогает — список не обновляется. Тупик.
#   IMAP      — оба купленных донора мертвы: у одного отозван app-password
#               (Invalid credentials), второй требует app-password, которого нет.
#   guerrillamail — gazai ОТКЛОНЯЕТ домен: AUTH_EMAIL_DOMAIN_UNSUPPORTED.
#   instanttempemail (fpklm.com) и mail.tm (euploading.com) — gazai ПРИНИМАЕТ,
#               и оба отдают тело письма обычным API, без капчи. Проверено живьём:
#               письмо приходит за 8 с, ссылка верификации читается целиком.
# 🪤 Путь попадает внутрь JS-строки (`require("@ROOT@/...")`), а обратные слэши там
# escape-последовательности: `C:\Users\...` превращается в `C:Users...`, и node падает
# с MODULE_NOT_FOUND, хотя путь верный. Поэтому сразу прямые слэши.
HUB_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                        '..', '..')).replace(os.sep, '/')
MAIL_PROVIDERS = ('instanttempemail', 'mail.tm')

def _mail_node(script, *args, timeout=120):
    """Запуск обёртки провайдера из freemodel/lib (они уже умеют тело письма)."""
    import subprocess, tempfile
    fd, path = tempfile.mkstemp(suffix='.js'); os.close(fd)
    try:
        open(path, 'w', encoding='utf-8').write(script.replace('@ROOT@', HUB_ROOT))
        r = subprocess.run(['node', path] + list(args), capture_output=True,
                           text=True, timeout=timeout)
        line = (r.stdout or '').strip().split(chr(10))[-1]
        return json.loads(line) if line else None
    finally:
        try: os.remove(path)
        except Exception: pass

NEWBOX_JS = """
const ite=require("@ROOT@/freemodel/lib/instanttempemail.js");
const mtm=require("@ROOT@/freemodel/lib/mailtm.js");
(async()=>{
  const p=process.argv[2];
  const b=p==="mail.tm"?await mtm.createEmail():await ite.createEmail();
  console.log(JSON.stringify({provider:p,addr:b.address,token:b.token}));
})().catch(e=>console.log(JSON.stringify({error:String(e).slice(0,120)})));
"""

POLL_JS = """
const ite=require("@ROOT@/freemodel/lib/instanttempemail.js");
const mtm=require("@ROOT@/freemodel/lib/mailtm.js");
(async()=>{
  const p=process.argv[2],tok=process.argv[3];
  const emails=p==="mail.tm"?await mtm.fetchInbox(tok):await ite.fetchInbox(tok);
  const out=[];
  for(const e of emails){
    let text="";
    try{
      if(p==="mail.tm"){const full=await mtm.fetchMessage(tok,e.id).catch(()=>e);text=mtm.emailToText(full);}
      else text=ite.emailToText(e);
    }catch(err){}
    out.push({subject:String(e.subject||""),text:text.slice(0,5000)});
  }
  console.log(JSON.stringify(out));
})().catch(e=>console.log(JSON.stringify([{error:String(e).slice(0,120)}])));
"""

def mail_open(provider=None):
    """Ящик у провайдера, который gazai принимает.

    🪤 Провайдер выбирается по порядку, а не жёстко: instanttempemail быстрее, но
    у него бывают окна; mail.tm — запасной. Возвращает {addr, provider, token}.
    """
    order = [provider] if provider else list(MAIL_PROVIDERS)
    last = None
    for p in order:
        got = _mail_node(NEWBOX_JS, p)
        if got and got.get('addr'):
            return {'addr': got['addr'], 'provider': got['provider'], 'token': got['token']}
        last = got
    raise RuntimeError('ящик не создан: %r' % (last,))

def mail_poll(mail):
    """Письма из ящика: тело уже разобрано обёрткой провайдера."""
    got = _mail_node(POLL_JS, mail['provider'], mail['token'])
    return got or []

def mail_close(mail):
    """Ящик одноразовый: закрывать нечего, держим ради единого интерфейса."""
    return None

def get_verify_link(mail, maxwait=200):
    """Ссылка подтверждения gazai из письма.

    🪤 Берём ТОЛЬКО ссылку с `new-verification`: в письме первой идёт
    https://www.gazai.ai (логотип), и общий регексп хватает именно её — прогон
    «находит ссылку», переходит на главную и не верифицирует аккаунт (поймано живьём).
    """
    t0=time.time()
    while time.time()-t0 < maxwait:
        for m in mail_poll(mail):
            if 'GAZAI' not in (m.get('subject') or '').upper(): continue
            for l in re.findall(r"https?://[^\s\"'<>)\]]+", m.get('text') or ''):
                if 'new-verification' in l:
                    log('  письмо: ссылка получена')
                    return l.rstrip('.,;')
        time.sleep(6)
    return None

# ── Server Actions gazai ──────────────────────────────────────────────────
# 🪤 Регистрация идёт не формой, а Server Action Next.js. Идентификаторы вскрыты
# из бандлов: они привязаны к маршруту и МОГУТ ПОМЕНЯТЬСЯ на новом деплое сайта.
# Признак устаревания: 4xx/пустой ответ на js_action — тогда перечитать
# createServerReference в /_next/static/chunks/app/**.
REGISTER_ACTION = '7fb40f68601d825fa114aae09c24595e0ca61627d4'
LOGIN_ACTION    = '7fd895c362416405d4d9c3880aac0269e68e16103c'

JS_ACTION = """
async (args) => {
  const r = await fetch(args.path, {
    method: 'POST',
    headers: {'Content-Type': 'text/plain;charset=UTF-8',
              'Next-Action': args.action, 'Accept': 'text/x-component'},
    body: JSON.stringify(args.body),
  });
  return {status: r.status, text: (await r.text()).slice(-900)};
}
"""

OPEN_SIGNUP_JS = """()=>{
  const b=[...document.querySelectorAll('button,a')].find(e=>/sign.?in|log.?in/i.test(e.innerText||''));
  if(b)b.click();
}"""

OPEN_SIGNUP_STEP2 = """()=>{
  const b=[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')]
    .find(e=>/^email$/i.test((e.innerText||'').trim()));
  if(b)b.click();
}"""

def js_action(pg, action, body, path='/en'):
    """Вызов Server Action из контекста страницы (нужны её Origin и куки)."""
    return pg.evaluate(JS_ACTION, {'path': path, 'action': action, 'body': body}) or {}

def wait_turnstile(pg, timeout=90):
    """Токен Turnstile со штатного виджета формы.

    🪤 Виджет решает сам, но только в ВИДИМОМ окне и только если страница дошла до
    формы Sign up. В headless `window.turnstile` не появляется вовсе, поле
    cf-turnstile-response остаётся пустым — поэтому окно видимое по умолчанию.
    """
    for _ in range(int(timeout / 2)):
        time.sleep(2)
        try:
            tok = pg.evaluate("""() => {
              const t = document.querySelector('input[name="cf-turnstile-response"]');
              return t ? (t.value || '') : '';
            }""") or ''
        except Exception:
            continue
        if len(tok) > 32:
            return tok
    return ''

def proxy_alive(proxy, timeout=12):
    """Быстрая предпроверка: отдаёт ли прокси gazai.ai прямо сейчас.

    🪤 Публичный прокси живёт минуты и умирает МЕЖДУ скрейпом и запуском. Без этой
    пробы аккаунт платит 90 с таймаута `Page.goto` за каждый сдохший адрес (замер
    01.12: три попытки — 4,5 минуты на нулевой результат). Здесь то же выясняется
    за 12 с.

    🪤 Пробу делает `curl`, а НЕ `urllib`. У `urllib.request` ProxyHandler умеет
    только HTTP-прокси и про `socks5://` молча падает: первая версия этой функции
    забраковала ВСЕ десять живых socks-адресов и прогон остался без выхода. curl
    на этой машине понимает http/https/socks4/socks5 одинаково.
    """
    import subprocess
    try:
        r=subprocess.run(['curl','-s','-m',str(timeout),'-x',proxy,'-o','-',
                          '-w','%{http_code}','https://gazai.ai/api/base-models'],
                         capture_output=True,timeout=timeout+6)
        return r.stdout.decode('utf-8','replace').strip().endswith('200')
    except Exception:
        return False

def reg_one(idx,proxy=None,mail=None):
    """Один аккаунт. proxy — `socks5://user:pass@host:port` или None.

    🪤 Один прокси на одну регу. Аккаунт проверяется по IP, поэтому переиспользовать
    адрес нельзя: второй аккаунт с того же выхода — это уже палево. Раздачу делает
    вызывающий, по одному адресу на прогон.
    """
    # Адрес приходит готовым от SmailPro: свой ящик на каждый аккаунт.
    alias=(mail or {}).get('addr') or ''
    if not alias: raise RuntimeError('нет адреса ящика от smailpro')
    name='reform'+rnd(6);passwd=pw()
    rec={'email':alias,'name':name,'pass':passwd,'result':'?','proxy':(proxy.split('@')[-1] if proxy else None)}
    # 🪤 Окно ВИДИМОЕ по умолчанию. Замер 02.12: при `headless=True` Turnstile
    # не отрисовывается вовсе — `window.turnstile` undefined, кадров нет, поле
    # cf-turnstile-response пустое, кнопка Sign up навсегда disabled. В видимом
    # окне тот же сайт отдаёт токен за 3 с сам, без единого клика.
    kw: dict = {'headless': os.environ.get('GAZAI_HEADLESS','0') == '1',
                    'humanize': True, 'os': ['windows']}
    # 🪤 С прокси geoip обязателен: Camoufox сам предупреждает LeakWarning, что без него
    # часовой пояс и локаль остаются машинными, а IP — чужим. Это ровно та несостыковка,
    # которую ловит антифрод. Без прокси geoip не нужен и только требует extra maxminddb.
    kw['geoip'] = bool(proxy)
    # 🪤 Ровно эти три параметра решают, пройдёт Turnstile или нет (вики + замер 02.12):
    #   disable_coop       — иначе кадр Cloudflare не получает фокус и виджет молчит;
    #   main_world_eval    — иначе наш JS живёт в изолированном мире и не видит токен;
    #   i_know_what_im_doing — Camoufox требует явного согласия на main_world_eval.
    # Ещё окно заданной ширины: на 1280×900 виджет стабильно отрисовывается,
    # на дефолтном мелком — нет. Проба без этих ключей токен не получала ни разу.
    kw['disable_coop'] = True
    kw['main_world_eval'] = True
    kw['i_know_what_im_doing'] = True
    kw.setdefault('window', (1280, 900))
    if proxy: kw['proxy']={'server':proxy}
    try:
        with Camoufox(**kw) as fox:
            ctx=fox.new_context() if hasattr(fox,'new_context') else fox
            pg=ctx.new_page()
            pg.goto('https://gazai.ai/en',timeout=90000);time.sleep(10)
            # ── регистрация: Next.js Server Action, а не форма ───────────────
            # 🪤 Форму заполнять бессмысленно: кнопка «Sign up» остаётся disabled, пока
            # React не получит токен Turnstile, а виджет рендерится только если
            # window.turnstile уже загрузился к моменту эффекта. Живой сайт шлёт ровно
            # такой запрос (вскрыто из бандла): action 7fb40f68…, тело
            #   [{name,email,password}, '/en', 'en', TURNSTILE_TOKEN]
            # Токен ИДЁТ ЧЕТВЁРТЫМ ЭЛЕМЕНТОМ: без него сервер отвечает
            # AUTH_TURNSTILE_VERIFICATION_FAILED — это не «капча не пройдена»,
            # а «токен не приложен».
            pg.evaluate(OPEN_SIGNUP_JS);time.sleep(5)
            pg.evaluate(OPEN_SIGNUP_STEP2);time.sleep(5)
            pg.evaluate("""()=>{const b=[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].find(e=>/sign.?up/i.test(e.innerText||''));if(b)b.click();}""")
            time.sleep(5)
            tok = wait_turnstile(pg)
            if not tok:
                rec['result']='no_turnstile';return rec
            log('  turnstile: токен %d символов' % len(tok))
            # 🪤 `AUTH_INVALID_FIELDS` на валидных полях — флап площадки, не наша ошибка:
            # тот же код и те же данные проходят со второго раза (поймано дважды подряд
            # на живых прогонах). Поэтому до трёх попыток, каждая с НОВЫМ токеном —
            # использованный Turnstile-токен повторно не принимается.
            reg = {}
            for attempt in range(3):
                reg = js_action(pg, REGISTER_ACTION,
                                [{'name':name,'email':alias,'password':passwd},'/en','en',tok])
                txt = reg.get('text') or ''
                if 'success' in txt:
                    break
                if 'AUTH_INVALID_FIELDS' not in txt:
                    break
                log('  AUTH_INVALID_FIELDS — повтор %d/3 с новым токеном' % (attempt + 1))
                time.sleep(4)
                tok = wait_turnstile(pg, timeout=60)
                if not tok:
                    break
            if 'success' not in (reg.get('text') or ''):
                log('  register отклонён: %s' % (reg.get('text') or '')[-200:])
                rec['result']='reg_fail:'+(reg.get('text') or '')[-90:]
                return rec
            m=re.search(r'"userId":"([^"]+)"', reg['text'])
            if m: rec['uid']=m.group(1)
            log('  зарегистрирован: %s' % (rec.get('uid') or '?'))
            link=get_verify_link(mail)
            if not link: rec['result']='no_verify';return rec

            pg.goto(link,timeout=60000);time.sleep(8)
            # ── логин: Server Action с ОТДЕЛЬНЫМ токеном ─────────────────────
            # 🪤 Turnstile-токен одноразовый и привязан к action: signup-токен для
            # login не годится (AUTH_TURNSTILE_VERIFICATION_FAILED). Форма Login
            # рисует СВОЙ виджет с action='login' — берём токен оттуда.
            pg.goto('https://gazai.ai/en',timeout=60000);time.sleep(8)
            pg.evaluate(OPEN_SIGNUP_JS);time.sleep(5)
            pg.evaluate(OPEN_SIGNUP_STEP2);time.sleep(4)
            pg.evaluate("""()=>{const b=[...document.querySelectorAll('[role=dialog] button,[role=dialog] a')].find(e=>/^login$/i.test((e.innerText||'').trim()));if(b)b.click();}""")
            time.sleep(4)
            try:
                pg.fill('[role=dialog] input[type=email]',alias)
                pg.fill('[role=dialog] input[type=password]',passwd)
            except Exception: pass
            tok2 = wait_turnstile(pg, timeout=70)
            log('  turnstile(login): токен %d символов' % len(tok2))
            lg = js_action(pg, LOGIN_ACTION,
                           [{'email':alias,'password':passwd},'/en','en',tok2])
            if 'session-token' not in str(pg.context.cookies('https://gazai.ai')):
                log('  login: %s' % (lg.get('text') or '')[-180:])
            def wait_login(timeout=45):
                t0=time.time()
                while time.time()-t0<timeout:
                    try:
                        ck=[c['value'] for c in pg.context.cookies('https://gazai.ai') if c['name']=='__Secure-authjs.session-token']
                        if ck: return ck[0]
                    except Exception: pass
                    time.sleep(3)
                return None
            st=wait_login()
            if not st:
                rec['result']='no_session';return rec
            try:
                me=pg.evaluate("fetch('/api/me',{credentials:'include'}).then(r=>r.json())")
            except Exception:
                me={}
            try:
                bal=pg.evaluate("fetch('/api/me/token-balance',{credentials:'include'}).then(r=>r.json())")
            except Exception:
                bal={}
            cookies=pg.context.cookies('https://gazai.ai')
            rec.update({'result':'ok','uid':me.get('id'),'balance':bal,'session':st,'cookies':cookies})
    except Exception as e:
        rec['result']='crash:'+type(e).__name__+':'+str(e)[:80]
    return rec

N=int(sys.argv[1]) if len(sys.argv)>1 else 1
start=int(sys.argv[2]) if len(sys.argv)>2 else 10
# 🪤 Один прокси на одну регу, без повторов: площадка лимитирует по IP, и второй
# аккаунт с того же адреса — это уже палево. Раздача строго по индексу прогона,
# поэтому пачка больше списка идёт напрямую ТОЛЬКО хвостом и об этом говорит вслух.
#
# 🪤 Публичный прокси умирает МЕЖДУ проверкой и запуском: замер 01.12 показал
# `NS_ERROR_UNKNOWN_HOST` на адресе, который за минуту до этого отдавал 200 до
# gazai.ai. Поэтому каждый аккаунт получает ДО ТРЁХ попыток, каждая на СВОЁМ
# следующем адресе из списка; уже испробованный адрес не возвращается. Так прогон
# не теряет аккаунт из-за одного сдохшего выхода, и при этом два аккаунта никогда
# не идут через один IP.
def main():
    """Прогон целиком. Вынесено в функцию: импорт модуля (диагностика, тесты)
    не должен запускать ферму — иначе любой `import gazai_farm` начинает регать."""
    PROXIES=read_proxies(os.environ.get('GAZAI_PROXIES',''))
    if os.environ.get('GAZAI_NO_PROXY')=='1': PROXIES=[]
    MAX_TRIES=int(os.environ.get('GAZAI_TRIES','6'))
    log('прокси: %d в списке, аккаунтов %d' % (len(PROXIES), N))
    if not PROXIES: log('⚠ прокси нет — иду с домашнего IP, для пачки это палево')

    used=0   # сколько адресов из списка уже израсходовано
    for i in range(start,start+N):
        rec=None
        # 🪤 Ящик — СВОЙ на каждый аккаунт, и он создаётся ДО браузера: письмо может
        # прийти на любой адрес, а провайдер должен быть жив, когда до него дойдёт дело.
        mail=None
        try:
            # Провайдер хаба возвращает готовый ящик: адрес + токен для опроса.
            mail=mail_open()
            log('аккаунт %d: ящик %s (%s)' % (i, mail['addr'], mail['provider']))
        except Exception as e:
            log('аккаунт %d: ящик не получен (%s)' % (i, str(e)[:80]))
            rec={'email':'','result':'no_mailbox'}
        try:
            if rec is None and PROXIES:
                # Пробуем до MAX_TRIES адресов, начиная с первого неиспользованного.
                for attempt in range(MAX_TRIES):
                    if used>=len(PROXIES):
                        log('⚠ прокси кончились — аккаунт %d остаётся без выхода' % i); break
                    proxy=PROXIES[used]; used+=1
                    if not proxy_alive(proxy):
                        log('  %s не отвечает на пробу — беру следующий' % proxy.split('@')[-1]); continue
                    log('аккаунт %d: попытка %d через %s' % (i, attempt+1, proxy.split('@')[-1]))
                    rec=reg_one(i,proxy,mail)
                    # 🪤 Два разных отказа, оба про IP, а не про аккаунт:
                    #   1. сеть не дотянулась — `NS_ERROR_UNKNOWN_HOST`/`ERR_*`/таймаут (адрес умер);
                    #   2. `reg_fail` с нетронутой формой — страница загрузилась, а Submit не прошёл
                    #      (выход в чёрном списке площадки либо форма не догрузилась через туннель).
                    # Замер 01.12: адрес 103.9.185.113 дал reg_fail, а 204.8.189.118 с той же
                    # машины и того же сценария — живой аккаунт с 100 кредитами. Поэтому оба
                    # случая ведут к следующему адресу, а не закрывают прогон.
                    r=rec['result'] or ''
                    bad_net = 'crash:' in r and ('UNKNOWN_HOST' in r or 'ERR_' in r or 'Timeout' in r or 'timeout' in r)
                    bad_form = r.startswith('reg_fail')
                    if bad_net or bad_form:
                        log('  прокси не дал реги (%s) — беру следующий' % r[:60]); continue
                    break
            elif rec is None:
                rec=reg_one(i,None,mail)
        finally:
            # ящик одноразовый: закрывать нечего, но оставляем вызов ради симметрии
            # (если провайдер когда-нибудь потребует уборки — место готово)
            try: mail_close(mail)
            except Exception: pass
        if rec is None: rec={'email':'','result':'no_proxy_left'}
        # 🪤 Запись в банк: до этой правки ферма только ПЕЧАТАЛА результат, и аккаунты
        # приходилось переносить руками. Пишем ВСЕГДА — и удачи, и отказы: по журналу
        # видно, какие отказы повторяются, и добор (refill) читает именно этот файл.
        try:
            with open(BANK,'a',encoding='utf-8',newline='\n') as f:
                f.write(json.dumps(rec,ensure_ascii=False)+'\n')
        except Exception as e:
            log('банк не записан: %s' % str(e)[:80])

    print('DONE',flush=True)


if __name__ == '__main__':
    main()
