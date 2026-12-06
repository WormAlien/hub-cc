#!/usr/bin/env python3
# gazai-shim: OpenAI-compatible image API over Gazai.ai session cookies.
# Flow: POST /en/generate (Server Action 4031c332..) -> POST /api/image/gemini
# Usage: GET /v1/models | POST /v1/images/generations {model,prompt,size,n}
import json,secrets,urllib.request,urllib.error,time,threading,os,re
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from pathlib import Path

PORT=int(os.environ.get('GAZAI_PORT',48400))
BANK=Path(os.environ.get('GAZAI_BANK','/opt/gazai-shim/bank.jsonl'))
ACTION_CREATE='4031c3328799b7df2c302a8e31d73c79cfb0701ac3'
BASE='https://gazai.ai'

# model -> upstream baseModel. EP: gemini-family -> /api/image/gemini; gpt -> /api/image/openai.
MODELS={
 'gazai-banana-2.1':'gemini-nano-banana-2.1',
 'gazai-banana-2':'gemini-3.1-flash-image-preview',
 'gazai-banana-lite':'gemini-3.1-flash-lite-image',
 'gazai-banana-pro':'gemini-3-pro-image-preview',
 'gazai-banana':'gemini-2.5-flash-image',
 'banana-2.1':'gemini-nano-banana-2.1',
 'nano-banana':'gemini-nano-banana-2.1',
 'nano-banana-pro':'gemini-3-pro-image-preview',
 'nano-banana-lite':'gemini-3.1-flash-lite-image',
 'gazai-gpt-image-2':'gpt-image-2',
 'gazai-gpt-2.5-sunburst':'gpt-image-2.5-sunburst',
 'gazai-gpt-2.5-flare':'gpt-image-2.5-flare',
 'gazai-gpt-2.6-sunburst':'gpt-image-2.6-sunburst',
 'gazai-gpt-2.6-flare':'gpt-image-2.6-flare',
 'gpt-image-2':'gpt-image-2',
 # clean public names (no gazai- ticker)
 'banana':'gemini-2.5-flash-image',
 'banana-lite':'gemini-3.1-flash-lite-image',
 'banana-2':'gemini-3.1-flash-image-preview',
 'banana-2.1':'gemini-nano-banana-2.1',
 'banana-pro':'gemini-3-pro-image-preview',
 'gpt-image-2.6-flare':'gpt-image-2.6-flare',
 'gpt-image-2.6-sunburst':'gpt-image-2.6-sunburst',
 'gpt-image-2.5-flare':'gpt-image-2.5-flare',
 'gpt-image-2.5-sunburst':'gpt-image-2.5-sunburst',
}
def endpoint_for(base):
    return '/api/image/openai' if base.startswith('gpt') else '/api/image/gemini'

# 💰 Цена в кредитах по upstream-модели. Источник — каталог площадки
# (`GET /api/base-models`, поле `tokenCost`). Замер 03.12.
# 🪤 Нужна ДО генерации: без неё запрос уходит на площадку, тратит время и
# возвращает TOKEN_INSUFFICIENT_BALANCE уже после начала работы.
COST={
 'gemini-3.1-flash-lite-image':20,
 'gemini-2.5-flash-image':20,
 'gemini-3.1-flash-image-preview':30,
 'gemini-nano-banana-2.1':35,
 'gemini-3-pro-image-preview':60,
 'gpt-image-2':100,
 'gpt-image-2.5-sunburst':100,
 'gpt-image-2.5-flare':100,
 'gpt-image-2.6-sunburst':100,
 'gpt-image-2.6-flare':100,
}
def cost_of(model):
    """Цена модели в кредитах; None, если модели нет в каталоге (не выдумываем)."""
    base=MODELS.get(model,model) or model
    return COST.get(base)

def load_accounts():
    out=[]
    if BANK.exists():
        for line in BANK.read_text().splitlines():
            line=line.strip()
            if not line: continue
            try: out.append(json.loads(line))
            except: pass
    return [a for a in out if a.get('result')=='ok' and a.get('session')]

class Pool:
    def __init__(self): self.acc=load_accounts();self.i=0;self.l=threading.Lock()
    def pick(self, skip=()):
        """Следующий аккаунт, НЕ входящий в `skip` (уже испробованные в этом запросе).

        🪤 `skip` нужен для ротации: один запрос может перебрать несколько аккаунтов,
        и повторно брать исчерпанный нельзя. Без него `pick()` вернёт тот же адрес
        по кругу, и запрос будет падать на одном и том же балансе.
        """
        with self.l:
            if not self.acc: self.acc=load_accounts()
            if not self.acc: return None
            n=len(self.acc)
            for _ in range(n):
                a=self.acc[self.i%n];self.i+=1
                if a['session'] not in skip: return a
            return None      # все испробованы
    def usable(self, skip=()):
        """Сколько аккаунтов ещё не испробовано."""
        with self.l:
            return sum(1 for a in self.acc if a['session'] not in skip)
    def dead(self,session):
        with self.l:
            # 🪤 НЕ перезаписываем банк целиком. Прежний код писал в файл только
            # живые аккаунты — и одна неудачная генерация стирала из банка ВСЁ
            # остальное: журнал отказов, аккаунты с нулевым балансом и записи,
            # снятые по ложному признаку (USER_BANNED_PAID_ONLY — это блок на
            # генерацию у бесплатных, а не мёртвая сессия). Замер 03.12: банк
            # сократился с 7 аккаунтов до 6 после одного 403.
            # Теперь снимаемый аккаунт помечается как dead прямо в файле, а
            # остальные строки остаются нетронутыми.
            self.acc=[a for a in self.acc if a['session']!=session]
            try:
                if BANK.exists():
                    lines=[]
                    for line in BANK.read_text().splitlines():
                        if not line.strip(): continue
                        try: rec=json.loads(line)
                        except Exception: lines.append(line); continue
                        if rec.get('session')==session:
                            rec['result']='dead'
                            rec.pop('session',None)
                        lines.append(json.dumps(rec,ensure_ascii=False))
                    BANK.write_text('\n'.join(lines)+'\n')
            except Exception:
                pass
    def reload(self):
        with self.l: self.acc=load_accounts()
P=Pool()

def cookie_str(acc):
    ck={c['name']:c['value'] for c in acc['cookies']} if acc.get('cookies') else {'__Secure-authjs.session-token':acc['session']}
    return '; '.join(f'{k}={v}' for k,v in ck.items())

def create_gen(acc,prompt,model,ar='1:1'):
    body=json.dumps([{'type':'illustration','prompt':prompt,'baseModel':MODELS.get(model,model),'extra':json.dumps({'aspectRatio':ar})}],separators=(',',':'))
    r=urllib.request.Request(BASE+'/en/generate',data=body.encode(),headers={
        'Content-Type':'text/plain;charset=UTF-8','Cookie':cookie_str(acc),'User-Agent':'Mozilla/5.0',
        'Next-Action':ACTION_CREATE,'Origin':BASE,'Referer':BASE+'/en/generate'},method='POST')
    resp=urllib.request.urlopen(r,timeout=60)
    txt=resp.read().decode('utf-8','replace')
    m=re.search(r'"id":"(cmx[a-z0-9]+)"',txt)
    return m.group(1) if m else None

def run_gen(acc,genid,prompt,model,ar='1:1'):
    base=MODELS.get(model,model)
    r=urllib.request.Request(BASE+endpoint_for(base),data=json.dumps({
        'prompt':prompt,'model':base,'imageGenerationId':genid,'aspectRatio':ar}).encode(),
        headers={'Content-Type':'application/json','Cookie':cookie_str(acc),'User-Agent':'Mozilla/5.0','Origin':BASE,'Referer':BASE+'/en/generate'},method='POST')
    resp=urllib.request.urlopen(r,timeout=120)
    return json.loads(resp.read())

def balance(acc):
    r=urllib.request.Request(BASE+'/api/me/token-balance',headers={'Cookie':cookie_str(acc),'User-Agent':'Mozilla/5.0'})
    return json.loads(urllib.request.urlopen(r,timeout=20).read())

class H(BaseHTTPRequestHandler):
    def _j(self,code,obj):
        b=json.dumps(obj).encode();self.send_response(code)
        self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(b)));self.end_headers();self.wfile.write(b)
    def log_message(self,*a): pass
    def do_GET(self):
        if self.path in ('/v1/models','/v1/models/'):
            # 💰 Цена в `credits` — необязательное поле OpenAI-схемы, клиенты его игнорируют,
            # а вкладка хаба читает. Без цены «выбор модели» был выбором вслепую.
            self._j(200,{'object':'list','data':[
                {'id':m,'object':'model','created':0,'owned_by':'gazai',
                 'credits':cost_of(m),'upstream':MODELS.get(m)}
                for m in MODELS]})
        elif self.path.startswith('/__gazai/balance'):
            # Кредиты конкретного аккаунта пула для вкладки дашборда: index берётся из bank,
            # session идёт query-параметром (шим куки наружу не отдаёт).
            from urllib.parse import urlparse,parse_qs
            q=parse_qs(urlparse(self.path).query)
            try:
                i=int((q.get('i') or ['0'])[0])
                acc=P.acc[i] if 0<=i<len(P.acc) else None
                if acc is None: self._j(404,{'error':'no_account'}); return
                d=balance(acc)
                cr=None
                for k in ('credits','tokenBalance','balance','tokens'):
                    if isinstance(d.get(k),(int,float)): cr=int(d[k]); break
                self._j(200,{'credits':cr,'raw':d if cr is None else None})
            except urllib.error.HTTPError as e: self._j(e.code,{'error':'HTTP %d'%e.code})
            except Exception as e: self._j(502,{'error':str(e)[:120]})
        elif self.path.startswith('/__gazai/plan'):
            # 🎛 ЧТО БУДЕТ, ЕСЛИ НАЖАТЬ. Отвечает ДО генерации: цена, баланс аккаунта,
            # которым реально пойдёт запрос, и вердикт «хватит / не хватит».
            # Кредитов не тратит: только `GET /api/me/token-balance`.
            # 🪤 Нужна, потому что баланс в UI показывался как «~N картинок» по цене
            # САМОЙ ДЕШЁВОЙ модели — при выборе gpt-image-2 (100cr) это была ложь.
            from urllib.parse import urlparse,parse_qs
            q=parse_qs(urlparse(self.path).query)
            model=(q.get('model') or ['gazai-banana-2.1'])[0]
            price=cost_of(model)
            idx=q.get('i')
            acc=None
            if idx:
                try:
                    i=int(idx[0]); acc=P.acc[i] if 0<=i<len(P.acc) else None
                except ValueError: acc=None
            if acc is None:
                acc=P.pick()
            if acc is None:
                self._j(503,{'ok':False,'error':'empty_pool','model':model,'price':price}); return
            bal=balance(acc)
            cr=None
            for k in ('credits','tokenBalance','balance','tokens'):
                if isinstance(bal.get(k),(int,float)): cr=int(bal[k]); break
            # Вердикт честный: unknown — когда цену модели или баланс не знаем.
            if price is None: verdict='unknown_price'
            elif cr is None: verdict='unknown_balance'
            elif cr>=price: verdict='enough'
            else: verdict='short'
            self._j(200,{'ok':True,'model':model,'price':price,
                         'account':acc.get('email'),'credits':cr,
                         'verdict':verdict,
                         'short_by':(price-cr) if (price is not None and cr is not None and cr<price) else 0,
                         'can_make':(cr//price) if (price and cr is not None) else None})
        elif self.path in ('/healthz','/health'):
            try:
                a=P.pick();bal=balance(a) if a else None
                self._j(200,{'ok':True,'accounts':len(P.acc),'balance':bal})
            except Exception as e: self._j(200,{'ok':True,'accounts':len(P.acc),'err':str(e)[:80]})
        else: self._j(404,{'error':'not_found'})
    def do_POST(self):
        n=int(self.headers.get('Content-Length',0));raw=self.rfile.read(n)
        if self.path not in ('/v1/images/generations','/v1/images/generations/'):
            self._j(404,{'error':'not_found'});return
        try:
            # 🪤 `json.loads(bytes)` в Python 3.6+ ждёт UTF-8 и падает на кириллице,
            # если тело пришло в другой кодировке. Декодируем сами, с заменой битых
            # символов: сообщение об ошибке важнее строгости разбора.
            req=json.loads(raw.decode('utf-8','replace') or '{}')
            model=req.get('model','gazai-banana-2.1')
            prompt=req.get('prompt','a cat')
            size=req.get('size','1024x1024')
            ar={'1024x1024':'1:1','1792x1024':'16:9','1024x1792':'9:16'}.get(size,'1:1')
            count=min(req.get('n',1),4)
            urls=[]

            # 🎛 ПОЛНЫЙ КОНТРОЛЬ, БЕЗ АВТОКОЛБЕКОВ.
            # Прежняя версия молча перебирала аккаунты, пока какой-нибудь не потянет
            # модель. Удобно, но неконтролируемо: не видно, ЧЕЙ аккаунт потрачен, и
            # запрос «на 20 cr» мог уехать на дорогой аккаунт. Теперь:
            #   `account` не задан -> берём первый по кругу и говорим, какой взяли;
            #   `account` задан     -> работаем ТОЛЬКО им, без подмены;
            #   `allow_fallback:true` -> разрешить перебор (прежнее поведение, явно).
            # Баланс проверяем ДО запроса: не хватает — сразу 402 с цифрами,
            # не тратя время на площадку.
            want_acc=req.get('account')
            allow_fb=bool(req.get('allow_fallback',False))
            price=cost_of(model)

            pool=P.acc
            if want_acc:
                chosen=None
                for a in pool:
                    if a.get('email')==want_acc or a.get('name')==want_acc:
                        chosen=a; break
                if chosen is None:
                    self._j(404,{'error':'account_not_found','account':want_acc,
                                 'known':[a.get('email') for a in pool][:20]}); return
            else:
                chosen=P.pick()
                if chosen is None: self._j(503,{'error':'empty_pool'}); return

            # 💰 Предпроверка баланса. Не хватает — 402, и НЕ идём на площадку.
            if price is not None:
                try:
                    b=balance(chosen); cr=None
                    for k in ('credits','tokenBalance','balance','tokens'):
                        if isinstance(b.get(k),(int,float)): cr=int(b[k]); break
                    if cr is not None and cr<price*count:
                        self._j(402,{'error':'insufficient_credits',
                                     'account':chosen.get('email'),
                                     'credits':cr,'need':price*count,'short_by':price*count-cr,
                                     'model':model,'price':price,
                                     'hint':'выбери модель дешевле или другой аккаунт'})
                        return
                except Exception:
                    pass   # площадка не ответила про баланс — не блокируем запрос

            tried=set()
            last_err=None
            queue=[chosen]
            while len(urls) < count:
                acc=queue.pop(0) if queue else None
                if acc is None:
                    if not allow_fb: break        # 🎛 без явного разрешения НЕ перебираем
                    acc=P.pick(skip=tried)
                    if acc is None: break
                if acc['session'] in tried: break
                tried.add(acc['session'])
                done=False
                try:
                    for _ in range(count-len(urls)):
                        gid=create_gen(acc,prompt,model,ar)
                        if not gid: raise Exception('create failed')
                        r=run_gen(acc,gid,prompt,model,ar)
                        got=r.get('images') or []
                        if got: urls+=got; done=True
                        else: break
                    if not done: last_err='пустой ответ'
                except urllib.error.HTTPError as e:
                    code=e.code; body=e.read()[:400].decode('utf-8','replace')
                    last_err='%d %s' % (code, body[:120])
                    # 🪤 401/403 делятся на два разных случая:
                    #   есть код баланса  -> аккаунт беден, НЕ умерщвляем;
                    #   иначе             -> сессия мертва, снимаем.
                    # Раньше здесь стоял `pass`, то есть бедный аккаунт считался живым,
                    # но и в очередь на повтор не попадал — запрос просто падал.
                    if code in (401,403):
                        if 'INSUFFICIENT_BALANCE' in body or 'BANNED_PAID_ONLY' in body:
                            if not allow_fb:
                                self._j(402,{'error':'insufficient_credits',
                                             'account':acc.get('email'),
                                             'model':model,'price':price,
                                             'upstream':body[:150],
                                             'hint':'allow_fallback не задан — подмену аккаунта не делаю'})
                                return
                        else:
                            P.dead(acc['session'])
                except Exception as e:
                    last_err='%s: %s' % (type(e).__name__, str(e)[:100])

            if not urls:
                self._j(502 if tried else 503,
                        {'error':'no_accounts' if not tried else 'upstream',
                         'account':chosen.get('email'),'model':model,'price':price,
                         'tried':len(tried),'last':(last_err or '')[:180]})
                return
            # 🎛 В ответе видно, ЧЕЙ аккаунт потрачен и сколько это стоило.
            self._j(200,{'created':int(time.time()),
                         'data':[{'url':u} for u in urls],
                         'account':chosen.get('email'),
                         'model':model,'price':price,
                         'credits_spent':(price*len(urls)) if price else None})
        except Exception as e:
            self._j(502,{'error':type(e).__name__,'msg':str(e)[:200]})

if __name__=='__main__':
    print(f'gazai-shim :{PORT} accounts={len(P.acc)}')
    ThreadingHTTPServer(('127.0.0.1',PORT),H).serve_forever()
