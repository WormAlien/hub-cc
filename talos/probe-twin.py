"""talos/probe-twin.py — ДВА независимых видимых окна для разведки автореги TalosAPI.

Почему два БРАУЗЕРА, а не две вкладки: свежие скрап-прокси проверены только по
`talosapi.com`; smailpro через них не открывается (`NS_ERROR_CONNECTION_REFUSED`,
замер 03.12 — прокси 80.82.54.243 отказал на smailpro, хотя на talosapi отвечал).
Поэтому почта идёт НАПРЯМУЮ, а регистрация — через прокси.

  окно 1  smailpro.com/temporary-email  — какой адрес выдаётся и что лежит в письме
                                          (от кого, тема, код, формат тела).
  окно 2  talosapi.com/register         — поля формы, Cloudflare Turnstile, что уходит
                                          в /api/v1/auth/register и что приходит.

Лог: `talos/recordings/twin-<штамп>.log` — NET-REQ/NET-RESP (тела для /app/, /auth/,
sonjj), STATE раз в 5 с, NOTE. Итог (адрес, тройка ящика, письма) — `.json` рядом.

Запуск:
    C:/Python314/python.exe talos/probe-twin.py
    C:/Python314/python.exe talos/probe-twin.py --proxy socks5://1.2.3.4:1080
    C:/Python314/python.exe talos/probe-twin.py --proxy-file tools/proxy-validator/export/live-for-host.txt
    C:/Python314/python.exe talos/probe-twin.py --keep 600
"""
import argparse
import asyncio
import json
import re
import time
from pathlib import Path

from camoufox import AsyncCamoufox

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "talos" / "recordings"
OUT.mkdir(parents=True, exist_ok=True)
DEFAULT_PROXY_FILE = ROOT / "tools" / "proxy-validator" / "export" / "live-for-host.txt"

MAIL_URL = "https://smailpro.com/temporary-email"
REG_URL = "https://talosapi.com/register"

MAILBOX_JS = """() => {
  const r = document.querySelector('input[name="limitEmail"]');
  const a = r ? String(r.value || '') : '';
  const t = document.body ? document.body.innerText : '';
  const lim = t.match(/Limit\\s*(\\d+)\\s*\\/\\s*(\\d+)/i);
  return { addr: /@(gmail|outlook|googlemail)\\.com$/i.test(a) ? a : null,
           limit: lim ? lim[0] : null };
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
  return f && f.payload ? { payload: f.payload } : { error: 'нет payload', status: r.status, body: txt.slice(0, 200) };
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
  return { status: r.status, count: msgs.length,
           msgs: msgs.map(m => ({ mid: m.mid || m.id, from: m.from || m.textFrom || '',
                                  subject: m.subject || m.textSubject || '' })),
           raw: txt.slice(0, 400) };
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
  return { status: r.status, body: String(body).slice(0, 20000), raw: txt.slice(0, 500) };
}"""

REG_DOM_JS = """() => {
  const pick = el => ({ tag: el.tagName.toLowerCase(), id: el.id || null,
    name: el.getAttribute('name'), type: el.getAttribute('type'),
    ph: el.getAttribute('placeholder'), href: el.tagName === 'A' ? el.getAttribute('href') : undefined });
  return {
    url: location.href, title: document.title,
    inputs: [...document.querySelectorAll('input, textarea, select')].map(pick),
    buttons: [...document.querySelectorAll('button')]
      .map(b => ({ text: (b.innerText || '').trim().slice(0, 40), disabled: b.disabled })).filter(b => b.text),
    frames: [...document.querySelectorAll('iframe')].map(f => f.src || ''),
    turnstile: [...document.querySelectorAll('input[name="cf-turnstile-response"]')].map(e => (e.value || '').length),
    bodyText: (document.body ? document.body.innerText : '').slice(0, 1500),
  };
}"""


def page_of(browser):
    """Первая страница Camoufox. С `persistent_context=False` это Browser (нет `.pages`)."""
    if hasattr(browser, "pages"):
        pages = browser.pages or []
        return (pages[0] if pages else None), browser
    ctx = browser.contexts[0] if getattr(browser, "contexts", None) else None
    if ctx is None:
        return None, browser
    pages = ctx.pages or []
    return (pages[0] if pages else None), ctx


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


class Recorder:
    def __init__(self, path: Path):
        self.f = open(path, "w", encoding="utf-8")

    def __call__(self, tag, msg):
        line = f"{time.strftime('%H:%M:%S')} {tag:<9} {msg}"
        print(line, flush=True)
        self.f.write(line + "\n")
        self.f.flush()


def attach(page, rec, name):
    def on_req(req):
        try:
            body = getattr(req, "post_data", None)
        except Exception:
            body = None
        rec("NET-REQ", f"[{name}] {req.method} {req.url}" + (f" body={body[:400]}" if body else ""))

    async def on_resp(res):
        note = ""
        if any(k in res.url for k in ("/app/", "/auth/", "sonjj")):
            try:
                note = " body=" + (await res.text())[:600].replace("\n", " ")
            except Exception:
                pass
        rec("NET-RESP", f"[{name}] {res.status} {res.url}{note}")

    page.on("request", on_req)
    page.on("response", lambda r: asyncio.create_task(on_resp(r)))
    page.on("requestfailed", lambda r: rec("NET-FAIL", f"[{name}] {r.url}"))


async def mail_window(rec, keep_s, state):
    """Окно 1: почта напрямую. Адрес, тройка ящика и письма складываются в state."""
    launch = dict(headless=False, os="windows", window=(1000, 900), humanize=6.0,
                  main_world_eval=True, i_know_what_im_doing=True)
    async with AsyncCamoufox(**launch) as browser:
        mail, _ctx = page_of(browser)
        if mail is None:
            mail = await _ctx.new_page()
        attach(mail, rec, "mail")
        await mail.goto(MAIL_URL, wait_until="domcontentloaded", timeout=90000)
        rec("NOTE", "почта: страница загружена, жду адрес")
        for _ in range(60):
            await asyncio.sleep(3)
            st = await mail.evaluate(MAILBOX_JS)
            if st.get("addr"):
                state["addr"] = st["addr"]
                rec("NOTE", f"АДРЕС: {st['addr']} (limit={st.get('limit')})")
                break
            if st.get("limit"):
                rec("NOTE", f"почта: {st['limit']} — челлендж ещё идёт")
        if not state.get("addr"):
            rec("NOTE", "адрес не появился за 3 минуты (CF не принял)")
            return
        got = await mail.evaluate(TRIPLE_JS)
        rows = [r for r in (got.get("rows") or []) if r.get("address")]
        state["triple"] = next((r for r in rows if r["address"] == state["addr"]), rows[0] if rows else None)
        rec("NOTE", "тройка ящика: " + json.dumps(state.get("triple"), ensure_ascii=False)[:300])

        kind = kind_of(state["addr"])
        deadline = time.time() + keep_s
        while time.time() < deadline:
            await asyncio.sleep(4)
            if not state.get("triple"):
                continue
            try:
                p = await mail.evaluate(PAYLOAD_JS, state["triple"])
                payload = p.get("payload")
                if not payload:
                    rec("NOTE", f"payload: {json.dumps(p, ensure_ascii=False)[:150]}")
                    continue
                box = await mail.evaluate(INBOX_JS, {"payload": payload, "kind": kind})
                for m in (box.get("msgs") or []):
                    mid = m.get("mid")
                    if not mid or mid in state["seen"]:
                        continue
                    state["seen"].add(mid)
                    rec("NOTE", f"ПИСЬМО от={m.get('from')!r} тема={m.get('subject')!r} mid={mid}")
                    body = await mail.evaluate(MESSAGE_JS, {"payload": payload, "kind": kind, "mid": mid})
                    text = body.get("body") or ""
                    plain = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text)).strip()
                    rec("NOTE", "ТЕЛО ПИСЬМА: " + plain[:1500])
                    codes = sorted(set(re.findall(r"\b(\d{6})\b", plain)))
                    rec("NOTE", f"кандидаты кода (6 цифр): {codes[:6]}")
                    state["letters"].append({"from": m.get("from"), "subject": m.get("subject"),
                                             "plain": plain[:3000], "codes": codes})
            except Exception as e:
                rec("NOTE", f"опрос почты: {str(e)[:90]}")


async def reg_window(rec, keep_s, proxies):
    """Окно 2: регистрация через прокси, с перебором живых из свежего скрапа."""
    last = None
    for line in (proxies or [""]):
        cfg = parse_proxy(line) if line else None
        launch = dict(headless=False, os="windows", window=(1150, 950), humanize=6.0,
                      main_world_eval=True, i_know_what_im_doing=True)
        if cfg:
            launch["proxy"] = cfg
        rec("NOTE", f"регистрация: пробую {line or 'напрямую'}")
        try:
            async with AsyncCamoufox(**launch) as browser:
                reg, _ctx = page_of(browser)
                if reg is None:
                    reg = await _ctx.new_page()
                attach(reg, rec, "reg")
                await reg.goto(REG_URL, wait_until="domcontentloaded", timeout=90000)
                # 🪤 Через socks5 главный бандл (`index-*.js`, ~196 КБ) успевает отдать 200
                # и оборваться посреди тела (`NET-FAIL`), SPA не стартует и `body` пустой
                # (замер 03.12: `<body>` без единого элемента при `title` из HTML).
                # Лечится перезагрузкой: заголовки отдаются из кеша, бандл дотягивается.
                dom = {}
                for attempt in range(1, 5):
                    try:
                        if attempt > 1:
                            await reg.reload(wait_until="domcontentloaded", timeout=90000)
                        await asyncio.sleep(6)
                        dom = await reg.evaluate(REG_DOM_JS)
                        if len(dom.get("bodyText") or "") > 40:
                            break
                        rec("NOTE", f"SPA не стартовала (попытка {attempt}): body пуст — перезагружаю")
                    except Exception as e:
                        rec("NOTE", f"SPA попытка {attempt}: {str(e)[:90]}")
                rec("NOTE", f"РЕГИСТРАЦИЯ ОТКРЫТА ({line or 'напрямую'}): {reg.url}")
                rec("NOTE", "форма: " + json.dumps(
                    {k: dom[k] for k in ("url", "title", "inputs", "buttons", "frames", "turnstile")},
                    ensure_ascii=False)[:2400])
                rec("NOTE", "текст: " + (dom.get("bodyText") or "").replace("\n", " ")[:700])
                deadline = time.time() + keep_s
                while time.time() < deadline:
                    await asyncio.sleep(5)
                    try:
                        st = await reg.evaluate(
                            "() => ({url: location.href, txt: document.body ? document.body.innerText.slice(0,160) : '',"
                            " cont: [...document.querySelectorAll('button')].filter(b => /Continue/i.test(b.innerText||'')).map(b => b.disabled),"
                            " ts: [...document.querySelectorAll('input[name=\"cf-turnstile-response\"]')].map(i => (i.value||'').length),"
                            " frames: [...document.querySelectorAll('iframe')].length})")
                        rec("STATE", f"reg {st['url']} cont_disabled={st['cont']} ts={st['ts']} frames={st['frames']}"
                                     f" | {st['txt'].replace(chr(10), ' ')[:90]}")
                    except Exception:
                        pass
                return
        except Exception as e:
            last = str(e)[:120]
            rec("NOTE", f"{line or 'напрямую'} не открыл страницу: {last}")
    rec("NOTE", f"регистрация не открылась ни через один прокси: {last}")


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--proxy", action="append", default=[], help="строка прокси (можно несколько раз)")
    ap.add_argument("--proxy-file", default="", help="файл со списком прокси (по строке)")
    ap.add_argument("--direct", action="store_true",
                    help="окно регистрации БЕЗ прокси (Turnstile через socks5 не догружается)")
    ap.add_argument("--keep", type=int, default=900)
    args = ap.parse_args()

    proxies = list(args.proxy)
    pf = Path(args.proxy_file) if args.proxy_file else DEFAULT_PROXY_FILE
    if not proxies and not args.direct and pf.exists():
        proxies = [l.strip() for l in pf.read_text(encoding="utf-8").splitlines()
                   if l.strip() and not l.startswith("#")][:3]

    stamp = time.strftime("%Y%m%d-%H%M%S")
    log_path = OUT / f"twin-{stamp}.log"
    rec = Recorder(log_path)
    rec("NOTE", f"mail={MAIL_URL} (напрямую) · register={REG_URL} (прокси: {proxies})")

    state = {"addr": None, "triple": None, "seen": set(), "letters": []}
    await asyncio.gather(
        mail_window(rec, args.keep, state),
        reg_window(rec, args.keep, proxies),
    )
    summary = OUT / f"twin-{stamp}.json"
    summary.write_text(json.dumps({
        "addr": state.get("addr"),
        "triple": state.get("triple"),
        "letters": state.get("letters"),
        "log": str(log_path),
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    rec("NOTE", f"итог: {summary}")


if __name__ == "__main__":
    asyncio.run(main())
