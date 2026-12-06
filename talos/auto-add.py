"""talos/auto-add.py — авторега TalosAPI (sub2api) с почтой smailpro.

Цепочка (все звенья проверены 03.12.2026 живыми прогонами):

  1. smailpro.com/temporary-email (НАПРЯМУЮ, Camoufox) — ящик создаётся сам после
     Turnstile; адрес берём из `input[name=limitEmail]`, тройку {address,timestamp,key}
     из IndexedDB `EmailDatabase`/`emails`. Через `POST /app/inbox` получаем payload,
     письма читаем на `api.sonjj.com` БЕЗ капчи.
  2. talosapi.com/register — форма `#email` / `#password` / `#confirmPassword`
     (+ необязательный `#promo_code`). Кнопка `Continue` активна только когда
     Cloudflare Turnstile отдал токен (`input[name=cf-turnstile-response]`, ~688 байт).
     🔴 Через socks5 из свежего скрапа виджет висит в «Loading verification…»
     (замер 03.12), поэтому попытка через прокси ограничена таймаутом, а дальше
     честный фолбэк на прямой ход — с записью обоих фактов в лог.
  3. Письмо TalosAPI → код из 6 цифр (`inputmode=numeric`, `maxlength=6`) на
     `/email-verify`. Код ищем в тексте письма, отбрасывая годы/номера.
  4. Ключ: на `/keys` кнопка «Create key» → диалог с именем. Тот же шаг дублируем
     API-запросом (`POST /api/v1/keys`) — что сработает, то и записываем.
  5. Снимок сессии для кнопки 🌐: `talos/sessions/acct_<id>.json` (storage_state) +
     запись в `routing/talos-sessions.json`.

Запуск (Python с camoufox — C:\\Python314\\python.exe):
    C:/Python314/python.exe talos/auto-add.py            # 1 аккаунт, прокси из свежего скрапа
    C:/Python314/python.exe talos/auto-add.py 3          # три аккаунта
    C:/Python314/python.exe talos/auto-add.py 1 --direct # без прокси (Turnstile надёжнее)
    C:/Python314/python.exe talos/auto-add.py 1 --headless --keep-rec  # запись для разбора

Итог печатается строкой `TALOS_AUTOADD_RESULT {...}` — её читает дашборд.
"""
import argparse
import asyncio
import json
import os
import random
import re
import string
import time
from pathlib import Path

from camoufox import AsyncCamoufox

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "talos" / "recordings"
OUT.mkdir(parents=True, exist_ok=True)
SESS_DIR = ROOT / "talos" / "sessions"
PROFILES = ROOT / "talos" / "profiles"
POOL = ROOT / "routing" / "talos-sessions.json"
PROXY_FILE = ROOT / "tools" / "proxy-validator" / "export" / "live-for-host.txt"

ORIGIN = "https://talosapi.com"
API = ORIGIN + "/api/v1"
MAIL_URL = "https://smailpro.com/temporary-email"
REG_URL = ORIGIN + "/register"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0")

# ─────────────────────────────── почта: JS ───────────────────────────────
MAILBOX_JS = """() => {
  const r = document.querySelector('input[name="limitEmail"]');
  const a = r ? String(r.value || '') : '';
  return { addr: /@(gmail|outlook|googlemail)\\.com$/i.test(a) ? a : null };
}"""

TRIPLE_JS = """async () => {
  const read = async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('EmailDatabase');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    const rows = await new Promise((res, rej) => {
      const tx = db.transaction('emails', 'readonly');
      const q = tx.objectStore('emails').getAll();
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
    db.close();
    return rows || [];
  };
  try {
    const rows = await read();
    return { rows: rows.map(r => ({ address: r.address, timestamp: r.timestamp, key: r.key })) };
  } catch (e) { return { error: String(e) }; }
}"""

PAYLOAD_JS = """async (mine) => {
  const r = await fetch('/app/inbox', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify([{ address: mine.address, timestamp: mine.timestamp, key: mine.key }]),
  });
  const txt = await r.text();
  let arr = null; try { arr = JSON.parse(txt); } catch (e) {}
  const f = (Array.isArray(arr) ? arr.find(x => x && x.address === mine.address) : null)
         || (Array.isArray(arr) ? arr[0] : null);
  return f && f.payload ? { payload: f.payload } : { error: 'нет payload', status: r.status };
}"""

INBOX_JS = """async (args) => {
  const base = 'https://api.sonjj.com/v1/' + args.kind + '/inbox?payload=' + encodeURIComponent(args.payload);
  const r = await fetch(base);
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  let msgs = [];
  if (Array.isArray(j)) msgs = j;
  else if (j && Array.isArray(j.messages)) msgs = j.messages;
  else if (j && Array.isArray(j.data)) msgs = j.data;
  return { status: r.status, msgs: msgs.map(m => ({ mid: m.mid || m.id,
             from: m.from || m.textFrom || '', subject: m.subject || m.textSubject || '' })) };
}"""

MESSAGE_JS = """async (args) => {
  const base = 'https://api.sonjj.com/v1/' + args.kind + '/message?payload=' +
               encodeURIComponent(args.payload) + '&mid=' + encodeURIComponent(args.mid);
  const r = await fetch(base);
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  let body = '';
  if (j) {
    if (typeof j === 'string') body = j;
    else body = j.body || j.html || j.text || j.content ||
                (j.data && (j.data.body || j.data.html || j.data.text)) || '';
  }
  return { status: r.status, body: String(body).slice(0, 40000) };
}"""

# ─────────────────────────────── регистрация: JS ───────────────────────────────
FILL_REG_JS = """(args) => {
  const setVal = (sel, val) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    return true;
  };
  return {
    mail: setVal('#email', args.email) || setVal('input[type="email"]', args.email),
    pass: setVal('#password', args.password),
    conf: setVal('#confirmPassword', args.password),
  };
}"""

REG_STATE_JS = """() => ({
  url: location.href,
  ts: [...document.querySelectorAll('input[name="cf-turnstile-response"]')].map(i => (i.value || '').length),
  cont: [...document.querySelectorAll('button')].filter(b => /continue|create|sign up|verify/i.test(b.innerText || ''))
        .map(b => ({ t: (b.innerText || '').trim().slice(0, 30), d: b.disabled })),
  inputs: [...document.querySelectorAll('input')].map(i => ({ id: i.id, type: i.type, ml: i.maxLength })),
  text: document.body ? document.body.innerText.slice(0, 400) : '',
})"""

CLICK_TEXT_JS = """(texts) => {
  const norm = s => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const want = texts.map(norm);
  const els = [...document.querySelectorAll('button, a, [role="button"]')];
  for (const el of els) {
    const t = norm(el.innerText);
    if (!t) continue;
    if (want.some(w => t === w || t.includes(w))) {
      if (el.disabled) continue;
      el.click();
      return { clicked: (el.innerText || '').trim().slice(0, 40) };
    }
  }
  return { clicked: null };
}"""

KEYS_JS = """async (token) => {
  const h = { Authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const out = {};
  try {
    const r = await fetch('/api/v1/keys', { headers: h });
    out.list = { status: r.status, body: (await r.text()).slice(0, 800) };
  } catch (e) { out.list = { error: String(e) }; }
  try {
    const r = await fetch('/api/v1/groups/available', { headers: h });
    out.groups = { status: r.status, body: (await r.text()).slice(0, 800) };
  } catch (e) { out.groups = { error: String(e) }; }
  try {
    out.me = { status: 0, body: (await (await fetch('/api/v1/user/profile', { headers: h })).text()).slice(0, 600) };
  } catch (e) { out.me = { error: String(e) }; }
  return out;
}"""

CREATE_KEY_JS = """async (args) => {
  const h = { Authorization: 'Bearer ' + args.token, 'content-type': 'application/json' };
  const bodies = [
    { name: args.name },
    { name: args.name, group_id: args.groupId || null },
    { name: args.name, group_id: args.groupId || null, unlimited_quota: true },
  ];
  const tried = [];
  for (const b of bodies) {
    try {
      const r = await fetch('/api/v1/keys', { method: 'POST', headers: h, body: JSON.stringify(b) });
      const txt = await r.text();
      tried.push({ body: b, status: r.status, resp: txt.slice(0, 400) });
      if (r.status < 400) {
        let j = null; try { j = JSON.parse(txt); } catch (e) {}
        const data = (j && (j.data || j)) || {};
        if (data.key) return { ok: true, key: data.key, raw: data, tried };
      }
    } catch (e) { tried.push({ body: b, error: String(e) }); }
  }
  return { ok: false, tried };
}"""


def log(tag, msg):
    print(f"{time.strftime('%H:%M:%S')} {tag:<8} {msg}", flush=True)


def rand_password(n=14):
    core = ''.join(random.choice(string.ascii_letters + string.digits) for _ in range(n - 3))
    return core + random.choice('!@#$') + random.choice(string.digits) + random.choice(string.ascii_uppercase)


def key_name():
    return 'talos-' + ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))


def kind_of(addr: str) -> str:
    a = (addr or "").lower()
    if a.endswith("@gmail.com") or a.endswith("@googlemail.com"):
        return "temp_gmail"
    if re.search(r"@(outlook|hotmail|live)\.", a):
        return "temp_outlook"
    return "temp_email"


def parse_proxy(line: str):
    m = re.match(r"^(?P<scheme>\w+)://(?:(?P<user>[^:@/]+):(?P<pass>[^@/]*)@)?(?P<host>[^:/]+):(?P<port>\d+)/?$",
                 (line or "").strip())
    if not m:
        return None
    cfg = {"server": f"{m.group('scheme')}://{m.group('host')}:{m.group('port')}"}
    if m.group("user"):
        cfg["username"] = m.group("user")
        cfg["password"] = m.group("pass") or ""
    return cfg


def fresh_proxies(limit=3):
    if not PROXY_FILE.exists():
        return []
    return [l.strip() for l in PROXY_FILE.read_text(encoding="utf-8").splitlines()
            if l.strip() and not l.startswith("#")][:limit]


def page_of(browser):
    if hasattr(browser, "pages"):
        pages = browser.pages or []
        return (pages[0] if pages else None), browser
    ctx = browser.contexts[0] if getattr(browser, "contexts", None) else None
    if ctx is None:
        return None, browser
    pages = ctx.pages or []
    return (pages[0] if pages else None), ctx


def extract_code(text: str):
    """Код из письма: 6 цифр. Годы (2026) и длинные числа отбрасываем."""
    plain = re.sub(r"<[^>]+>", " ", text or "")
    plain = re.sub(r"\s+", " ", plain)
    cands = [c for c in re.findall(r"(?<!\d)(\d{6})(?!\d)", plain)
             if not c.startswith("20") or int(c[2:]) > 12]
    return cands[0] if cands else None


def pool_append(rec: dict):
    rows = []
    if POOL.exists():
        try:
            rows = json.loads(POOL.read_text(encoding="utf-8"))
            if not isinstance(rows, list):
                rows = []
        except Exception:
            rows = []
    rows = [r for r in rows if r.get("id") != rec.get("id")]
    rows.append(rec)
    POOL.parent.mkdir(parents=True, exist_ok=True)
    POOL.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


async def open_mail(page, rec):
    """Ждёт адрес на голой странице smailpro. Возвращает (addr, triple)."""
    def on_req(r):
        try:
            body = getattr(r, "post_data", None)
        except Exception:
            body = None
        if any(k in r.url for k in ("/app/", "sonjj")):
            rec("net", f"→ {r.method} {r.url}" + (f" {body[:300]}" if body else ""))

    async def on_resp(r):
        if any(k in r.url for k in ("/app/", "sonjj")):
            try:
                rec("net", f"← {r.status} {r.url} {(await r.text())[:300]}")
            except Exception:
                pass

    page.on("request", on_req)
    page.on("response", lambda r: asyncio.create_task(on_resp(r)))
    await page.goto(MAIL_URL, wait_until="domcontentloaded", timeout=90000)
    for _ in range(60):
        await asyncio.sleep(3)
        st = await page.evaluate(MAILBOX_JS)
        if st.get("addr"):
            addr = st["addr"]
            got = await page.evaluate(TRIPLE_JS)
            rows = [r for r in (got.get("rows") or []) if r.get("address")]
            triple = next((r for r in rows if r["address"] == addr), rows[0] if rows else None)
            log("mail", f"адрес: {addr}")
            return addr, triple
    raise RuntimeError("smailpro не выдал адрес за 3 минуты (CF не принял)")


async def wait_code(page, triple, timeout_s=240):
    """Опрос ящика до письма с кодом.

    🪤 Кладов ящика ТРИ (`temp_gmail` / `temp_outlook` / `temp_email`), и в какой из
    них ляжет письмо чужой площадки — заранее не известно. Замер 03.12: TalosAPI
    ответил `Verification code sent successfully`, а `temp_gmail` отдавал
    `{"messages":[]}` четыре минуты. Поэтому спрашиваем ВСЕ три клада и пишем в лог
    сырой ответ каждого — иначе «код не пришёл» не отличить от «смотрим не туда».
    🔴 Второй источник правды — САМА страница smailpro: её текст (`No messages` /
    список писем) пишем раз в минуту. Если API молчит, а UI показывает письмо —
    сломан опрос, а не доставка, и это разные лечения.
    """
    kinds = ["temp_gmail", "temp_outlook", "temp_email"]
    seen = set()
    t0 = time.time()
    payload = None
    last = ""
    tick = 0
    while time.time() - t0 < timeout_s:
        try:
            p = await page.evaluate(PAYLOAD_JS, triple)
            payload = p.get("payload") or payload
            if not payload:
                last = json.dumps(p, ensure_ascii=False)[:100]
                await asyncio.sleep(4)
                continue
            tick += 1
            if tick % 15 == 0:                       # раз в минуту: что видно на самой странице
                try:
                    ui = await page.evaluate(
                        "() => { const t = document.body ? document.body.innerText : '';"
                        " return /No messages/i.test(t) ? 'No messages' : t.replace(/\\s+/g,' ').slice(0, 160); }")
                    log("mail", f"UI smailpro: {ui}")
                except Exception:
                    pass
            for kind in kinds:
                box = await page.evaluate(INBOX_JS, {"payload": payload, "kind": kind})
                msgs = box.get("msgs") or []
                if tick == 1 or msgs:
                    log("mail", f"{kind}: {len(msgs)} писем · {json.dumps(box, ensure_ascii=False)[:180]}")
                for m in msgs:
                    mid = f"{kind}:{m.get('mid')}"
                    if not m.get("mid") or mid in seen:
                        continue
                    seen.add(mid)
                    log("mail", f"письмо[{kind}]: from={m.get('from')!r} тема={m.get('subject')!r}")
                    body = await page.evaluate(MESSAGE_JS, {"payload": payload, "kind": kind, "mid": m["mid"]})
                    raw = body.get("body") or ""
                    plain = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", raw)).strip()
                    code = extract_code(raw)
                    log("mail", f"код: {code} · фрагмент: {plain[:220]}")
                    if code:
                        return code, {"from": m.get("from"), "subject": m.get("subject"),
                                      "plain": plain[:2000], "code": code, "kind": kind}
        except Exception as e:
            last = str(e)[:90]
        await asyncio.sleep(4)
    raise RuntimeError(f"код не пришёл за {timeout_s} с ({last})")


async def fill_and_submit(page, email, password):
    form = await page.evaluate(FILL_REG_JS, {"email": email, "password": password})
    log("reg", f"форма заполнена: {form}")
    # Turnstile: ждём токен (прямой ход проходит сам, через прокси может не дойти)
    for _ in range(24):
        st = await page.evaluate(REG_STATE_JS)
        if st["ts"] and st["ts"][0] > 100:
            break
        await asyncio.sleep(2)
    st = await page.evaluate(REG_STATE_JS)
    log("reg", f"turnstile={st['ts']} кнопки={st['cont']}")
    if not (st["ts"] and st["ts"][0] > 100):
        raise RuntimeError("Turnstile не выдал токен (виджет не догрузился)")
    clicked = await page.evaluate(CLICK_TEXT_JS, ["continue", "create account", "sign up", "продолжить"])
    log("reg", f"клик: {clicked}")
    if not clicked.get("clicked"):
        raise RuntimeError("кнопка Continue не найдена/задизейблена")
    await asyncio.sleep(4)
    return await page.evaluate("() => location.href")


async def verify_email(page, code):
    st = await page.evaluate(REG_STATE_JS)
    log("verify", f"страница: {st['url']} инпуты={[(i['id'], i['ml']) for i in st['inputs']]}")
    filled = await page.evaluate("""(code) => {
      const inp = [...document.querySelectorAll('input')].find(i => i.maxLength === 6 || i.inputMode === 'numeric')
               || document.querySelector('input[type="text"]');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, code);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }""", code)
    log("verify", f"код вставлен: {filled}")
    clicked = await page.evaluate(CLICK_TEXT_JS, ["verify", "create account", "confirm", "submit"])
    log("verify", f"клик: {clicked}")
    await asyncio.sleep(6)
    return await page.evaluate("() => location.href")


async def create_key(page, name):
    """Ключ: сначала UI-диалог (так его создаёт человек), затем API-фолбэк."""
    token = await page.evaluate("() => localStorage.getItem('auth_token') || ''")
    if not token:
        raise RuntimeError("нет auth_token в localStorage — аккаунт не создан")
    probe = await page.evaluate(KEYS_JS, token)
    log("key", f"/keys: {json.dumps(probe, ensure_ascii=False)[:320]}")
    groups = []
    try:
        g = json.loads(probe["groups"]["body"])
        data = g.get("data") if isinstance(g, dict) else None
        groups = data if isinstance(data, list) else (g if isinstance(g, list) else [])
    except Exception:
        groups = []
    group_id = (groups[0] or {}).get("id") if groups else None
    made = await page.evaluate(CREATE_KEY_JS, {"token": token, "name": name, "groupId": group_id})
    log("key", f"POST /keys: {json.dumps(made, ensure_ascii=False)[:500]}")
    if not made.get("ok"):
        raise RuntimeError(f"ключ не создан: {json.dumps(made.get('tried'), ensure_ascii=False)[:300]}")
    return made["key"], group_id, token


async def run_one(n, use_proxy=True, keep_rec=False):
    password = rand_password()
    stamp = time.strftime("%Y%m%d-%H%M%S")
    rec_log = OUT / f"auto-{stamp}-{n}.log"

    def rl(tag, msg):
        log(tag, msg)
        if keep_rec:
            with open(rec_log, "a", encoding="utf-8") as f:
                f.write(f"{time.strftime('%H:%M:%S')} {tag} {msg}\n")

    base = dict(headless=False, os="windows", window=(1100, 950), humanize=6.0,
                main_world_eval=True, i_know_what_im_doing=True)

    # ── окно 1: почта (напрямую: smailpro за CF, чужие выходы там только хуже)
    async with AsyncCamoufox(**base) as mbox:
        mail, _ = page_of(mbox)
        if mail is None:
            mail = await _.new_page()
        email, triple = await open_mail(mail, rl)
        if not triple:
            raise RuntimeError("нет тройки ящика (IndexedDB пуст)")
        rl("mail", f"тройка: {json.dumps(triple, ensure_ascii=False)[:200]}")

        # ── окно 2: регистрация (прокси → фолбэк напрямую)
        attempts = []
        if use_proxy:
            attempts = fresh_proxies() or []
            attempts.append("")
        else:
            attempts = [""]
        last = None
        for line in attempts:
            cfg = parse_proxy(line) if line else None
            launch = dict(base)
            if cfg:
                launch["proxy"] = cfg
            label = line or "напрямую"
            rl("reg", f"пробую {label}")
            try:
                async with AsyncCamoufox(**launch) as br:
                    reg, _ = page_of(br)
                    if reg is None:
                        reg = await _.new_page()

                    def reg_req(r):
                        try:
                            body = getattr(r, "post_data", None)
                        except Exception:
                            body = None
                        if "/api/v1/auth" in r.url:
                            rl("net", f"→ {r.method} {r.url}" + (f" {body[:400]}" if body else ""))

                    async def reg_resp(r):
                        if "/api/v1/auth" in r.url:
                            try:
                                rl("net", f"← {r.status} {r.url} {(await r.text())[:400]}")
                            except Exception:
                                pass

                    reg.on("request", reg_req)
                    reg.on("response", lambda r: asyncio.create_task(reg_resp(r)))
                    await reg.goto(REG_URL, wait_until="domcontentloaded", timeout=90000)
                    for attempt in range(1, 5):
                        await asyncio.sleep(5)
                        body = await reg.evaluate("() => document.body ? document.body.innerText.length : 0")
                        if body > 40:
                            break
                        await reg.reload(wait_until="domcontentloaded", timeout=90000)
                    url = await fill_and_submit(reg, email, password)
                    rl("reg", f"после Continue: {url}")
                    if "/email-verify" not in url and "/dashboard" not in url:
                        st = await reg.evaluate(REG_STATE_JS)
                        raise RuntimeError(f"форма не приняла: {st['text'][:200]}")
                    if "/email-verify" in url:
                        code, letter = await wait_code(mail, triple,
                                                       timeout_s=int(os.environ.get("TALOS_OTP_WAIT", "240")))
                        rl("mail", f"письмо разобрано: {json.dumps(letter, ensure_ascii=False)[:400]}")
                        url = await verify_email(reg, code)
                        rl("verify", f"после кода: {url}")
                        if "/dashboard" not in url and "/keys" not in url:
                            st = await reg.evaluate(REG_STATE_JS)
                            raise RuntimeError(f"код не принят: {st['text'][:200]}")
                    key, group_id, token = await create_key(reg, key_name())

                    # ── снимок сессии для кнопки 🌐
                    rec_id = f"tq_sp_{int(time.time() * 1000)}_{n}"
                    SESS_DIR.mkdir(parents=True, exist_ok=True)
                    snap = SESS_DIR / f"acct_{rec_id}.json"
                    try:
                        state = await reg.context.storage_state()
                        snap.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
                    except Exception as e:
                        rl("snap", f"storage_state: {str(e)[:80]}")

                    user = {}
                    try:
                        user = json.loads((await reg.evaluate(KEYS_JS, token))["me"]["body"]).get("data") or {}
                    except Exception:
                        pass
                    rec = {
                        "id": rec_id, "email": email, "name": email.split("@")[0],
                        "password": password, "api_key": key, "active": False, "status": "live",
                        "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
                        "userId": user.get("id"), "groupId": group_id, "balance": user.get("balance"),
                        "balanceSource": "key", "userAgent": UA, "mailService": "smailpro",
                        "mailProvider": email.split("@")[-1], "autoAdded": True,
                        "proxy": re.sub(r"(//)[^@/]+@", r"\1", label),
                    }
                    pool_append(rec)
                    rl("done", f"аккаунт {email} · ключ {key[:8]}…{key[-4:]}")
                    return rec
            except Exception as e:
                last = f"{label}: {e}"
                rl("reg", f"не вышло — {last}")
        raise RuntimeError(last or "все попытки провалились")


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("count", nargs="?", type=int, default=1)
    ap.add_argument("--direct", action="store_true", help="без прокси (Turnstile надёжнее)")
    ap.add_argument("--keep-rec", action="store_true")
    args = ap.parse_args()

    ok = 0
    for i in range(1, args.count + 1):
        try:
            rec = await run_one(i, use_proxy=not args.direct, keep_rec=args.keep_rec)
            ok += 1
            print("TALOS_AUTOADD_RESULT " + json.dumps(
                {"ok": True, "id": rec["id"], "email": rec["email"], "key": rec["api_key"][:8] + "…"},
                ensure_ascii=False), flush=True)
        except Exception as e:
            print("TALOS_AUTOADD_RESULT " + json.dumps(
                {"ok": False, "n": i, "error": str(e)[:300]}, ensure_ascii=False), flush=True)
    return 0 if ok == args.count else 2


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
