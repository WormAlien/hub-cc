import os,sys,json,time,random,string,imaplib,email,re,secrets
os.environ.setdefault('USERPROFILE','C:/Users/User');os.environ.setdefault('HOMEDRIVE','C:');os.environ.setdefault('HOMEPATH','/Users/User')
from camoufox.sync_api import Camoufox
import urllib.request

BANK=os.environ.get('GAZAI_BANK','gazai_bank.jsonl')
GMAIL=os.environ.get('GAZAI_GMAIL','you@gmail.com');GPASS=os.environ.get('GAZAI_GPASS','')
def cuid(): return 'cmx'+''.join(secrets.choice('abcdefghijklmnopqrstuvwxyz0123456789') for _ in range(21))
def rnd(n): return ''.join(random.choices(string.ascii_lowercase,k=n))
def pw(): return 'Gz'+''.join(random.choices(string.ascii_letters+string.digits,k=10))+'!x'
def get_verify_link(alias,maxwait=240):
    t0=time.time()
    while time.time()-t0<maxwait:
        try:
            M=imaplib.IMAP4_SSL('imap.gmail.com',993);M.login(GMAIL,GPASS)
            for box in ['INBOX','[Gmail]/Spam','[Gmail]/All Mail']:
                try:
                    M.select(box,readonly=True)
                    _,d=M.search(None,'TO',alias)
                    for i in (d[0] or b'').split()[-3:]:
                        _,msg=M.fetch(i,'(RFC822)')
                        m=email.message_from_bytes(msg[0][1])
                        body=''
                        for p in m.walk():
                            if p.get_content_type()=='text/html':
                                try: body+=p.get_payload(decode=True).decode('utf-8','replace')
                                except: pass
                        l=re.findall(r'href=["\']([^"\']*new-verification\?token=[a-f0-9-]+)',body)
                        if l: M.logout();return l[0]
                except Exception: pass
            M.logout()
        except Exception: pass
        time.sleep(10)
    return None

def reg_one(idx):
    alias=f'{GMAIL.split("@")[0]}+gazai{idx}@gmail.com'
    name='reform'+rnd(6);passwd=pw()
    rec={'email':alias,'name':name,'pass':passwd,'result':'?'}
    try:
        with Camoufox(headless=True,humanize=True,geoip=False,os=['windows']) as fox:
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
            pg.evaluate("()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button'));const t=b.find(e=>/sign.?up/i.test(e.innerText||''));if(t)t.click();else{const f=document.querySelector('[role=dialog] form');if(f)f.requestSubmit()}}")
            time.sleep(12)
            dlg=pg.evaluate("document.querySelector('[role=dialog]')?document.querySelector('[role=dialog]').innerText:''")
            if 'Successfully registered' not in dlg:
                rec['result']='reg_fail:'+dlg[:100];return rec
            link=get_verify_link(alias)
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
            time.sleep(12)
            me=pg.evaluate("fetch('/api/me',{credentials:'include'}).then(r=>r.json())")
            bal=pg.evaluate("fetch('/api/me/token-balance',{credentials:'include'}).then(r=>r.json())")
            cookies=pg.context.cookies('https://gazai.ai')
            st=[c['value'] for c in cookies if c['name']=='__Secure-authjs.session-token']
            rec.update({'result':'ok','uid':me.get('id'),'balance':bal,'session':st[0] if st else None,'cookies':cookies})
    except Exception as e:
        rec['result']='crash:'+type(e).__name__+':'+str(e)[:80]
    return rec

N=int(sys.argv[1]) if len(sys.argv)>1 else 1
start=int(sys.argv[2]) if len(sys.argv)>2 else 10
for i in range(start,start+N):
    r=reg_one(i)
    print(json.dumps({k:v for k,v in r.items() if k!='cookies'},ensure_ascii=False))
    with open(BANK,'a') as f: f.write(json.dumps(r,ensure_ascii=False)+'\n')
    time.sleep(2)
print('DONE')
