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
    def pick(self):
        with self.l:
            if not self.acc: self.acc=load_accounts()
            if not self.acc: return None
            a=self.acc[self.i%len(self.acc)];self.i+=1;return a
    def dead(self,session):
        with self.l:
            self.acc=[a for a in self.acc if a['session']!=session]
            BANK.write_text(''.join(json.dumps(a)+'\n' for a in self.acc))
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
            self._j(200,{'object':'list','data':[{'id':m,'object':'model','created':0,'owned_by':'gazai'} for m in MODELS]})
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
            req=json.loads(raw or b'{}')
            model=req.get('model','gazai-banana-2.1')
            prompt=req.get('prompt','a cat')
            size=req.get('size','1024x1024')
            ar={'1024x1024':'1:1','1792x1024':'16:9','1024x1792':'9:16'}.get(size,'1:1')
            count=min(req.get('n',1),4)
            acc=P.pick()
            if not acc: self._j(503,{'error':'no_accounts'});return
            urls=[]
            for _ in range(count):
                gid=create_gen(acc,prompt,model,ar)
                if not gid: raise Exception('create failed')
                r=run_gen(acc,gid,prompt,model,ar)
                urls+=r.get('images') or []
            self._j(200,{'created':int(time.time()),'data':[{'url':u} for u in urls]})
        except urllib.error.HTTPError as e:
            code=e.code;msg=e.read()[:300]
            if code in (401,403): P.dead(acc['session'])
            self._j(code if code>=400 else 502,{'error':'upstream','code':code,'body':msg.decode('utf-8','replace')})
        except Exception as e:
            self._j(502,{'error':type(e).__name__,'msg':str(e)[:200]})

if __name__=='__main__':
    print(f'gazai-shim :{PORT} accounts={len(P.acc)}')
    ThreadingHTTPServer(('127.0.0.1',PORT),H).serve_forever()
