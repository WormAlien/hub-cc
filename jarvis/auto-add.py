#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
jarvis/auto-add.py — авторега jarvisai.to (Sub2API 0.2.29).

Цепочка:
  1. ящик на smailpro (кнопка Create; адрес приходит в radio-поле и в тексте)
  2. /register: #email, #password, #confirmPassword, согласие, Turnstile
  3. письмо подтверждения -> ссылка -> подтверждение
  4. вход, ключ, проверка

Почта ТРЕБУЕТСЯ: `/api/v1/settings/public` отдаёт `email_verify_enabled: true`
(замер 16.12). Поэтому без ящика регистрация не имеет смысла.

Запуск: python jarvis/auto-add.py [--probe]
  --probe  только разведка: регистрация и снятие ручек панели, пул не трогаем
"""
import argparse, asyncio, json, os, random, re, string, time
from camoufox.async_api import AsyncCamoufox

ORIGIN = "https://jarvisai.to"
API = ORIGIN + "/api/v1"

# Реф-код владельца: регистрация идёт по его приглашению (`?aff=`), аккаунт приносит
# ему $200 за реферала, потолок — 500 человек.
#
# 🪤 РИСК ИЗВЕСТЕН И ПРИНЯТ ВЛАДЕЛЬЦЕМ 17.12. На Xingchi точно такая же схема кончилась
# тем, что площадка увидела дерево приглашённых и выключила КОРЕНЬ (`401 USER account is
# not active` при живом балансе $3716). Здесь владелец попросил рефку явно, поэтому она
# стоит по умолчанию; пустое `--aff ""` выключает цепочку, env JV_AFF переопределяет.
REF_AFF = "WSZ4V3JWB4C4"
TMP = "C:/Users/WormAlien/AppData/Local/Temp"


def log(kind, msg):
    print(f"[{time.strftime('%H:%M:%S')}] {kind:<9} {msg}", flush=True)


def stage(name, note=""):
    """Машинный маркер этапа для дашборда.

    🔴 UI читает ТОЛЬКО `JV_STAGE`, а не человекочитаемые строки: те меняются при любой
    правке формулировки, и регулярка по ним однажды молча соврёт.
    """
    print(f"stage: {name}" + (f" | {note}" if note else ""), flush=True)
    print("JV_STAGE " + json.dumps({"stage": name, "note": note or None}, ensure_ascii=False), flush=True)


def rnd(n=9):
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=n))


ACCOUNTS = "jarvis/accounts.jsonl"   # в gitignore: почта и пароль


def save_account(rec):
    """Дописывает запись аккаунта. Один и тот же email обновляется, а не дублируется.

    🔴 Смысл: регистрация - необратимая трата (площадка её уже приняла), а письмо может
    не прийти. Поэтому запись появляется сразу после регистрации и дополняется по мере
    продвижения (verified -> key). Потерять такой аккаунт = потерять прогон.
    """
    from pathlib import Path
    path = Path(ACCOUNTS)
    rows = []
    if path.exists():
        try:
            rows = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]
        except Exception:
            rows = []
    for i, row in enumerate(rows):
        if row.get("email") == rec.get("email"):
            rows[i] = {**row, **rec}
            break
    else:
        rows.append(rec)
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n"
    path.write_text(body, encoding="utf-8")


MAIL_ADDR_JS = r"""() => {
  // 🔴 АДРЕС БЕРЁМ ИЗ RADIO-ПОЛЯ, А НЕ ИЗ ТЕКСТА. Замер 16.12: на странице без ящика
  // лежит ОБРАЗЕЦ `william@gmail.com` (раньше `random@gmail.com`), и текстовый поиск
  // принимал его за настоящий адрес - регистрация уходила на несуществующий ящик.
  // Реальный адрес появляется значением radio-инпута; до создания ящика их просто нет.
  const radios = [...document.querySelectorAll('input[type=radio]')]
    .map(r => r.value).filter(v => v && v.includes('@'));
  return { addr: radios[0] || null, ready: radios.length > 0 };
}"""

MAIL_CREATE_JS = r"""() => {
  const btn = [...document.querySelectorAll('button')]
    .find(b => /^create$/i.test((b.innerText || '').trim()));
  if (!btn) return { ok: false };
  btn.click();
  return { ok: true };
}"""

# 🪤 17.12.2026: smailpro вставил окно «Create temporary email». Кнопка Create открывает
# модалку (тип почты, домен, сервер), а адрес создаёт её кнопка Generate: первые ~12-15 с
# она серая (крутится «Generating...», ждёт Turnstile страницы), потом активна. После
# нажатия она рисует ВНУТРИ модалки свой Turnstile в #turnstile-create — пока не нажать
# его чекбокс, через 30 с будет «CAPTCHA timeout» и адреса не будет. Прежний код ждал
# radio-инпут сразу после Create и три круга подряд писал «адрес не получен».
GEN_READY_JS = r"""() => {
  const b = [...document.querySelectorAll('button')]
    .find(x => /Generate/.test(x.textContent || '') && (x.offsetWidth || x.offsetHeight));
  if (!b) return { exists: false, ready: false };
  return { exists: true, ready: !b.disabled };
}"""
GEN_WIDGET_JS = r"""() => {
  const el = document.getElementById('turnstile-create');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
}"""

MAIL_PAYLOAD_JS = r"""async () => {
  const readEmails = async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('EmailDatabase');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const rows = await new Promise((res, rej) => { const tx = db.transaction('emails','readonly');
      const q = tx.objectStore('emails').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    db.close(); return rows || [];
  };
  let rows = [];
  try { rows = await readEmails(); } catch (e) { return { error: 'idb: ' + e }; }
  // 🪤 Не всякая запись годна: у только что созданного ящика `key` может быть пустым,
  // и `/app/inbox` отвечает `The 0.key field is required` (прогон 18:37). Берём записи
  // с непустым ключом, предпочитая ту, что совпадает с адресом на странице.
  const radios = [...document.querySelectorAll('input[type=radio]')].map(r => r.value);
  const usable = rows.filter(r => r && typeof r.key === 'string' && r.key.length > 20);
  const mine = usable.find(r => radios.includes(r.address)) || usable[usable.length - 1] || rows[rows.length - 1];
  if (!mine) return { error: 'в IndexedDB нет ящиков' };
  const r = await fetch('/app/inbox', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify([{ address: mine.address, timestamp: mine.timestamp, key: mine.key }]) });
  const txt = await r.text(); let arr = null; try { arr = JSON.parse(txt); } catch (e) {}
  const f = (Array.isArray(arr) ? arr.find(x => x && x.address === mine.address) : null) || (Array.isArray(arr) ? arr[0] : null);
  if (!f || !f.payload) return { error: 'нет payload', status: r.status, body: txt.slice(0, 200) };
  return { address: mine.address, timestamp: mine.timestamp, payload: f.payload, key: mine.key };
}"""

MAIL_INBOX_JS = r"""async (args) => {
  const r = await fetch('https://api.sonjj.com/v1/' + args.kind + '/inbox?payload=' + encodeURIComponent(args.payload));
  const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
  let msgs = [];
  if (Array.isArray(j)) msgs = j; else if (j && Array.isArray(j.messages)) msgs = j.messages;
  else if (j && Array.isArray(j.data)) msgs = j.data;
  return { status: r.status, count: msgs.length,
    msgs: msgs.map(m => ({ mid: m.mid || m.id || null, from: m.from || m.sender || '',
      subject: m.subject || m.textSubject || '' })), raw: txt.slice(0, 200) };
}"""

MAIL_MSG_JS = r"""async (args) => {
  const r = await fetch('https://api.sonjj.com/v1/' + args.kind + '/message?payload=' + encodeURIComponent(args.payload) + '&mid=' + encodeURIComponent(args.mid));
  const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
  let body = '';
  if (j) body = typeof j === 'string' ? j : (j.body || j.html || j.text || j.content || (j.data && (j.data.body || j.data.html)) || '');
  return { status: r.status, body: String(body).slice(0, 30000) };
}"""


async def make_mailbox(br):
    """Создаёт ящик на smailpro и возвращает адрес."""
    mail = await br.new_page()
    for attempt in range(3):
        try:
            await mail.goto("https://smailpro.com/temporary-email", wait_until="domcontentloaded", timeout=90000)
            break
        except Exception as e:
            log("mail", f"goto {attempt+1}: {str(e)[:70]}")
            await asyncio.sleep(3)
    await asyncio.sleep(5)
    # Turnstile, если нарисован
    try:
        b = await mail.locator(".cf-turnstile, [data-sitekey]").first.bounding_box()
        if b and b.get("width"):
            await mail.mouse.click(b["x"] + 30, b["y"] + b["height"] / 2)
            await asyncio.sleep(5)
    except Exception:
        pass
    for cycle in range(3):
        st = await mail.evaluate(MAIL_ADDR_JS)
        if st.get("ready"):
            return mail, st["addr"]
        log("mail", f"жму Create (круг {cycle+1})")
        # 🪤 Клик через `evaluate` попадал не в ту кнопку (на странице несколько с похожим
        # текстом), а нужная ждёт прохождения Turnstile. Жмём ролью с точным именем.
        clicked = False
        for name in ("Create", "Create Email", "Создать"):
            try:
                b = mail.get_by_role("button", name=name, exact=True)
                if await b.count():
                    await b.first.click(timeout=8000)
                    clicked = True
                    break
            except Exception:
                continue
        if not clicked:
            await mail.evaluate(MAIL_CREATE_JS)
        # Окно создания: ждём активную Generate, жмём, затем жмём чекбокс Turnstile в модалке.
        gen_ready = False
        for _ in range(30):
            await asyncio.sleep(1.5)
            gs = await mail.evaluate(GEN_READY_JS)
            if gs.get("ready"):
                gen_ready = True
                break
        if gen_ready:
            try:
                await mail.locator("button:visible", has_text="Generate").last.click(timeout=8000)
                log("mail", "окно создания: Generate нажат")
            except Exception as e:
                log("mail", f"Generate: {str(e)[:60]}")
            # Turnstile модалки рисуется не сразу: ждём его высоту и жмём чекбокс слева.
            for _ in range(15):
                await asyncio.sleep(1)
                box = await mail.evaluate(GEN_WIDGET_JS)
                if box and box.get("h", 0) > 20:
                    try:
                        await mail.mouse.click(box["x"] + 30, box["y"] + box["h"] / 2)
                        log("mail", "Turnstile окна создания: клик по чекбоксу")
                    except Exception:
                        pass
                    break
        for _ in range(20):
            await asyncio.sleep(2)
            st = await mail.evaluate(MAIL_ADDR_JS)
            if st.get("ready"):
                return mail, st["addr"]
    return mail, None


async def open_message_ui(mail, m):
    """Тело письма через штатный клик в веб-интерфейсе smailpro.

    🔴 ПОЧЕМУ НЕ API. `GET api.sonjj.com/.../message` с payload от `/app/inbox` отвечает
    `401 Invalid credentials`: payload имеет аудиторию `inbox` (поле `aud` в JWT). Штатный
    путь сайта - `GET /app/message?email&mid&key` с заголовком `x-captcha` (Turnstile-токен
    из Alpine-метода `captcha('message')`), а наш `evaluate` живёт в изолированном мире и
    JS страницы не видит. Поэтому кликаем строку как человек: сайт сам берёт токен и рисует
    тело в `iframe[srcdoc]`, откуда читаем готовый HTML.

    Готовый код этого пути уже был в репозитории - `uncensoredlabs/farm/uc_mail_smailpro.py`
    (`ui_body`), оттуда и перенесено вместе с граблями:
      • 🪤 список писем не дорисовывается без перезагрузки страницы (жалоба владельца 16.12);
      • 🪤 в модалке письма свой Turnstile 08.12 - без клика по нему тело не отрисуется;
      • 🪤 внутри модалки iframe Cloudflare, координаты берём по его рамке.
    """
    async def frame_geo():
        try:
            for f in await mail.query_selector_all("iframe"):
                src = (await f.get_attribute("src")) or ""
                if "challenges.cloudflare.com" not in src:
                    continue
                box = await f.bounding_box()
                if box and box.get("width", 0) > 60 and box.get("height", 0) > 20:
                    return box
        except Exception:
            pass
        return None

    try:
        # 1. список: ждём строки, при пустоте - перезагружаем страницу
        rows = mail.locator("h3.line-clamp-1")
        for attempt in range(3):
            if await rows.count():
                break
            await mail.goto("https://smailpro.com/temporary-email", wait_until="domcontentloaded", timeout=60000)
            for _ in range(24):
                await asyncio.sleep(0.5)
                if await rows.count():
                    break
            if await rows.count():
                break
            log("mail", f"список писем не отрисован (круг {attempt + 1})")
        if not await rows.count():
            return ""
        row = rows.first
        try:
            await row.scroll_into_view_if_needed(timeout=5000)
        except Exception:
            pass
        try:
            await mail.keyboard.press("Escape")
            await asyncio.sleep(0.3)
        except Exception:
            pass
        try:
            await row.click(timeout=6000)
        except Exception:
            await mail.evaluate("""() => { const h = document.querySelector('h3.line-clamp-1'); if (h) h.click(); }""")

        # 2. тело: ждём iframe[srcdoc], при необходимости жмём капчу модалки
        src, clicks = "", 0
        for _ in range(80):
            try:
                src = await mail.evaluate("""() => {
                    const f = [...document.querySelectorAll('iframe[srcdoc]')]
                        .map(x => x.getAttribute('srcdoc') || '').filter(s => s.length > 200);
                    f.sort((a, b) => b.length - a.length);
                    return f[0] || '';
                }""")
            except Exception:
                src = ""
            if src:
                break
            if clicks < 8:
                bb = await frame_geo()
                if bb:
                    x, y = bb["x"] + 30, bb["y"] + bb["height"] / 2
                    try:
                        await mail.mouse.move(x - 120, y - 60, steps=3)
                        await asyncio.sleep(0.2)
                        await mail.mouse.move(x, y, steps=3)
                        await asyncio.sleep(0.15)
                        await mail.mouse.click(x, y)
                        clicks += 1
                        log("mail", f"клик по капче модалки #{clicks}")
                    except Exception:
                        pass
            await asyncio.sleep(0.5)
        if not src:
            log("mail", f"тело не отрисовалось (капча модалки: {clicks} клик(ов))")
        try:
            await mail.keyboard.press("Escape")
        except Exception:
            pass
        return src
    except Exception as e:
        log("mail", f"чтение письма не удалось: {str(e)[:80]}")
        return ""


async def read_letter(mail, since, wait_s=900):
    """Ждёт письмо от площадки и возвращает ссылку подтверждения."""
    creds = await mail.evaluate(MAIL_PAYLOAD_JS)
    if not creds or creds.get("error"):
        log("mail", f"доступ к ящику: {json.dumps(creds, ensure_ascii=False)[:120]}")
        return None
    # 🔴 ЧИТАЕМ ЧЕРЕЗ `page.request`, А НЕ `page.evaluate`. Замер 16.12: браузерный
    # `fetch` к api.sonjj.com в цикле падал `NetworkError` на каждой итерации, хотя
    # разовый вызов проходил. `page.request` идёт из контекста страницы - куки smailpro
    # на месте (payload к ним привязан: из Python тот же токен даёт `401 Invalid
    # credentials`), а CORS не применяется вовсе.
    from urllib.parse import quote
    deadline = time.time() + wait_s
    started = time.time()
    hinted = False
    round_no = 0
    while time.time() < deadline:
        round_no += 1
        # 🪤 СПИСОК ПИСЕМ НЕ ОБНОВЛЯЕТСЯ САМ. Замер 16.12 (владелец): письмо появляется
        # только после перезагрузки страницы; API-запрос `/app/inbox` список не тянет.
        # Поэтому раз в минуту перезагружаем страницу ящика и продолжаем опрос.
        if round_no % 10 == 0:
            try:
                await mail.goto("https://smailpro.com/temporary-email", wait_until="domcontentloaded", timeout=60000)
                log("mail", "страницу ящика перезагрузил")
            except Exception as e:
                log("mail", f"перезагрузка ящика: {str(e)[:60]}")
        try:
            # 🪤 payload обновляем КАЖДЫЙ круг: он короткоживущий, а по старому ящик
            # отдаёт пустой список - выглядит как «письмо не пришло».
            fresh = await mail.evaluate(MAIL_PAYLOAD_JS)
            if fresh.get("payload"):
                creds["payload"] = fresh["payload"]
            r = await mail.request.get(
                f"https://api.sonjj.com/v1/temp_gmail/inbox?payload={quote(creds['payload'])}")
            data = await r.json()
        except Exception as e:
            log("mail", f"ящик не ответил ({str(e)[:60]}) - повторю")
            await asyncio.sleep(6)
            continue
        _msgs = data if isinstance(data, list) else (data.get("messages") or data.get("data") or [])
        log("mail", f"писем: {len(_msgs)} {json.dumps(data, ensure_ascii=False)[:700]}")
        msgs = data if isinstance(data, list) else (data.get("messages") or data.get("data") or [])
        # Минута тишины: подсказываем, где искать причину. «Писем нет» - не диагноз.
        if not hinted and not msgs and time.time() - started > 60:
            hinted = True
            log("mail", "⏳ минута без письма: смотри строку «площадка» выше - 429 это лимит отправки на сеть, а не ящик")
        for m in msgs:
            subj = str(m.get("subject") or m.get("textSubject") or "") + " " + str(m.get("from") or m.get("sender") or "")
            if not re.search(r"jarvis|verify|confirm|验证|激活|code", subj, re.I):
                continue
            mid = m.get("mid") or m.get("id")
            if not mid:
                continue
            # Читаем письмо через интерфейс smailpro: API требует свой Turnstile-токен.
            text = await open_message_ui(mail, m)
            log("mail", f"тело письма: {(text or '')[:200]}")
            plain = re.sub(r"<[^>]+>", " ", text or "")
            code = re.search(r"(\d{6})", plain)
            if code:
                return "CODE:" + code.group(1)
            link = re.search("https?://[^" + chr(92) + "s\"'<>]*(?:verify|confirm|token)[^" + chr(92) + "s\"'<>]*", text or "", re.I)
            if link:
                return link.group(0).replace("&amp;", "&")
        await asyncio.sleep(6)

    return None


def parse_args():
    ap = argparse.ArgumentParser()
    ap.add_argument("--probe", action="store_true", help="только разведка")
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--count", type=int, default=1, help="сколько аккаунтов завести за прогон")
    ap.add_argument("--aff", default=os.environ.get("JV_AFF", REF_AFF),
                    help="реф-код площадки; пусто = без пригласителя")
    return ap.parse_args()


async def run_once(args, res=None):
    """Один аккаунт целиком: ящик -> регистрация -> код -> токен -> подарок -> ключ -> пул.

    `res` - словарь итога: заполняется по ходу, чтобы вызывающий напечатал машинный
    маркер `JV_AUTOADD_RESULT` (по нему дашборд понимает, что пора перечитать пул).
    """
    res = res if res is not None else {}
    res.update({"aff": args.aff or None, "ok": False})
    async with AsyncCamoufox(headless=not args.headed, humanize=True, locale="ru-RU", os="windows") as br:
        stage("mail", "создаю ящик smailpro")
        mail, addr = await make_mailbox(br)
        if not addr:
            log("mail", "❌ адрес не получен")
            return 2
        log("mail", f"✅ {addr}")
        res["email"] = addr
        pwd = "Fx" + "".join(random.choices(string.ascii_letters + string.digits, k=10)) + "!9a"

        p = await br.new_page()
        net = []
        p.on("request", lambda r: net.append((r.method, r.url)) if "/api/" in r.url else None)
        # 🔴 Пишем ОТВЕТ на отправку кода. Если площадка отказывает (лимит на IP, домен
        # в блоклисте), раньше это выглядело как «письмо не пришло» - и мы искали причину
        # в ящике. Один такой ответ закрывает вопрос за секунды.
        # Отдельно держим признак 429: это не «письмо задержалось», а отказ площадки
        # отправлять коды с этой сети до конца часа - ждать в цикле писем бессмысленно.
        plat = {"status": None, "limited": False, "exists": False}

        async def _log_verify(resp):
            if "/api/" not in resp.url:
                return
            # Ловим не только «отправь код», но и ЛЮБОЙ отказ /api/ (4xx/5xx): 429 может
            # прийти с другой ручки, и тогда прежний фильтр по имени молчал, а прогон
            # пятнадцать минут показывал «писем: 0».
            if resp.status < 400 and "send-verify-code" not in resp.url and "/auth/register" not in resp.url:
                return
            try:
                body = await resp.text()
            except Exception:
                body = ""
            plat["status"] = resp.status
            if resp.status == 409 and re.search(r"exists|已存在", body, re.I):
                # 🪤 smailpro иногда выдаёт адрес, который уже регистрировали: площадка
                # отвечает `409 EMAIL_EXISTS`, письма не будет НИКОГДА, а прежний прогон
                # висел на этом 15 минут как «письмо не пришло» (замер 17.12 22:41).
                plat["exists"] = True
                stage("emailtaken", "адрес уже занят")
                log("площадка", "⛔ 409 адрес уже зарегистрирован - нужен другой ящик")
                return
            # 🔴 Реферал проверяем ПО ФАКТУ ЗАПРОСА, а не по URL: SPA читает `?aff=`
            # и кладёт его в тело как `aff_code`. Если параметр потерялся (редирект,
            # сохранённый профиль), регистрация пройдёт БЕЗ пригласителя - и это
            # единственное место, где это видно.
            if "/auth/register" in resp.url:
                try:
                    pd = resp.request.post_data or ""
                except Exception:
                    pd = ""
                log("рефка", "✅ aff_code ушёл в запрос регистрации" if '"aff_code"' in pd
                    else "⛔ aff_code в запросе регистрации НЕТ - аккаунт без пригласителя")
            if resp.status == 429:
                plat["limited"] = True
                stage("ratelimit", "площадка: лимит кодов на сеть")
                try:
                    msg = (json.loads(body) or {}).get("message") or body[:160]
                except Exception:
                    msg = body[:160]
                log("площадка", f"⛔ 429 {resp.url.split('/api/v1/')[-1]} {msg}")
                return
            log("площадка", f"{resp.status} {resp.url.split('/api/v1/')[-1]} {body[:160]}")
        p.on("response", lambda r: asyncio.create_task(_log_verify(r)))
        reg_url = f"{ORIGIN}/register" + (f"?aff={args.aff}" if args.aff else "")
        stage("form", "открываю регистрацию")
        await p.goto(reg_url, wait_until="domcontentloaded", timeout=90000)
        if args.aff:
            log("рефка", f"регистрация по приглашению {args.aff}")
        await p.wait_for_selector("#email", timeout=60000)
        # 🔴 СНАЧАЛА СОГЛАСИЕ, ПОТОМ ПОЛЯ. Замер 16.12: `#email` рендерится с атрибутом
        # `disabled` и включается только после галочки соглашения. Прежний порядок
        # (заполнить, потом отметить) висел 30 с на `fill` и падал `element is not enabled`.
        # 🪤 `check()` по стилизованному чекбоксу проходит не всегда, а клик через JS
        # может прийти до инициализации Vue - тогда состояние не меняется, поле остаётся
        # `disabled`, и `fill` висит 30 с («element is not enabled», прогон 17:11).
        # Поэтому: пробуем разными способами и КАЖДЫЙ раз проверяем фактический `checked`.
        for attempt in range(8):
            checked = await p.evaluate("() => { const c = document.querySelector('#login-agreement-consent'); return !!(c && c.checked); }")
            if checked:
                break
            try:
                await p.locator("#login-agreement-consent").click(timeout=4000, force=True)
            except Exception:
                try:
                    await p.evaluate("() => { const c = document.querySelector('#login-agreement-consent'); if (c) c.click(); }")
                except Exception:
                    pass
            await asyncio.sleep(1)
        log("форма", "согласие отмечено" if await p.evaluate(
            "() => { const c = document.querySelector('#login-agreement-consent'); return !!(c && c.checked); }") else "⚠️ галочка не встала")
        # галочка включает поле асинхронно - ждём, а не надеемся
        for _ in range(20):
            if await p.evaluate("() => { const e = document.querySelector('#email'); return !!(e && !e.disabled); }"):
                break
            await asyncio.sleep(0.5)
        await p.fill("#email", addr)
        await p.fill("#password", pwd)
        await p.fill("#confirmPassword", pwd)
        stage("turnstile", "жду токен")
        tok = ""
        t0 = time.time()
        while time.time() - t0 < 120:
            tok = await p.evaluate("""() => { const i=document.querySelector('input[name="cf-turnstile-response"]'); return i?i.value:'' }""")
            if tok:
                break
            try:
                b = await p.locator(".cf-turnstile, [data-sitekey]").first.bounding_box()
                if b and b.get("width"):
                    await p.mouse.click(b["x"] + 30, b["y"] + b["height"] / 2)
            except Exception:
                pass
            await asyncio.sleep(1.5)
        log("капча", f"токен {len(tok)}" if tok else "❌ нет токена")
        stage("register", "отправляю форму")
        await p.get_by_role("button", name=re.compile("Continue|Sign up|Register|注册", re.I)).first.click(timeout=20000)
        await asyncio.sleep(9)
        log("регистрация", f"URL {p.url}")
        # 🔴 АККАУНТ СОХРАНЯЕТСЯ СРАЗУ, ЕЩЁ НЕПОДТВЕРЖДЁННЫЙ. Письмо приходит не всегда
        # и с разной задержкой (замер 16.12: то 30 с, то больше пяти минут), а регистрация
        # к этому моменту уже потрачена площадкой. Терять такие аккаунты нельзя - пишем
        # запись сразу, чтобы подтвердить/дожать позже отдельным прогоном.
        save_account({"email": addr, "password": pwd, "url": p.url,
                      "state": "registered", "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        # 🔴 ПРОВЕРЯЕМ, ДАЛИ ЛИ ТОКЕН ДО ПОДТВЕРЖДЕНИЯ. Если SPA уже держит `auth_token`,
        # то подтверждение почты - формальность для части ручек, и можно снимать баланс и
        # подарки, не дожидаясь письма (оно приходит не всегда). Токен сохраняем в журнал:
        # он живёт сутки, и аккаунт останется рабочим даже при потерянном пароле.
        try:
            sess = await p.evaluate("""() => ({
                access: localStorage.getItem('auth_token'),
                refresh: localStorage.getItem('refresh_token'),
                user: localStorage.getItem('auth_user'),
            })""")
        except Exception:
            sess = {}
        if sess.get("access"):
            log("сессия", f"✅ токен выдан до подтверждения (access {len(sess['access'])} симв.)")
            save_account({"email": addr, "token": sess["access"], "refresh": sess.get("refresh"),
                          "user": (sess.get("user") or "")[:200]})
        else:
            log("сессия", "токена нет - нужен код из письма")
        log("регистрация", (await p.evaluate("document.body.innerText")).replace("\n", " ")[:160])

        # ⛔ Код даже не отправлен: площадка ответила 429 на send-verify-code. Ждать письмо
        # бессмысленно - лимит держится на СЕТЬ до конца часа, и прежний прогон тратил на
        # это 15 минут «писем: 0». Выходим с отдельным кодом 8, чтобы причина была в логе.
        if plat["limited"] and not sess.get("access"):
            log("площадка", "⛔ лимит отправки кодов на сеть исчерпан: ждать до часа или сменить IP/сеть")
            save_account({"email": addr, "state": "ratelimit", "platStatus": plat["status"]})
            return 8

        # ⛔ Такой ящик площадка уже знает: кода не будет никогда, брать новый адрес.
        if plat["exists"] and not sess.get("access"):
            log("площадка", "⛔ адрес ящика уже зарегистрирован - беру другой ящик следующим кругом")
            save_account({"email": addr, "state": "email_taken", "platStatus": plat["status"]})
            return 9

        stage("verify", "жду код из письма")
        log("mail", "жду письмо подтверждения")
        link = await read_letter(mail, time.time())
        if not link:
            log("mail", "❌ письма нет (или подтверждение не требуется)")
        else:
            log("mail", f"✅ {link[:90]}")
            if link.startswith("CODE:"):
                # 🔴 Площадка присылает ШЕСТИЗНАЧНЫЙ КОД, а не ссылку: после регистрации
                # SPA уходит на `/email-verify` и ждёт ввод. Замер 16.12.
                code = link.split(":", 1)[1]
                filled = False
                for sel in ('input[autocomplete="one-time-code"]', 'input[inputmode="numeric"]',
                            'input[maxlength="6"]', 'input[type="text"]'):
                    try:
                        if await p.locator(sel).count():
                            await p.locator(sel).first.fill(code, timeout=8000)
                            filled = True
                            break
                    except Exception:
                        continue
                log("verify", f"код {code} введён: {filled}")
                try:
                    await p.get_by_role("button", name=re.compile("Verify|Confirm|Continue|验证|确认", re.I)).first.click(timeout=15000)
                except Exception as e:
                    log("verify", f"кнопка: {str(e)[:60]}")
                await asyncio.sleep(8)
                log("verify", f"URL {p.url}")
                log("verify", (await p.evaluate("document.body.innerText")).replace("\n", " ")[:160])
            else:
                await p.goto(link, wait_until="domcontentloaded", timeout=90000)
                await asyncio.sleep(6)
                log("verify", f"URL {p.url}")
                log("verify", (await p.evaluate("document.body.innerText")).replace("\n", " ")[:160])

        # Состояние фиксируем ДО разведки ручек: даже если дальше что-то упадёт, видно,
        # дошёл ли аккаунт до подтверждения.
        save_account({"email": addr, "state": "verified" if "/email-verify" not in p.url else "code_failed",
                      "verifyUrl": p.url,
                      "verifiedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        # ── Дожимаем аккаунт: токен -> подарок -> ключ -> пул ────────────────────
        sess = {}
        try:
            sess = await p.evaluate("""() => ({
                access: localStorage.getItem('auth_token'),
                refresh: localStorage.getItem('refresh_token'),
            })""")
        except Exception:
            pass
        if not sess.get("access"):
            log("сессия", "❌ токена нет - аккаунт не подтверждён")
            save_account({"email": addr, "state": "code_failed"})
            return 3
        log("сессия", f"✅ панельный токен {len(sess['access'])} симв.")
        save_account({"email": addr, "state": "verified", "token": sess["access"],
                      "refresh": sess.get("refresh"),
                      "verifiedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})

        async def panel(path, method="GET", payload=None):
            return await p.evaluate("""async (a) => {
                const init = { method: a.method, headers: { Authorization: 'Bearer ' + a.t } };
                if (a.payload !== null) { init.headers['Content-Type'] = 'application/json';
                                          init.body = JSON.stringify(a.payload); }
                try { const r = await fetch(a.path, init); let j = null;
                      try { j = await r.json(); } catch (e) {} return { s: r.status, j }; }
                catch (e) { return { s: 0, j: null, error: String(e) }; }
            }""", {"path": path, "method": method, "t": sess["access"], "payload": payload})

        # 1. Подарок за первый вход: $300, дальше серия растёт (320, 340, ...).
        stage("gift", "забираю подарок")
        ci = await panel("/perks/api/checkin", "POST", {})
        amount = (ci.get("j") or {}).get("amount")
        res["checkin"] = ci.get("j") if isinstance(ci.get("j"), dict) else None
        log("подарок", f"{ci['s']} +${amount}" if ci["s"] == 200 else f"⚠️ {ci['s']} {json.dumps(ci.get('j'), ensure_ascii=False)[:120]}")

        # 2. Группа обязательна: ключ без неё создаётся, но каталог пуст и инференс 403.
        stage("group", "спрашиваю группы")
        gid = None
        gr = await panel("/api/v1/groups/available")
        rows = ((gr.get("j") or {}).get("data") or [])
        if rows:
            gid = rows[0].get("id")
            log("группа", f"✅ id={gid} {rows[0].get('name')}")
        if gid is None:
            log("группа", "⚠️ списка групп нет - ключ может выйти нерабочим")

        # 3. Ключ.
        stage("key", "создаю ключ")
        kr = await panel("/api/v1/keys", "POST", {"name": "auto-" + str(int(time.time())), "group_id": gid})
        kd = (kr.get("j") or {}).get("data") or {}
        api_key = kd.get("key")
        if not api_key:
            log("ключ", f"❌ {kr['s']} {json.dumps(kr.get('j'), ensure_ascii=False)[:160]}")
            save_account({"email": addr, "state": "no_key"})
            return 4
        log("ключ", f"✅ {api_key[:14]}… группа {kd.get('group_id')}")
        res["api_key"] = api_key
        save_account({"email": addr, "api_key": api_key, "group_id": kd.get("group_id"), "state": "key"})

        # Читаем баланс панельной сессией: именно он должен появиться в строке пула сразу,
        # а не после ручного «💳 Балансы всех».
        try:
            me = await panel("/api/v1/auth/me")
            me_bal = (((me.get("j") or {}).get("data") or {}) or {}).get("balance")
            if isinstance(me_bal, (int, float)):
                res["balance"] = me_bal
                log("баланс", f"${me_bal}")
        except Exception as e:
            log("баланс", f"⚠️ не прочитал: {str(e)[:60]}")

        # 4. Проверка ключа: каталог + живой инференс (без него в пул нельзя).
        def probe_key(key):
            out = {}
            h = {"authorization": "Bearer " + key, "user-agent": "codex_cli_rs/0.161.0",
                 "content-type": "application/json"}
            import urllib.request
            try:
                with urllib.request.urlopen(urllib.request.Request(
                        "https://jarvisai.to/v1/models", headers=h), timeout=25) as r:
                    out["models"] = [m.get("id") for m in (json.loads(r.read().decode()) or {}).get("data", [])]
            except Exception as e:
                out["modelsError"] = str(e)[:60]
            model = (out.get("models") or [None])[0]
            if model:
                body = json.dumps({"model": model, "input": "ping", "stream": True}).encode()
                try:
                    with urllib.request.urlopen(urllib.request.Request(
                            "https://jarvisai.to/v1/responses", data=body, headers=h), timeout=90) as r:
                        out["inference"] = "ok" if r.status == 200 else f"http {r.status}"
                except Exception as e:
                    out["inference"] = "fail " + str(e)[:60]
            return out
        stage("probe", "проверяю ключ")
        probe = await asyncio.get_event_loop().run_in_executor(None, probe_key, api_key)
        log("проверка", f"моделей {len(probe.get('models') or [])} · инференс {probe.get('inference')}")
        res["models"] = len(probe.get("models") or [])
        res["inference"] = probe.get("inference")

        # 5. В пул вкладки.
        stage("pool", "завожу в пул")
        def add_to_pool():
            import urllib.request
            payload = {"email": addr, "api_key": api_key,
                       "name": addr.split("@")[0],
                       # Баланс и отметка подарка идут СРАЗУ с записью: иначе свежий аккаунт
                       # висит в списке пустым до ручного «💳 Балансы всех».
                       **({"balance": res["balance"]} if isinstance(res.get("balance"), (int, float)) else {}),
                       **({"checkinStatus": res["checkin"]} if isinstance(res.get("checkin"), dict) else {}),
                       "aff": args.aff or None,
                       "panel": {"access": sess["access"], "refresh": sess.get("refresh")},
                       "login": {"email": addr, "password": pwd}}
            req = urllib.request.Request("http://127.0.0.1:8200/__switch/api/jv/add",
                                         data=json.dumps(payload).encode(), method="POST")
            req.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(req, timeout=25) as r:
                return json.loads(r.read().decode() or "{}")
        try:
            ans = await asyncio.get_event_loop().run_in_executor(None, add_to_pool)
            log("пул", f"✅ запись {ans.get('id')}" if ans.get("ok") else f"⚠️ {ans}")
            res["pool_id"] = ans.get("id")
            res["ok"] = bool(ans.get("ok"))
            save_account({"email": addr, "pool_id": ans.get("id"), "state": "done"})
        except Exception as e:
            log("пул", f"⚠️ не завёл: {str(e)[:80]}")

        uniq = []
        for n in net:
            if n not in uniq:
                uniq.append(n)
        print("=== API-вызовы панели ===")
        for m, u in uniq:
            print(f"  {m} {u.replace(ORIGIN, '')}")

        json.dump({"addr": addr, "pwd": pwd, "net": uniq}, open(f"{TMP}/jarvis_probe.json", "w"), ensure_ascii=False, indent=1)
        return 0


async def main():
    args = parse_args()
    want = max(1, args.count)
    # Реферал виден первой строкой: если он потерялся, это должно бросаться в глаза,
    # а не искаться в конце лога (владелец 17.12: «авторега должна быть по моей рефке»).
    log("СТАРТ", f"count={want} aff={args.aff or '— БЕЗ ПРИГЛАСИТЕЛЯ'}")
    done = 0
    last = 0
    # 🪤 ЗАПАС ПОПЫТОК, как у xingchi: smailpro иногда отдаёт уже занятый адрес (код 9),
    # форма/капча отказывают (4). Без запаса «зарегать 1» = ровно одна попытка и пустой итог.
    attempts = want + max(3, want)
    n = 0
    while done < want and n < attempts:
        n += 1
        log("ПРОГОН", f"аккаунт {n}/{attempts} · заведено {done}/{want}")
        res = {}
        try:
            code = await run_once(args, res)
        except Exception as e:
            log("СБОЙ", f"аккаунт {n}: {str(e)[:160]}")
            code = 1
        # 🪤 Маркер печатается ВСЕГДА, в том числе на отказе: по `pool_id` дашборд
        # перечитывает пул и показывает свежий аккаунт с балансом сразу после прогона.
        print("JV_AUTOADD_RESULT " + json.dumps({
            "ok": code == 0 and bool(res.get("pool_id")), "code": code,
            "email": res.get("email"), "api_key": res.get("api_key"),
            "balance": res.get("balance"), "models": res.get("models"),
            "pool_id": res.get("pool_id"), "aff": res.get("aff"),
        }, ensure_ascii=False), flush=True)
        if code == 0:
            done += 1
        else:
            last = code
            # ⛔ 429 на отправку кода - лимит на сеть до конца часа: следующий аккаунт
            # получит тот же отказ, крутить цикл бессмысленно.
            if code == 8:
                log("ИТОГ", "остановлено: лимит отправки кодов на сеть (ждём час или меняем IP)")
                break
            # 🪤 Транзиентный отказ (код 3), отказ формы (4) и занятый адрес (9) лечатся
            # новым кругом с новым ящиком, а не повтором в ту же секунду.
            if code in (3, 4, 9):
                pause = random.uniform(10, 25) if code == 9 else random.uniform(20, 40)
                log("ПАУЗА", f"код {code} - жду {int(pause)} с перед следующим")
                await asyncio.sleep(pause)
    log("ИТОГ", f"заведено {done}/{want}")
    if done == want:
        return 0
    # Причину отдаём наверх: 5 значит «ключ не снят», но если прогон встал на лимите
    # кодов (8), дашборд должен сказать именно про лимит, а не про ключ.
    return last or 5


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
