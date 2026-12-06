"""talos/record-human.py — запись ДЕЙСТВИЙ ЧЕЛОВЕКА в двух видимых окнах.

Зачем: капчу и получение письма нужно увидеть в исполнении владельца, а не угадывать
скриптом. Скрипт НИЧЕГО не нажимает и не вводит — только открывает окна и ведёт запись.

  окно 1 «MAIL»  https://smailpro.com/temporary-email
  окно 2 «REG»   https://talosapi.com/register

Что пишется в `talos/recordings/human-<штамп>/`:

  events.jsonl   клики (с координатами и элементом), keydown, input/change (пароль
                 маскируется), submit, paste, навигации, появление кадров (включая
                 challenges.cloudflare.com), состояние полей и текст страницы раз в 4 с
  net.jsonl      КАЖДЫЙ запрос и ответ обоих окон: метод, url, тело запроса,
                 статус, тело ответа (для /app/, sonjj, /api/v1/auth/, cloudflare)
  shots/         скриншот каждого окна раз в 4 с — по ним видно, что было на экране
  ui/            текст страницы (innerText) раз в 4 с — сюда попадёт и ТЕЛО ПИСЬМА со
                 кодом, когда ты его откроешь

Запуск:
    C:/Python314/python.exe talos/record-human.py                 # 30 минут записи
    C:/Python314/python.exe talos/record-human.py --keep 3600
    C:/Python314/python.exe talos/record-human.py --proxy socks5://1.2.3.4:1080   (только для REG)

Остановить можно закрытием окон — запись закроется сама; иначе по --keep.
"""
import argparse
import asyncio
import json
import re
import time
from pathlib import Path

from camoufox import AsyncCamoufox

ROOT = Path(__file__).resolve().parent.parent
MAIL_URL = "https://smailpro.com/temporary-email"
REG_URL = "https://talosapi.com/register"

# Слушатели вешаются ПОСЛЕ загрузки (CF не любит инструментацию до неё), поэтому при
# каждой навигации их надо переставить — это делает ensure_attached().
REC_ATTACH_JS = r"""() => {
  if (window.__REC__ && window.__REC__.on) { window.__REC__.seen = true; return 'already'; }
  const S = { items: [], on: true, seen: false,
    flush(){ const a = this.items.slice(); this.items.length = 0; return a; } };
  window.__REC__ = S;
  const info = (el) => {
    if (!el || !el.tagName) return {};
    const d = { tag: el.tagName.toLowerCase(), id: el.id || null };
    if (el.getAttribute) {
      d.name = el.getAttribute('name');
      d.type = el.getAttribute('type');
      d.role = el.getAttribute('role');
      d.href = el.getAttribute('href');
      d.ph = el.getAttribute('placeholder');
    }
    if (typeof el.className === 'string' && el.className) d.cls = el.className.slice(0, 80);
    const t = String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    if (t) d.text = t;
    if (el.frameElement) d.inFrame = true;
    return d;
  };
  const push = (k, ev, extra) => {
    const e = { k: k, t: Math.round(performance.now()), at: new Date().toISOString(),
                url: location.href };
    if (ev && ev.target) e.el = info(ev.target);
    if (ev && typeof ev.clientX === 'number') { e.x = Math.round(ev.clientX); e.y = Math.round(ev.clientY); }
    if (extra) Object.assign(e, extra);
    S.items.push(e);
    if (S.items.length > 500) S.items.splice(0, 250);
  };
  document.addEventListener('click', (e) => push('click', e), true);
  document.addEventListener('dblclick', (e) => push('dblclick', e), true);
  document.addEventListener('submit', (e) => push('submit', e), true);
  document.addEventListener('change', (e) => {
    const el = e.target || {};
    const pw = String(el.type || '').toLowerCase() === 'password';
    push('change', e, { value: pw ? ('<password len=' + String(el.value || '').length + '>')
                                  : String(el.value || '').slice(0, 140) });
  }, true);
  document.addEventListener('input', (e) => {
    const el = e.target || {};
    const pw = String(el.type || '').toLowerCase() === 'password';
    push('input', e, { value: pw ? ('<password len=' + String(el.value || '').length + '>')
                                 : String(el.value || '').slice(0, 140) });
  }, true);
  document.addEventListener('keydown', (e) => {
    const el = e.target || {};
    const pw = String(el.type || '').toLowerCase() === 'password';
    const k = (pw && e.key && e.key.length === 1) ? '•' : e.key;
    const extra = { key: k, code: e.code, masked: pw };
    if (e.ctrlKey || e.metaKey) extra.ctrl = true;
    push('key', e, extra);
  }, true);
  document.addEventListener('paste', (e) => push('paste', e), true);
  window.addEventListener('scroll', () => {
    const y = Math.round(window.scrollY || 0);
    if (Math.abs(y - (window.__recLastY || 0)) > 250) { window.__recLastY = y; push('scroll', null, { y: y }); }
  }, { passive: true });
  return 'attached';
}"""

FLUSH_JS = "() => (window.__REC__ && window.__REC__.flush) ? window.__REC__.flush() : []"

STATE_JS = r"""() => {
  const q = (s) => document.querySelector(s);
  const inputs = [...document.querySelectorAll('input, textarea, select')].map(i => ({
    id: i.id || null, name: i.getAttribute('name'), type: i.getAttribute('type'),
    value: String(i.type || '').toLowerCase() === 'password'
      ? (i.value ? '<set>' : '') : String(i.value || '').slice(0, 120),
    disabled: !!i.disabled,
  }));
  const buttons = [...document.querySelectorAll('button, a[role="button"]')].map(b => ({
    text: String(b.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 50),
    disabled: !!b.disabled,
  })).filter(b => b.text);
  const frames = [...document.querySelectorAll('iframe')].map(f => f.src || '(no src)');
  const ts = [...document.querySelectorAll('input[name="cf-turnstile-response"]')].map(i => (i.value || '').length);
  const addr = (q('input[name="limitEmail"]') || {}).value || null;
  return {
    url: location.href, title: document.title, addr: addr, turnstileLens: ts,
    inputs: inputs, buttons: buttons.slice(0, 25), frames: frames.slice(0, 8),
    text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 2500),
  };
}"""


class Sink:
    def __init__(self, base: Path):
        self.base = base
        (base / "shots").mkdir(parents=True, exist_ok=True)
        (base / "ui").mkdir(parents=True, exist_ok=True)
        self.ev = open(base / "events.jsonl", "a", encoding="utf-8")
        self.net = open(base / "net.jsonl", "a", encoding="utf-8")

    def event(self, rec):
        self.ev.write(json.dumps(rec, ensure_ascii=False) + "\n")
        self.ev.flush()

    def network(self, rec):
        self.net.write(json.dumps(rec, ensure_ascii=False) + "\n")
        self.net.flush()

    def close(self):
        self.ev.close()
        self.net.close()


def page_of(browser):
    if hasattr(browser, "pages"):
        pages = browser.pages or []
        return (pages[0] if pages else None), browser
    ctx = browser.contexts[0] if getattr(browser, "contexts", None) else None
    if ctx is None:
        return None, browser
    pages = ctx.pages or []
    return (pages[0] if pages else None), ctx


def wire_network(page, sink, name):
    async def on_resp(res):
        try:
            note = ""
            if any(k in res.url for k in ("/app/", "sonjj", "/api/v1/", "challenge-platform", "turnstile")):
                try:
                    note = (await res.text())[:1500].replace("\n", " ")
                except Exception:
                    note = ""
            sink.network({"at": time.strftime("%H:%M:%S"), "win": name, "dir": "resp",
                          "status": res.status, "url": res.url, "body": note})
        except Exception:
            pass

    def on_req(req):
        try:
            body = getattr(req, "post_data", None)
        except Exception:
            body = None
        if any(k in req.url for k in ("/app/", "sonjj", "/api/v1/", "challenge-platform", "turnstile")) or body:
            sink.network({"at": time.strftime("%H:%M:%S"), "win": name, "dir": "req",
                          "method": req.method, "url": req.url,
                          "body": (body or "")[:1200]})

    page.on("request", on_req)
    page.on("response", lambda r: asyncio.create_task(on_resp(r)))
    page.on("requestfailed", lambda r: sink.network(
        {"at": time.strftime("%H:%M:%S"), "win": name, "dir": "fail", "url": r.url}))

    page.on("framenavigated", lambda f: sink.network(
        {"at": time.strftime("%H:%M:%S"), "win": name, "dir": "frame", "url": f.url}))
    page.on("load", lambda: asyncio.create_task(_reattach(page)))
    page.on("console", lambda m: sink.event(
        {"k": "console", "at": time.strftime("%H:%M:%S"), "win": name, "type": m.type,
         "text": (m.text or "")[:300]}))


async def _reattach(page):
    try:
        await page.evaluate(REC_ATTACH_JS)
    except Exception:
        pass


async def drive(browser, sink, name, url, keep_s, shot_every, proxy_label):
    page, _ = page_of(browser)
    if page is None:
        page = await _.new_page()
    wire_network(page, sink, name)
    sink.event({"k": "open", "at": time.strftime("%H:%M:%S"), "win": name, "url": url,
                "proxy": proxy_label})
    try:
        await page.goto(url, wait_until="domcontentloaded", timeout=90000)
    except Exception as e:
        sink.event({"k": "goto-error", "win": name, "error": str(e)[:200]})

    await asyncio.sleep(2)
    await _reattach(page)

    t0 = time.time()
    n = 0
    last_state = 0.0
    while time.time() - t0 < keep_s:
        n += 1
        try:
            evs = await page.evaluate(FLUSH_JS)
            for e in evs or []:
                e["win"] = name
                sink.event(e)
        except Exception:
            pass

        if time.time() - last_state >= shot_every:
            last_state = time.time()
            stamp = time.strftime("%H%M%S")
            try:
                st = await page.evaluate(STATE_JS)
                st.update({"at": stamp, "win": name, "n": n})
                with open(sink.base / "ui" / f"{name}-{stamp}-{n:04d}.json", "w", encoding="utf-8") as f:
                    json.dump(st, f, ensure_ascii=False, indent=1)
            except Exception:
                st = {}
            try:
                await page.screenshot(path=str(sink.base / "shots" / f"{name}-{stamp}-{n:04d}.png"))
            except Exception:
                pass
            if st:
                sink.event({"k": "state", "at": stamp, "win": name, "url": st.get("url"),
                            "addr": st.get("addr"), "turnstile": st.get("turnstileLens"),
                            "inputs": [f"{i['id'] or i['name']}:{i['value']}" for i in st.get("inputs", [])][:8],
                            "buttons": [b["text"] + ("(off)" if b["disabled"] else "") for b in st.get("buttons", [])][:8],
                            "frames": st.get("frames")})
        await asyncio.sleep(0.7)

    try:
        evs = await page.evaluate(FLUSH_JS)
        for e in evs or []:
            e["win"] = name
            sink.event(e)
    except Exception:
        pass
    sink.event({"k": "close", "at": time.strftime("%H:%M:%S"), "win": name})


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", type=int, default=1800, help="сколько секунд держать окна")
    ap.add_argument("--shot-every", type=float, default=4.0)
    ap.add_argument("--proxy", default="", help="прокси ТОЛЬКО для окна регистрации")
    args = ap.parse_args()

    stamp = time.strftime("%Y%m%d-%H%M%S")
    base = ROOT / "talos" / "recordings" / f"human-{stamp}"
    base.mkdir(parents=True, exist_ok=True)
    sink = Sink(base)
    sink.event({"k": "start", "at": time.strftime("%H:%M:%S"), "keep": args.keep,
                "mail": MAIL_URL, "reg": REG_URL, "proxy": args.proxy or None})

    launch: dict = dict(headless=False, os="windows", window=(1150, 950),
                        main_world_eval=True, i_know_what_im_doing=True)
    reg_launch: dict = dict(launch)
    if args.proxy:
        m = re.match(r"^(\w+)://(?:([^:@/]+):([^@/]*)@)?([^:/]+):(\d+)", args.proxy)
        if m:
            cfg = {"server": f"{m.group(1)}://{m.group(4)}:{m.group(5)}"}
            if m.group(2):
                cfg["username"] = m.group(2)
                cfg["password"] = m.group(3) or ""
            reg_launch["proxy"] = cfg

    async def run_mail():
        async with AsyncCamoufox(**launch) as br:
            await drive(br, sink, "MAIL", MAIL_URL, args.keep, args.shot_every, None)

    async def run_reg():
        async with AsyncCamoufox(**reg_launch) as br:
            await drive(br, sink, "REG", REG_URL, args.keep, args.shot_every, args.proxy or None)

    print(f"ЗАПИСЬ: {base}", flush=True)
    print("окна: MAIL (smailpro) и REG (talosapi/register) — делай вручную, я пишу", flush=True)
    await asyncio.gather(run_mail(), run_reg())
    sink.close()
    print(f"готово: {base}", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
