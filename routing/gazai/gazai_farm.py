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

def mail_open():
    """Поднять процесс-ящик SmailPro и создать временный @gmail.com.

    🪤 Почему не IMAP. Своей почты у фермы нет, а покупать/держать донора с
    app-password значит зависеть от чужого ящика: пароли приложений отзываются, и
    прогон встаёт (`no_verify`). SmailPro выдаёт НАСТОЯЩИЙ @gmail.com за ~40 с и
    без капчи (замер 02.12: 0 кликов CF), а gazai его принимает.

    🪤 IP ящика и IP регистрации независимы и это НЕ палево: smailpro и gazai — разные
    сайты, gazai про smailpro не знает ничего. Прокси нужен только для регистрации.
    """
    import subprocess
    proc = subprocess.Popen([sys.executable, '-u', MAIL_HELPER, '--serve', '-'],
                            cwd=os.path.dirname(MAIL_HELPER),
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, encoding='utf-8', bufsize=1,
                            env={**os.environ, 'PYTHONIOENCODING': 'utf-8'})
    # готовность ящика приходит отдельной строкой, до неё stdin ещё не читают
    t0=time.time()
    while time.time()-t0 < 300:
        line = proc.stdout.readline()
        if not line: break
        # 🪤 Процесс-ящик печатает строки с CRLF: json.loads на них падает
        # «Expecting ',' delimiter» и выглядит это как битый ответ, а не как перевод строки.
        try: d=json.loads(line.strip())
        except Exception: continue
        if d.get('ready'): return proc
        if d.get('ok') is False: raise RuntimeError('smailpro: '+str(d.get('error'))[:120])
    raise RuntimeError('smailpro не поднялся за 300 с')

def mail_ask(proc, **cmd):
    """Одна JSON-строка в процесс-ящик, один JSON-ответ обратно.

    🪤 stdout процесса СМЕШАН: модуль печатает туда же человеческий лог
    (`[01:20:44] smailpro: открываю голую страницу…`), и json.loads на такой строке
    падает «Expecting ',' delimiter: char 2» — а выглядит это как битый ответ ящика.
    Поэтому читаем до первой строки, которая парсится, и отдаём только её.
    """
    proc.stdin.write(json.dumps(cmd, ensure_ascii=False) + chr(10)); proc.stdin.flush()
    t0=time.time()
    while time.time()-t0 < 420:
        line = proc.stdout.readline()
        if not line: raise RuntimeError('smailpro закрылся')
        s = line.strip()
        if not s or s[0] != '{': continue          # человеческий лог — мимо
        try: return json.loads(s)
        except Exception: continue
    raise RuntimeError('smailpro: ответа на %r нет' % (cmd.get('cmd'),))


def get_verify_link(proc, maxwait=300):
    """Ссылка подтверждения gazai из письма.

    🪤 Штатный `link` в uc_mail_smailpro ищет домен uncensoredlabs, поэтому его
    команду здесь не зовём: нужен свой разбор по gazai.ai. Путь письма ровно тот же —
    inbox → message(mid) → href, и он уже проверен на живом ящике.
    """
    t0=time.time(); seen=set()
    while time.time()-t0 < maxwait:
        time.sleep(6)
        try: box = mail_ask(proc, cmd='inbox')
        except Exception as e:
            log('  mail inbox EXC:', str(e)[:80]); continue
        for m in (box.get('msgs') or []):
            mid=m.get('mid')
            if not mid or mid in seen: continue
            seen.add(mid)
            try: body=(mail_ask(proc, cmd='msg', mid=mid) or {}).get('body') or ''
            except Exception as e:
                log('  mail msg EXC:', str(e)[:80]); continue
            if not body: continue
            links=re.findall(r"https?://[^\s\"'<>)\]]+", __import__("html").unescape(body))
            for l in links:
                if GAZAI_HOST in l and 'new-verification' in l:
                    log('  письмо: ссылка найдена'); return l.rstrip('.,;')
        log('  mail: писем %d, ссылки пока нет (t+%dс)' % (len(box.get('msgs') or []), int(time.time()-t0)))
    return None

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
    kw: dict = {'headless': os.environ.get('GAZAI_HEADLESS','1') != '0',
                    'humanize': True, 'os': ['windows']}
    # 🪤 С прокси geoip обязателен: Camoufox сам предупреждает LeakWarning, что без него
    # часовой пояс и локаль остаются машинными, а IP — чужим. Это ровно та несостыковка,
    # которую ловит антифрод. Без прокси geoip не нужен и только требует extra maxminddb.
    kw['geoip'] = bool(proxy)
    if proxy: kw['proxy']={'server':proxy}
    try:
        with Camoufox(**kw) as fox:
            ctx=fox.new_context() if hasattr(fox,'new_context') else fox
            pg=ctx.new_page()
            pg.goto('https://gazai.ai/en',timeout=90000);time.sleep(10)
            pg.evaluate("()=>{const b=Array.from(document.querySelectorAll('button,a'));const t=b.find(e=>/sign.?in|log.?in/i.test(e.innerText||''));if(t)t.click();}")
            time.sleep(4)
            pg.evaluate("()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button,[role=dialog] a'));const t=b.find(e=>/^email$/i.test((e.innerText||'').trim()));if(t)t.click();}")
            time.sleep(4)
            pg.evaluate("()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button,[role=dialog] a'));const t=b.find(e=>/sign.?up/i.test(e.innerText||''));if(t)t.click();}")
            time.sleep(4)
            # ждём поле name
            try: pg.wait_for_selector('input[name=name]',timeout=20000)
            except Exception:
                rec['result']='no_name_field';return rec
            pg.fill('input[name=name]',name);pg.fill('input[type=email]',alias);pg.fill('input[type=password]',passwd)
            vals=pg.evaluate("Array.from(document.querySelectorAll('input')).map(e=>({n:e.name,v:e.value}))")
            if not all(x['v'] for x in vals if x['n'] in ('name','email','password')):
                rec['result']='fill_fail:'+str(vals);return rec
            # 🪤 Кнопка «Sign up» — type=submit и DISABLED, пока React не провалидировал
            # все три поля (требования к паролю проверяются на лету). Клик по отключённой
            # кнопке молча уходит в никуда: прежний код ждал фиксированные 12 с, получал
            # форму обратно и писал reg_fail. Сначала ждём enabled, потом жмём;
            # requestSubmit() — фолбэк, если кнопку так и не включили.
            try:
                pg.wait_for_function("""()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button')).find(e=>/sign.?up/i.test(e.innerText||'')&&e.type==='submit');return b&&!b.disabled}""",timeout=15000)
            except Exception:
                pass
            pg.evaluate("""()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button')).find(e=>/sign.?up/i.test(e.innerText||'')&&e.type==='submit');if(b&&!b.disabled){b.click();return}const f=document.querySelector('[role=dialog] form');if(f)f.requestSubmit()}""")
            time.sleep(12)
            dlg=pg.evaluate("document.querySelector('[role=dialog]')?document.querySelector('[role=dialog]').innerText:''")
            if 'Successfully registered' not in dlg:
                # 🪤 Форму не приняли — печатаем ЧТО именно было на экране: без этого
                # прогон падал молча в `no_verify`, и причина искалась в почте.
                log('  форма не принята: %r' % dlg[:220])
                rec['result']='reg_fail:'+dlg[:100];return rec
            link=get_verify_link(mail['proc'])
            if not link: rec['result']='no_verify';return rec
            pg.goto(link,timeout=60000);time.sleep(8)
            # логин
            pg.goto('https://gazai.ai/en',timeout=60000);time.sleep(8)
            pg.evaluate("()=>{const b=Array.from(document.querySelectorAll('button,a'));const t=b.find(e=>/sign.?in|log.?in/i.test(e.innerText||''));if(t)t.click();}")
            time.sleep(4)
            pg.evaluate("()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button,[role=dialog] a'));const t=b.find(e=>/^email$/i.test((e.innerText||'').trim()));if(t)t.click();}")
            time.sleep(4)
            pg.fill('input[type=email]',alias);pg.fill('input[type=password]',passwd)
            pg.evaluate("()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button'));const t=b.find(e=>/log.?in|sign.?in/i.test(e.innerText||''));if(t)t.click()}")
            # 🪤 С прокси сервер отвечает медленнее, и Next.js успевает перезагрузить
            # документ, пока мы в нём `evaluate`: `Execution context was destroyed`
            # (замер 01.12, аккаунт 930 — регистрация к этому моменту уже прошла).
            # Поэтому ждём не «12 секунд и упаду», а фактический вход: кука сессии
            # либо приложение, отдавшее `/api/me`. Один и тот же опрос — и сторож
            # готовности, и повтор вместо падения.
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
        mail_proc=mail_open()
        got=mail_ask(mail_proc, cmd='open')
        if not (got or {}).get('ok'):
            raise RuntimeError(str((got or {}).get('error'))[:120])
        mail={'addr':got['addr'],'proc':mail_proc}
        log('аккаунт %d: ящик %s' % (i, mail['addr']))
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
        # ящик закрываем всегда: после адреса он больше не нужен, а процесс держит
        # Camoufox и профиль на диске
        if mail and mail.get('proc'):
            try: mail_ask(mail['proc'], cmd='quit')
            except Exception: pass
            try: mail['proc'].kill()
            except Exception: pass
    if rec is None: rec={'email':'','result':'no_proxy_left'}

print('DONE',flush=True)
