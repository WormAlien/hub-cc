#!/usr/bin/env python3
"""uc_farm_full.py — полный конвейер uncensoredlabs: signup → login → key → verify-email → claim.

Каждый аккаунт выходит С БАЛАНСОМ $0.10 (100 000 000 nano). Почта — mail.tm (домены ротируются,
429 обрабатывается паузой). Прокси — SOCKS5, по одному аккаунту на egress за прогон (лимит 5/IP/24ч).

Usage:
    PYEXE -u uc_farm_full.py --per-ip 2 --proxies socks-alive.txt
    UL_BANK=... UL_POOL=... переопределяют выходы.
"""
import argparse
import json
import os
import queue
import re
import sys
import threading
import time
import random
import string
import urllib.request
import urllib.error

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
from camoufox.sync_api import Camoufox

SITE = "https://uncensoredlabs.dev"
SITEKEY = "0x4AAAAAAFvIxFn7-3_j5sez"
# Движок — только Camoufox (см. farm_one). Путь к Chrome убран намеренно:
# Chromium на этом челлендже бесполезен по построению (виджет 0x0 без iframe),
# а оставленная строка рано или поздно снова запустила бы его.
HERE = os.path.dirname(os.path.abspath(__file__))
BANK = os.environ.get("UL_BANK", os.path.join(HERE, "bank.jsonl"))
# 🪤 Пул хаба — ВТОРОЙ выход, отдельный от bank.jsonl. Хаб читает
# routing/uncensoredlabs-sessions.json, а не наш банк: без этой записи кнопка
# «авторега» на вкладке создавала аккаунт и ключ, но в дашборде не появлялось
# НИЧЕГО (проверка 25.11: poolReady держался на 5 старых аккаунтах).
# UL_POOL раньше был упомянут только в docstring, в коде его не было.
# Путь считается ОТ ФАЙЛА: скрипт лежит в <repo>/uncensoredlabs/farm/, пул —
# в <repo>/routing/. Так работает и из репозитория, и из scratch-копии.
POOL = os.environ.get(
    "UL_POOL",
    os.path.abspath(os.path.join(HERE, "..", "..", "routing",
                                 "uncensoredlabs-sessions.json")))
POOL = os.path.abspath(POOL)
PROF = os.path.join(HERE, "prof_full")

MAILTM_DOMAINS = None  # кеш доменов


def log(*a):
    s = " ".join(str(x) for x in a)
    print(s, flush=True)


# ── почта: smailpro (настоящий @gmail.com) ──────────────────────────────
# 🪤 mail.tm НЕ годится для trial: его домены (euploading.com) не входят в
# список поддерживаемых провайдеров, и POST /api/account/trial/verify-email
# отвечает 400 «Use an email from a supported provider (Gmail, Outlook,
# Proton, Yandex, Tuta)». smailpro выдаёт реальный @gmail.com — и кредит
# $0.10 проходит (замер 25.11, полный цикл через smailpro).
#
# Ящик живёт в ОТДЕЛЬНОМ ПРОЦЕССЕ: два sync-браузера Camoufox в одном
# Python-процессе невозможны (Playwright Sync API падает на втором
# `with Camoufox` — «inside the asyncio loop»). Общение — JSON-строками.
import subprocess as _sp

from uc_mail_rpc import MailProcessClient

# ── ранние отказы и бюджет времени ──────────────────────────────────────
# 🪤 Скрапер проверяет адреса на /v1/models, а не на /signup: живой для API
# прокси может не отдать страницу регистрации. Без дешёвой проверки ферма
# платит goto-таймаутом (45-90 с) и уже созданным ящиком за каждый мёртвый
# адрес. Любой HTTP-код (включая 403 от Cloudflare) = адрес живой; 000 и
# таймаут = мёртвый. Это отсекает только недоступные, а не «CF не проходит».
# 🪤 Порог 6 с отвергал ЖИВЫЕ адреса: живой прокси отдаёт 403 Cloudflare за
# 4-8 с, а первый ответ через SOCKS бывал 7.6 с. Мёртвый висит до таймаута,
# поэтому connect обрываем за 6 с, а полный ответ ждём до 20 с.
PROXY_CHECK_TIMEOUT = float(os.environ.get("UC_PROXY_CHECK_TIMEOUT", "20"))
# Сколько секунд ждать прохождения еслинтерстишла Cloudflare до отказа.
# 🪤 25 с мало: напрямую заставка проходит за 5-9 с, а через медленный прокси
# виджет ещё 0x0 к этому моменту. Исторический рабочий потолок - 45 с.
CF_SECONDS = int(os.environ.get("UC_CF_SECONDS", "45"))
# Сколько разных прокси пробовать на ОДИН ящик при раннем отказе (goto/CF).
# Ящик дороже прокси: smailpro-аккаунт создаётся один раз и переиспользуется.
EARLY_TRIES = int(os.environ.get("UC_EARLY_TRIES", "3"))
# Сколько секунд ждать открытия формы на одном кандидате в прогреве (после goto).
WARM_SECONDS = int(os.environ.get("UC_WARM_SECONDS", "45"))


def read_own_proxies():
    """Свои прокси пула хаба (`routing/own-proxies.txt`) в формате URL.

    🪤 Свободные SOCKS из скрапера живут минуты и на /signup чаще всего получают
    блок; свои адреса с нод флота стабильны и отвечают заставкой CF за <1 с.
    Форматы строк - как у `routing/lib/proxy-pool.js`: URL, `ip:port:user:pass`,
    `ip:port`. Учётки в лог не попадают (см. mask_proxy).
    """
    path = os.path.abspath(os.path.join(HERE, "..", "..", "routing", "own-proxies.txt"))
    out = []
    try:
        for line in open(path, encoding="utf-8"):
            l = line.strip()
            if not l or l.startswith("#"):
                continue
            if "://" in l:
                p = l
            else:
                parts = l.split(":")
                if len(parts) == 4:
                    p = "http://%s:%s@%s:%s" % (parts[2], parts[3], parts[0], parts[1])
                elif len(parts) == 2:
                    p = "http://%s:%s" % (parts[0], parts[1])
                else:
                    continue
            out.append(p)
    except FileNotFoundError:
        return []
    return out


def mask_proxy(p):
    """URL прокси без учётки — для логов."""
    if not p:
        return "direct"
    return re.sub(r"://[^@/]+@", "://***@", p)


def playwright_proxy(p):
    """Прокси для Camoufox/Playwright: учётка отдельными полями.

    🪤 Свои прокси приходят как `http://user:pass@ip:port`. curl такую строку
    понимает, а Playwright НЕТ: он ждёт `server` без userinfo и поля
    `username`/`password`. Иначе Firefox отвечает
    `NS_ERROR_PROXY_CONNECTION_REFUSED` на живом адресе (замер 07.12).
    """
    if not p:
        return None
    from urllib.parse import urlsplit, unquote
    u = urlsplit(p)
    host = u.hostname or ""
    port = u.port
    server = "%s://%s" % (u.scheme or "http", host)
    if port:
        server += ":%d" % port
    cfg = {"server": server}
    if u.username:
        cfg["username"] = unquote(u.username)
    if u.password:
        cfg["password"] = unquote(u.password)
    return cfg


_GEO_CACHE = {}


def proxy_geo(proxy):
    """Гео выходного IP прокси для контекста: таймзона, координаты, локаль.

    🪤 При прокси на УРОВНЕ БРАУЗЕРА Camoufox сам подбирает гео. В тёплом
    браузере прокси задаётся на КОНТЕКСТ, и тогда эмуляция должна совпадать с
    IP прокси вручную - иначе CF видит «русские часы с нидерландским IP».
    Источник - ip-api.com по адресу самого прокси; кеш на процесс.
    """
    if not proxy:
        return {}
    host = re.sub(r".*@", "", proxy).split("://")[-1].split(":")[0]
    if host in _GEO_CACHE:
        return _GEO_CACHE[host]
    out = {}
    try:
        req = urllib.request.Request(
            "http://ip-api.com/json/%s?fields=status,timezone,lat,lon" % host,
            headers={"User-Agent": "curl/8"})
        d = json.load(urllib.request.urlopen(req, timeout=8))
        if d.get("status") == "success" and d.get("timezone"):
            out = {"timezone_id": d["timezone"],
                   "geolocation": {"latitude": float(d.get("lat") or 0),
                                   "longitude": float(d.get("lon") or 0)},
                   "permissions": ["geolocation"]}
    except Exception:
        out = {}
    _GEO_CACHE[host] = out
    return out


def context_options(proxy):
    """Опции Playwright-контекста под конкретный прокси (тёплый браузер)."""
    opts = {}
    cfg = playwright_proxy(proxy)
    if cfg:
        opts["proxy"] = cfg
    opts["locale"] = "en-US"
    opts.update(proxy_geo(proxy))
    return opts


def preflight_proxy(browser, proxy, timeout=20):
    """Браузерная предпроверка: открывается ли ФОРМА /signup через прокси.

    🪤 curl видит заставку CF, но браузер на таком IP может не дождаться формы
    (виджет 0x0/невидимый челлендж) - и ферма тратит ящик и до 45 с ожидания.
    Здесь тёплый браузер открывает страницу в отдельном контексте и ждёт поле
    email; дорого (~5-20 с), но только для адресов, прошедших curl.
    Возвращает True/False; без тёплого браузера - True (проверку не делаем).
    """
    if browser is None or not proxy:
        return True
    ctx = None
    try:
        ctx = browser.new_context(**context_options(proxy))
        pg = ctx.new_page()
        pg.set_default_timeout(15000)
        try:
            pg.goto(SITE + "/signup", wait_until="commit", timeout=30000)
        except Exception:
            return False
        end = time.time() + timeout
        while time.time() < end:
            try:
                if pg.evaluate("() => !!(document.querySelector('input[type=email],input[name=email]'))"):
                    return True
            except Exception:
                pass
            if _cf_frame_geo(pg):
                _cf_click(pg)
            time.sleep(0.5)
        return False
    except Exception:
        return False
    finally:
        try:
            if ctx is not None:
                ctx.close()
        except Exception:
            pass


def proxy_http_ok(proxy, timeout=PROXY_CHECK_TIMEOUT):
    """Живой ли прокси ДЛЯ РЕГИСТРАЦИИ: /signup отдаёт заставку, а не блок.

    🪤 Прежняя проверка принимала любой HTTP-код («403 = адрес живой»), и
    прокси, которым CF показывает жёсткий блок, тратили попытку. Здесь читаем
    тело: заставка (challenge-platform/just a moment/turnstile) или обычная
    страница 200 = годен; блок CF или пусто/000 = нет. Свободные прокси
    флапают, поэтому функция вызывается дважды: на старте и перед браузером.
    """
    if not proxy:                      # UC_DIRECT=1 — прямой канал, проверять нечего
        return True
    try:
        r = _sp.run(
            ["curl", "-s", "--connect-timeout", "6", "-m", str(int(timeout)),
             "-x", proxy, SITE + "/signup"],
            capture_output=True, timeout=timeout + 6)
    except Exception:
        return False
    # 🪤 Без text=True: локальная кодировка Windows (cp1251) роняет декод UTF-8.
    body = (r.stdout or b"").decode("utf-8", "ignore").lower()
    if not body:
        return False
    if any(m in body for m in ("you have been blocked", "attention required",
                               "cf-error-details", "error 1020")):
        return False
    return any(m in body for m in ("challenge-platform", "just a moment",
                                   "turnstile", "cf-chl", "<html", "<!doctype"))


def _page_diag(pg):
    """Снимок страницы на момент отказа: что реально отдал сайт через прокси.

    🪤 «Капча не появлялась» снаружи одинаково выглядит у блок-страницы CF,
    у ошибки прокси и у несмонтированного React. Без снимка причина неизвестна -
    именно так прогон 06.12 дал 0 кликов и никаких деталей.
    """
    try:
        diag = pg.evaluate("""() => ({
            url: location.href,
            title: document.title || '',
            bodyLen: document.body ? (document.body.innerText || '').length : -1,
            text: ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').slice(0, 240),
            iframes: [...document.querySelectorAll('iframe')].map(f => f.src || '').slice(0, 6),
            cfField: !!document.querySelector('input[name="cf-turnstile-response"]'),
            forms: document.querySelectorAll('form').length,
        })""")
    except Exception as e:
        return {"err": type(e).__name__ + ":" + str(e)[:80]}
    # 🪤 iframe виджета может жить в shadow root: document.querySelectorAll его не
    # видит, а Playwright-фреймы видит. Поэтому в снимок идёт дерево фреймов с
    # геометрией - по нему ясно, кадр есть и какого он размера, или его нет вовсе.
    frames = []
    for f in pg.frames:
        try:
            bb = f.frame_element().bounding_box()
        except Exception:
            bb = None
        frames.append({"url": (f.url or "")[:110],
                       "box": [round(bb["x"]), round(bb["y"]), round(bb["width"]), round(bb["height"])] if bb else None})
    diag["frames"] = frames
    return diag


def wait_until(fn, timeout, step=0.5):
    """Ждать ФАКТ, а не время: возвращает первое истинное значение или None."""
    end = time.time() + timeout
    while time.time() < end:
        try:
            v = fn()
        except Exception:
            v = None
        if v:
            return v
        time.sleep(step)
    return None


def session_of(pg):
    """Сессионная кука UC (authjs), если она уже установлена в контексте.

    🪤 В GAZAI-ферме функция есть, в UC-код её скопировали только вызовом:
    проба после verify падала NameError, которую try/except скрывал, а без
    глушилки - роняла уже зарегистрированный аккаунт (прогон 08:20).
    """
    try:
        for c in pg.context.cookies("https://uncensoredlabs.dev"):
            if c.get("name") == "__Secure-authjs.session-token":
                return c.get("value")
    except Exception:
        pass
    return None


def key_available_usd(secret, timeout=15):
    """Фактический доступный баланс ключа через /v1/key.

    🪤 `409 No trial verification is required` не означает ноль: $0.10
    начисляется сам при подтверждении почты (замер 07.12: claim-ветка 409,
    а ключ показывает $0.10). Пишем в пул реальную цифру, а не флаг claim.
    """
    try:
        req = urllib.request.Request(
            SITE + "/v1/key", headers={"Authorization": "Bearer " + secret})
        d = json.load(urllib.request.urlopen(req, timeout=timeout)).get("data") or {}
        v = d.get("available_usd")
        return float(v) if v is not None else None
    except Exception:
        return None



def make_mailbox(proxy=None):
    """Поднять процесс-ящик smailpro и создать @gmail.com.

    Возвращает {addr, kind, triple, proc, pw} или None.
    """
    import sys as _sys
    if HERE not in _sys.path:
        _sys.path.insert(0, HERE)
    script = os.path.join(HERE, "uc_mail_smailpro.py")
    if not os.path.exists(script):
        log("smailpro-скрипт не найден:", script)
        return None
    cmd = [_sys.executable, "-u", script, "--serve", proxy or "-"]
    proc = _sp.Popen(cmd, stdin=_sp.PIPE, stdout=_sp.PIPE, stderr=_sp.PIPE,
                     text=True, encoding="utf-8", bufsize=1, cwd=HERE)

    def _mail_log(line):
        log("smailpro-mail:", line)

    # 🪤 Прямой stdout.readline() обходит таймауты и отбрасывает non-JSON
    # диагностику, а stderr копился в мёртвой трубе. MailProcessClient держит
    # reader-threads с монотонным бюджетом: прогон 26.11 потерял письмо с
    # темой 'Verify your email address' (виден на скрине владельца), потому
    # что diagnostic lines просто съедались, а реальная причина осталась
    # невидимой.
    client = MailProcessClient(proc, on_log=_mail_log)
    mb = {"proc": proc, "client": client,
          "pw": "Ul" + "".join(random.choices(string.ascii_letters + string.digits, k=10))}
    try:
        hello = client.read_response(240)
        if not hello.get("ready"):
            raise RuntimeError("mailbox server not ready: %s" % hello.get("error", ""))
        r = client.ask({"cmd": "open"}, timeout=300)
    except Exception as e:
        log("smailpro: ящик не создан:", str(e)[:100])
        try:
            client.close(timeout=2)
        except Exception:
            pass
        return None
    if not r.get("ok"):
        log("smailpro: ящик не создан:", str(r.get("error"))[:100])
        try:
            client.close(timeout=2)
        except Exception:
            pass
        return None
    addr = r.get("addr")
    log("mailbox:", addr)
    mb.update(addr=addr, kind=r.get("kind"), triple=r.get("triple"))
    return mb


def _mail_ask(mb, **req):
    """Команда процессу-ящику. Возвращает JSON или {} при ошибке.

    `timeout` в req остаётся клиентской опцией: MailProcessClient не вставляет
    его в JSON и не даёт висящему readline() обойти дедлайн.
    """
    client = mb.get("client")
    if client is None:
        return {"ok": False, "error": "почтовый клиент не поднят"}
    timeout = req.pop("timeout", 300)
    try:
        return client.ask(req, timeout=timeout)
    except Exception as e:
        return {"ok": False, "error": str(e)[:120]}


def save(rec):
    with open(BANK, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def save_pool(rec):
    """Записать аккаунт в пул хаба — иначе ключ не попадёт в ротацию.

    Отдельно от save(): bank.jsonl — наш журнал всех попыток (включая провалы
    без ключа), а пул принимает ТОЛЬКО записи с ключом, в форме ucLoad().
    Ошибку пула не глотаем молча: без пула аккаунт бесполезен для хаба, и
    владелец должен видеть это в логе прогона, а не искать ключ в файле.
    """
    key = (rec.get("secret") or "").strip()
    if not key:
        return 0
    try:
        if HERE not in sys.path:
            sys.path.insert(0, HERE)
        import uc_pool
        email = rec.get("email") or rec.get("acc") or ""
        record = uc_pool.make_record(email, key, rec.get("balance"),
                                     acc_id=rec.get("acc"),
                                     note="farm" if not rec.get("claimed") else None)
        n = uc_pool.pool_append(record, pool=POOL)
        log(rec.get("idx", "?"), "pool:", "добавлен" if n else "уже был")
        return n
    except Exception as e:
        log(rec.get("idx", "?"), "pool FAILED:", str(e)[:120])
        return -1




def read_verify_link(m, deadline_s=240, contains=None):
    """Ссылка подтверждения из письма smailpro.

    Чтение перекладывается на процесс-ящик: письмо приходит на api.sonjj.com
    по payload, а fetch обязан уходить со страницы smailpro (origin + куки).

    🪤 Прогон 26.11: письмо ВИДИМО в ящике (скриншот владельца), но ферма
    сказала «verify письма нет». Без лога ответа процесса причина была
    невидима — процесс мог умереть, оттаймаутить или отдать пустой inbox.
    Теперьdiag-лог всегда.
    """
    if m.get("proc") and m["proc"].poll() is not None:
        log("verify DIAG: почтовый процесс УЖЕ МЁРТВ (rc=%s)" % m["proc"].returncode)
    req = {"cmd": "link", "deadline": deadline_s}
    if contains:
        req["contains"] = contains
    r = _mail_ask(m, **req)
    log("verify DIAG: link-ответ ok=%s err=%s link=%s" % (
        r.get("ok"), str(r.get("error"))[:80], bool(r.get("link"))))
    if not r.get("ok"):
        # вторая попытка: процесс мог моргнуть
        req2 = {"cmd": "link", "deadline": 60}
        if contains:
            req2["contains"] = contains
        r2 = _mail_ask(m, **req2)
        log("verify DIAG: повтор ok=%s link=%s" % (r2.get("ok"), bool(r2.get("link"))))
        if r2.get("link"):
            return r2["link"]
    return r.get("link") or ""


def _mail_stop(mb):
    """Погасить процесс-ящик через MailProcessClient: quit → taskkill /T → reap.

    🪤 Прежний proc.stdin.write + terminate() гасил только launcher: на Windows
    Popen фермы разворачивается в launcher + python + node + Camoufox, и дети
    оставались висеть. close() киляет ровно дерево PID владельца и reap-ит.
    """
    client = mb.get("client")
    if client is None:
        return
    try:
        client.close(timeout=2)
    except Exception:
        pass


# ── playwright ─────────────────────────────────────────────────────────
def _cf_frame_geo(pg):
    """Геометрия чекбокса Turnstile из самого CF-кадра → (x, y, w, h) или None.

    🪤 Виджет живёт в iframe `challenges.cloudflare.com`, и в главном документе
    его НЕ видно: замер 25.11 на uncensoredlabs дал `slot: null, hostLen: 0,
    iframes: 0` во всех снимках состояния при видимом чекбоксе. Прежний код
    искал `.challenge-slot`, получал None и бил по координатам разметки —
    (332,336) вместо настоящих (214,336), то есть на 118 px мимо.

    Честный источник — `frame_element().bounding_box()`: виджет 300x65,
    квадрат-чекбокс ~30 px от левого края, по центру виджета.
    """
    for f in pg.frames:
        if "challenges.cloudflare" not in (f.url or ""):
            continue
        try:
            bb = f.frame_element().bounding_box()
        except Exception:
            continue
        if not bb or bb.get("width", 0) < 20 or bb.get("height", 0) < 10:
            continue
        return (bb["x"] + 30.0, bb["y"] + bb["height"] / 2.0,
                bb["width"], bb["height"])
    return None


def _cf_click(pg):
    """Клик по чекбоксу Turnstile: СНАЧАЛА прокрутить кадр в видимую область.

    🪤 Виджет на форме лежит ниже первого экрана (y 721-841 при окне 900).
    `pg.mouse.click` не прокручивает страницу: без scrollIntoView клик уходит
    в пустоту, и снаружи это «виджет не нажимается» (канон GAZAI, замер
    25.11). После прокрутки координаты кадра меняются — берём бокс заново.
    """
    for f in pg.frames:
        if "challenges.cloudflare" not in (f.url or ""):
            continue
        try:
            el = f.frame_element()
            bb = el.bounding_box()
            if not bb or bb.get("width", 0) < 20 or bb.get("height", 0) < 10:
                continue
            try:
                el.scroll_into_view_if_needed(timeout=2000)
                time.sleep(0.2)
                bb = el.bounding_box()
            except Exception:
                pass
            if not bb:
                continue
            cx, cy = bb["x"] + 30.0, bb["y"] + bb["height"] / 2.0
            pg.mouse.move(cx - 220, cy - 120, steps=15)
            time.sleep(0.3)
            pg.mouse.move(cx, cy, steps=22)
            time.sleep(0.45)
            pg.mouse.click(cx, cy)
            return True
        except Exception:
            continue
    return False


def _cf_slot(pg):
    """Слот Turnstile из DOM → (x, y, w, h) или None."""
    try:
        return pg.evaluate("""() => { const s = document.querySelector('.challenge-slot');
            if (!s) return null; const r = s.getBoundingClientRect();
            return [r.left, r.top, r.width, r.height]; }""")
    except Exception:
        return None


def _cf_clearance(ctx):
    try:
        return any(c.get("name") == "cf_clearance" for c in ctx.cookies())
    except Exception:
        return False


_TOK_JS = "()=>{try{return (window.turnstile&&window.turnstile.getResponse&&window.turnstile.getResponse())||''}catch(e){return ''}}"


def wait_tok(pg, tag="", quiet=40):
    """Дождаться токена Turnstile, при необходимости пройдя проверку Cloudflare.

    Канон вики (odyssey + Одноразовые почты § SmailPro) и замер 25.11:
      1) сначала короткая молчаливая пауза: годный адрес иногда проходит сам, а
         инструментация на старте ломает invisible-Turnstile;
      2) дальше клик по ЧЕКБОКСУ ИЗ CF-КАДРА (см. _cf_frame_geo). Прежняя версия
         брала `.challenge-slot`, а его на этой странице нет — клик уходил мимо
         и всё сводилось к слепому ожиданию;
      3) успех — форма регистрации ИЛИ токен; судить только по токену нельзя,
         он часто остаётся пустым при пройденной проверке.

    Возвращает токен, "FORM_OPEN" или "".
    """
    def tok_of():
        try:
            return pg.evaluate(_TOK_JS) or ""
        except Exception:
            return ""

    def has_form():
        try:
            return bool(pg.evaluate(
                "() => Boolean(document.querySelector('input[type=email],input[name=email]'))"))
        except Exception:
            return False

    # Короткая пауза: если адрес годный, проверка проходит сама.
    time.sleep(min(quiet, 4))
    t = tok_of()
    if t:
        return t
    if has_form():
        return "FORM_OPEN"

    ctx = pg.context
    clicked = 0
    # 🪤 Потолок ожидания — CF_SECONDS (25 с), а не max(quiet, 45): на мёртвом
    # по CF прокси лишние 20 с ничего не решают, а аккаунт и ящик уже ждут.
    deadline = time.time() + max(10, quiet)
    dead_since = None
    while time.time() < deadline:
        # 🪤 Прокси, который «висит» с пустым документом, не пройдёт CF никогда:
        # 15 с пустого body - ранний выход вместо полных 45 с (замер 07.12:
        # один такой адрес стоил 81 с ожидания).
        try:
            body_len = pg.evaluate("() => document.body ? document.body.innerText.length : -1")
        except Exception:
            body_len = -1
        if body_len <= 0:
            if dead_since is None:
                dead_since = time.time()
            elif time.time() - dead_since > 15:
                log(tag, "cf: пустой документ >15 с — прокси не тянет страницу")
                return ""
        else:
            dead_since = None
        if _cf_click(pg):
            clicked += 1
            log(tag, f"cf: клик #{clicked}")
        # Опрос частый: проверка проходит за 1-2с после клика, ждать 10с впустую
        # незачем. Это assess-поллинг getResponse, а не перерисовка страницы.
        for _ in range(12):
            time.sleep(0.5)
            t = tok_of()
            if t:
                log(tag, f"cf: токен получен (после {clicked} клик(ов))")
                return t
            if has_form():
                log(tag, f"cf: форма открыта (после {clicked} клик(ов))")
                return "FORM_OPEN"
        if _cf_clearance(ctx) and _cf_frame_geo(pg) is None:
            # Кука уже есть, кадра больше нет — проверка пройдена, но форма ещё
            # не отрисовалась. Даём странице доехать, не кликая повторно.
            for _ in range(20):
                time.sleep(0.5)
                if has_form():
                    return "FORM_OPEN"
                t = tok_of()
                if t:
                    return t
    log(tag, f"cf: не прошло за отведённое время ({clicked} клик(ов))")
    return ""



def _cap_signup(resp, events, bodies):
    """Перехват ответов signup/login для честного признака успеха.

    Судить об успехе регистрации можно только по ответу СЕРВЕРА на
    POST /api/auth/sign-up/email — `input[name=cf-turnstile-response]`
    остаётся пустым даже при пройденной капче (канон вики).

    🪤 `resp.text()` в Camoufox часто падает (Cross-origin/внутренняя ошибка),
    и тело молча терялось — статус при этом есть в `resp.status`. Поэтому
    тело пишем best-effort: статус надёжен всегда, текст — если отдался.
    """
    try:
        u = resp.url or ""
        if ("api/auth/sign-up/email" in u or "api/auth/sign-in/email" in u
                or "api/auth/verify-email" in u):
            ev = {"u": u, "s": resp.status, "t": ""}
            try:
                ev["t"] = (resp.text() or "")[:2000]
            except Exception:
                pass
            events.append(ev)
            # ключ — короткий хвост URL, чтобы login/signup не перетирали друг друга
            key = u.split("?")[0].split("/api/")[1] if "/api/" in u else u
            bodies[key] = str(resp.status) + " " + ev["t"]
    except Exception:
        pass


def farm_one(p, idx, proxy, mailbox, warm_browser=None):
    """Возвращает rec или None. Один аккаунт полный цикл.

    🪤 Движок — ТОЛЬКО Camoufox. Chromium/Chrome на этом челлендже бесполезен по
    построению: виджет Turnstile рендерится пустой заглушкой 0x0 без iframe и без
    shadow (замер 25.11: hostLen 0, iframes 0), и в консоли CSP режет inline-скрипт.
    Параметры — из рабочего рецепта smailpro: disable_coop снимает кросс-оригин
    изоляцию (без неё клик по кадру не доезжает), main_world_eval нужен для evaluate
    в мир страницы, humanize — человекоподобный ввод.
    """
    prof = os.path.join(PROF, f"f{idx}_{int(time.time())}")
    tag = f"[{idx}]"
    t_acc = time.time()
    # 🎯 Ящик может создаваться В ФОНЕ (воркер передаёт holder с event/mb):
    # открытие страницы и CF-заставка идут параллельно с созданием ящика.
    # Ждём его только там, где он реально нужен - перед заполнением формы.
    def _mb_peek():
        try:
            if isinstance(mailbox, dict) and "event" in mailbox:
                return (mailbox.get("mb") or {}).get("addr", "")
            return (mailbox or {}).get("addr", "")
        except Exception:
            return ""

    def _mb_resolve():
        nonlocal mailbox
        if isinstance(mailbox, dict) and "event" in mailbox:
            mailbox["event"].wait(timeout=200)
            mailbox = mailbox.get("mb") or {}
        return mailbox
    # 🪤 geoip требует extra `camoufox[geoip]` (maxminddb). Без него Camoufox
    # падает на КАЖДОМ аккаунте: «Please install the geoip extra to use this
    # feature». Аккаунт не создаётся вовсе, а выглядит это как отказ площадки.
    # Проверяем наличие и откатываемся на geoip=False — без геолокации ферма
    # работает, с падающим импортом не работает никогда.
    fox = None
    if warm_browser is not None:
        # 🎯 Тёплый браузер воркера: новый контекст на аккаунт вместо холодного
        # старта Camoufox (~15 с). Только прямой канал: прокси на контексте
        # разошёлся бы с geoip браузера.
        try:
            opts = context_options(proxy)
            ctx = warm_browser.new_context(**opts)
            log(tag, "тёплый контекст:", opts.get("timezone_id") or "без гео",
                mask_proxy(proxy))
        except Exception as e:
            log(tag, "тёплый контекст не поднялся:", str(e)[:80])
            return None
    else:
        _geoip = True
        try:
            from camoufox.geolocation import geoip_allowed
            geoip_allowed()
        except Exception as e:
            log(tag, "geoip выключен:", str(e)[:90])
            _geoip = False
        kw = dict(headless=False, humanize=10.0, os="windows", geoip=_geoip,
                  persistent_context=True, user_data_dir=prof,
                  disable_coop=True, main_world_eval=True, i_know_what_im_doing=True,
                  window=(1280, 900))
        if proxy:
            kw["proxy"] = playwright_proxy(proxy)
        fox = Camoufox(**kw)
        # 🪤 InvalidIP («Failed to get IP address» от ipecho.net) вылетает ИЗ
        # __enter__, когда прокси умер между проверкой и запуском. Раньше это
        # роняло попытку целиком снаружи try — теперь ловим и откатываемся на
        # geoip=False: без геолокации аккаунт создаётся, без браузера — нет.
        try:
            ctx = fox.__enter__()
        except Exception as e:
            if "IP address" not in str(e) or not _geoip:
                raise
            log(tag, "geoip: прокси не отдал IP — повтор без геолокации:", str(e)[:90])
            kw["geoip"] = False
            fox = Camoufox(**kw)
            ctx = fox.__enter__()
    rec = None
    try:
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()
        pg.set_default_timeout(25000)
        # signup
        try:
            pg.goto(SITE + "/signup", wait_until="commit", timeout=45000)
        except Exception as e:
            log(tag, "goto retry:", str(e)[:60])
            try:
                pg.goto(SITE + "/signup", wait_until="commit", timeout=45000)
            except Exception:
                log(tag, "FAIL goto"); save({"idx": idx, "acc": "", "secret": "", "proxy": proxy,
                                             "email": _mb_peek(), "stage": "goto_fail",
                                             "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
                # early=True: ящик уже создан — воркер попробует другой прокси
                # с тем же ящиком, а не сожжёт его вместе с попыткой.
                return {"stage": "goto_fail", "early": True}
        time.sleep(2)
        tok = wait_tok(pg, tag=tag, quiet=CF_SECONDS)
        log(tag, "страница+CF: %.1f с, токен=%s" % (time.time() - t_acc, bool(tok) and tok != "FORM_OPEN"))
        if tok == "FORM_OPEN":
            # Cloudflare пропущен (interstitial), но на САМОЙ ФОРМЕ свой второй
            # Turnstile. Прежний код ждал токен 40с — снаружи это выглядело как
            # «вторая проверка не нажимается».
            #
            # 🪤 И главная ловушка: `input[name=cf-turnstile-response]` остаётся
            # ПУСТЫМ даже при пройденной проверке (живой прогон 25.11: зелёная
            # галочка на форме, токен 0). Судить по токену нельзя — иначе код
            # объявляет «форма без токена» уже после того, как CF принял.
            # Честный признак успеха — ответ сервера на POST /sign-up/access-key:
            # если он 200 и вернул key, проверка пройдена, чем бы ни выглядел input.
            log(tag, "форма открыта (%.1f с)" % (time.time() - t_acc))
            for att in range(1, 4):
                geo = _cf_frame_geo(pg)
                if not geo:
                    log(tag, f"форма: CF-кадра нет (попытка {att}) — проверка уже пройдена")
                    break
                if _cf_click(pg):
                    log(tag, f"форма: клик #{att}")
                time.sleep(3)
                tok = pg.evaluate(_TOK_JS) or ""
                if tok:
                    log(tag, "форма: токен появился")
                    break
                # Кадр исчез — виджет отработал, даже если токен не выставился.
                if not _cf_frame_geo(pg):
                    log(tag, "форма: кадр исчез после клика — считаю проверку пройденной")
                    break
            if not tok:
                log(tag, "форма: токена нет, но пробую POST — признак успеха даст сервер")
        elif not tok:
            diag = _page_diag(pg)
            log(tag, "no signup token (%.1f с), страница: %s" % (time.time() - t_acc, json.dumps(diag, ensure_ascii=False)[:500]))
            save({"idx": idx, "acc": "", "secret": "", "proxy": proxy,
                  "email": _mb_peek(), "stage": "no_signup_token",
                  "diag": diag, "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
            # early=True: тот же ящик пойдёт в следующую попытку с другим прокси.
            return {"stage": "no_signup_token", "early": True}
        # ── signup: РАБОЧИЙ ПУТЬ через штатную форму (как в full_flow.py) ──
        # 🪤 Прежний путь — голый `fetch /api/auth/sign-up/access-key` с
        # ручным `X-Turnstile-Token` — не работает: токен из
        # `window.turnstile.getResponse()` не доезжает (остаётся пустым даже
        # при видимо пройденной капче), сервер отвечает 403 captcha_required
        # на КАЖДОЙ попытке (живой прогон 26.11: 6 из 11). Рабочий путь,
        # подтверждённый 25.11 (signup 200 → verify → вход → ключ → $0.10):
        # заполнить email/password, прожать CF-виджет на форме, нажать
        # ШТАТНУЮ кнопку — сайт сам шлёт POST /api/auth/sign-up/email.
        events = []
        bodies = {}
        pg.on("response", lambda r: _cap_signup(r, events, bodies))

        # 1. ждём готовности полей (на медленном прокси форма рисуется позже,
        #    чем input'ы готовы: fill тихо падал, и форма оставалась пустой)
        ready_fields = False
        for _ in range(20):
            try:
                ready_fields = bool(pg.evaluate(
                    "() => !!(document.querySelector('input[type=email],input[name=email]')"
                    " && document.querySelector('input[type=password]'))"))
            except Exception:
                ready_fields = False
            if ready_fields:
                break
            time.sleep(1.5)
        if not ready_fields:
            log(tag, "форма не отрисовалась (нет полей)")
            save({"idx": idx, "acc": "", "secret": "", "proxy": proxy,
                  "email": _mb_peek(), "stage": "no_fields",
                  "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
            return {"stage": "no_fields", "early": True}

        # 2. Ящик нужен прямо сейчас: ждём фоновое создание (обычно уже готов).
        mailbox = _mb_resolve()
        if not (mailbox or {}).get("addr"):
            log(tag, "ящик не создан — регистрацию не начать")
            save({"idx": idx, "acc": "", "secret": "", "proxy": proxy,
                  "email": "", "stage": "mailbox_fail",
                  "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
            return None
        # заполняем email/password и сверяем фактическое содержимое
        pw = "Ul" + str(idx) + "!x" + "".join(random.choices(string.ascii_letters, k=4))
        try:
            eb = pg.locator("input[type=email],input[name=email]").first
            eb.click()
            eb.fill(mailbox["addr"])
            time.sleep(0.5)
            pb = pg.locator("input[type=password]").first
            pb.click()
            pb.fill(pw)
        except Exception as e:
            log(tag, "fill FAIL:", str(e)[:80])
        vals = pg.evaluate(
            "() => ({e: (document.querySelector('input[type=email],input[name=email]')||{}).value"
            " ? document.querySelector('input[type=email],input[name=email]').value.length : -1,"
            " p: (document.querySelector('input[type=password]')||{value:''}).value.length})")
        log(tag, "поля:", vals)
        if not (vals and vals.get("e") and vals.get("p")):
            log(tag, "поля ПУСТЫЕ")
            save({"idx": idx, "acc": "", "secret": "", "proxy": proxy,
                  "email": mailbox["addr"], "stage": "empty_fields",
                  "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
            return {"stage": "empty_fields", "early": True}

        # 3. чекбокс согласия (без него кнопка серая)
        try:
            cb = pg.locator("input[type=checkbox]").first
            if cb.count() and not cb.is_checked():
                cb.check(force=True)
        except Exception:
            pass

        # 4. виджет на форме: прокрутить и прожать до исчезновения кадра
        # 🪤 Прежние 5 попыток по 4 с — чистая потеря: кадр виджета остаётся
        # даже после прохождения, признак успеха даёт сервер, не исчезновение.
        for att in range(1, 3):
            if not _cf_frame_geo(pg):
                break
            if _cf_click(pg):
                log(tag, f"форма: клик #{att}")
            time.sleep(3)
            if not _cf_frame_geo(pg):
                break

        # 5. ШТАТНАЯ кнопка: жмём до трёх раз, ждём POST sign-up/email в сети
        r = ""
        for attempt in range(1, 4):
            for sel in ("button:has-text('Create account')", "form button[type=submit]",
                        "button[type=submit]"):
                try:
                    btn = pg.locator(sel).first
                    if btn.count():
                        btn.click(timeout=8000)
                        break
                except Exception:
                    continue
            sent = wait_until(lambda: any("sign-up/email" in e["u"] for e in events), 12, 1)
            if sent:
                log(tag, "регистрация отправлена (попытка %d, %.1f с)" % (attempt, time.time() - t_acc))
                # Тело может доехать на 1-2 с позже статуса; ждём его коротко, а
                # если не пришло — ниже сработает fallback по `events` (статус).
                wait_until(lambda: bodies.get("/api/auth/sign-up/email"), 4, 0.5)
                r = bodies.get("/api/auth/sign-up/email", "")
                break
            # не ушло — могли не прожать виджет, пробуем ещё
            if _cf_frame_geo(pg):
                _cf_click(pg)
                time.sleep(4)

        if not r:
            # статус надёжнее тела: в Camoufox resp.text() часто падает,
            # и тела нет — но код ответа есть в events
            su = [e for e in events if "sign-up/email" in e["u"]]
            if su:
                r = str(su[-1].get("s")) + " " + str(su[-1].get("t", ""))[:200]
            else:
                r = bodies.get("auth/sign-up/email", "")
        log(tag, "signup:", str(r)[:120])
        if "200" not in str(r):
            stage = "captcha_required" if "captcha_required" in str(r) else "signup_fail"
            save({"idx": idx, "acc": "", "secret": "", "proxy": proxy,
                  "email": mailbox["addr"], "stage": stage,
                  "err": str(r)[:120], "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
            # 🪤 Аккаунт НЕ создан (POST не ушёл или сервер отказал) - ящик цел,
            # пробуем другой прокси. Раньше отказ без POST молча терял попытку.
            # Но IP-лимит площадки другой прокси не лечит, а на прямом канале
            # прокси один - повторять бессмысленно (замер 08:28: 429 5/24ч).
            limited = "ip_limit" in str(r) or "reached the limit" in str(r)
            if not proxy or limited:
                return None
            return {"stage": stage, "early": True}

        # 🔴 Аккаунт зарегистрирован — сразу пишем в банк почту, ПАРОЛЬ и user id.
        # Если прогон упадёт на verify/login/ключе, аккаунт не потерян: в UC он
        # существует, и по этим трём полям его можно добить вручную. Прежняя
        # версия сохраняла пароль только в конце и теряла его при любом сбое.
        m_uid = re.search(r'"id"\s*:\s*"([0-9a-f-]{36})"', str(r))
        uid_early = m_uid.group(1) if m_uid else ""
        save({"idx": idx, "acc": mailbox["addr"], "email": mailbox["addr"],
              "password": pw, "uid": uid_early, "proxy": proxy,
              "box": mailbox.get("triple"),
              "stage": "registered", "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
        log(tag, "registered: uid=%s, пароль сохранён в банк" % (uid_early or "?"))

        # verify-email: подтверждение почты ПО ССЫЛКЕ из письма.
        # 🪤 Кредит $0.10 начисляется сам при подтверждении почты — но без
        # перехода по ссылке emailVerified остаётся false, и trial/verify-email
        # потом возвращает 409/400. Рабочий путь (full_flow 25.11): письмо
        # «Verify your email address» → переход по ссылке В ТОМ ЖЕ контексте.
        link = read_verify_link(mailbox, deadline_s=180)
        if link:
            log(tag, "verify link:", link[:80])
            try:
                pg.goto(link, wait_until="commit", timeout=45000)
                time.sleep(2)
                # CF-заставка на странице верификации: ждём факт частым опросом,
                # а не шагом 3 с (18 с слепых пауз в прежней версии).
                for att in range(1, 15):
                    try:
                        body = str(pg.evaluate(
                            "() => (document.body?document.body.innerText:'').slice(0,300)"))
                    except Exception:
                        body = ""
                    low = body.lower()
                    if body and not ("security verification" in low
                                     or "just a moment" in low):
                        log(tag, "verify: контент появился (CF попыток: %d)" % (att - 1))
                        break
                    if _cf_frame_geo(pg):
                        _cf_click(pg)
                    time.sleep(1)
            except Exception as e:
                log(tag, "goto verify:", str(e)[:70])
        else:
            log(tag, "verify письма нет — кредит не начислился")
        # Замер: дала ли верификация сессию. Если когда-нибудь даст - логин
        # можно будет пропустить целиком (сейчас канон говорит, что нет).
        # Без try: глушилка скрыла строку в прогоне 08:02, теперь любой сбой
        # увиден в общем ERR.
        log(tag, "сессия после verify:", bool(session_of(pg)))

        
# login: РАБОЧИЙ ПУТЬ — email+пароль через штатную кнопку.
        # 🪤 Сессия email-регистрации не даёт: после verify сайт ведёт на
        # /login («Welcome back»). Прежний `sign-in/access-key` требовал
        # Turnstile-токен, которого нет — тот же 403, что и на signup.
        acc = mailbox["addr"]  # для email-аккаунтов входной идентификатор
        pg.goto(SITE + "/login", wait_until="commit", timeout=45000)
        login_events = []
        login_bodies = {}
        pg.on("response", lambda r: _cap_signup(r, login_events, login_bodies))
        ready = False
        # Ждать поле email, а не 2+27 с слепых шагов: опрос 0.75 с, потолок 15 с.
        for att in range(1, 21):
            try:
                ready = bool(pg.evaluate(
                    "() => Boolean(document.querySelector('input[type=email],input[name=email]'))"))
            except Exception:
                ready = False
            if ready:
                break
            if _cf_frame_geo(pg):
                _cf_click(pg)
            time.sleep(0.75)
        if not ready:
            log(tag, "форма входа не открылась")
            save({"idx": idx, "acc": acc, "secret": "", "proxy": proxy,
                  "email": mailbox["addr"], "stage": "no_login_form",
                  "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
            return None
        try:
            eb = pg.locator("input[type=email],input[name=email]").first
            eb.click()
            eb.fill(mailbox["addr"])
            time.sleep(0.5)
            pb = pg.locator("input[type=password]").first
            pb.click()
            pb.fill(pw)
        except Exception as e:
            log(tag, "fill login FAIL:", str(e)[:80])
        # виджет на форме входа
        # 🪤 Как и на signup: кадр виджета остаётся и после прохождения, признак
        # успеха — ответ sign-in. Двух кликов по 3 с достаточно.
        for att in range(1, 3):
            if not _cf_frame_geo(pg):
                break
            _cf_click(pg)
            time.sleep(3)
        for sel in ("button:has-text('Sign in')", "button:has-text('Log in')",
                    "form button[type=submit]", "button[type=submit]"):
            try:
                btn = pg.locator(sel).first
                if btn.count():
                    btn.click(timeout=8000)
                    log(tag, "нажата:", sel[:40])
                    break
            except Exception:
                continue
        # 🪤 Ждём ОТВЕТ на sign-in и сессию, а не 8 секунд подряд: на быстром
        # прокси ответ приходит за 1-2 с, и прежняя пауза была чистой потерей.
        wait_until(lambda: next((v for k, v in login_bodies.items() if "sign-in" in k), ""), 15, 0.5)
        r = next((v for k, v in login_bodies.items() if "sign-in" in k), "")
        def _me():
            s = pg.evaluate(
                "async()=>{const r=await fetch('/api/account/me',{credentials:'include'});"
                "return r.status+' '+(await r.text()).slice(0,300);}")
            return s if '"user"' in str(s) else ""
        me = wait_until(_me, 8, 0.5) or str(_me())
        log(tag, "сессия:", str(me)[:90], "(%.1f с)" % (time.time() - t_acc))
        if '"user"' not in str(me):
            save({"idx": idx, "acc": acc, "secret": "", "proxy": proxy,
                  "email": mailbox["addr"], "password": pw, "uid": uid_early,
                  "link": link, "stage": "login_fail",
                  "err": str(me)[:100], "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
            return None

        # key: БЕЗ перехода на /dashboard/keys. Ключ создаёт
        # POST /api/account/keys с X-Account-ID и X-Client-Instance, а обе
        # величины доступны с ЛЮБОЙ страницы сайта - сессия уже стоит после
        # login. Прежний goto + до 20 с ожидания страницы были чистой потерей.
        secret = ""
        for attempt in range(3):
            me = pg.evaluate("async()=>{const r=await fetch('/api/account/me',{credentials:'include'});return r.status+' '+(await r.text());}")
            mu = re.search(r'"id"\s*:\s*"([0-9a-f-]{36})"', me)
            uid = mu.group(1) if mu else ""
            ci = pg.evaluate("()=>{try{return JSON.parse(localStorage.getItem('ul:security-browser')||'null')?.id||''}catch(e){return ''}}")
            k = pg.evaluate("""async (h) => {
                const r = await fetch('/api/account/keys', {method:'POST', credentials:'include',
                    headers:{'Content-Type':'application/json','X-Account-ID':h.uid,'X-Client-Instance':h.ci},
                    body: JSON.stringify({name:'k'+Date.now()})});
                return r.status + ' ' + (await r.text()).slice(0,400); }""", {"uid": uid, "ci": ci})
            if k.startswith("201"):
                try: secret = json.loads(k.split(" ", 1)[1]).get("secret", "")
                except Exception: pass
                break
            log(tag, "key attempt:", k[:100])
            if "account_changed" in k:
                pg.evaluate("()=>location.reload()")
                time.sleep(9)
            else:
                time.sleep(3)
        if not secret:
            log(tag, "NO KEY"); save({"idx": idx, "acc": acc, "secret": "", "proxy": proxy,
                                      "email": mailbox["addr"], "password": pw, "uid": uid,
                                      "link": link, "stage": "no_key"}); return None
        log(tag, "KEY ok", secret[:14] + "...", "(%.1f с)" % (time.time() - t_acc))
        bal = key_available_usd(secret)
        log(tag, "баланс ключа:", bal, "USD")

        # verify-email + claim (сессия уже загружена на /dashboard/keys — годится)
        ve = pg.evaluate("""async (h) => {
            const r = await fetch('/api/account/trial/verify-email', {method:'POST', credentials:'include',
                headers:{'Content-Type':'application/json','X-Account-ID':h.uid,'X-Client-Instance':h.ci},
                body: JSON.stringify({email: h.em})});
            return r.status + ' ' + (await r.text()).slice(0,150); }""", {"uid": uid, "ci": ci, "em": mailbox["addr"]})
        log(tag, "verify-email:", ve[:100])
        claimed = False
        if ve.startswith("200"):
            # 🪤 Письмо триала содержит ССЫЛКУ /verify-trial#token=..., а не
            # 6-значный код: wait_code искал код, не находил, и ключ оставался
            # с $0 (прогон 09:35). Сначала ссылка, код - фолбэк для старых писем.
            tlink = read_verify_link(mailbox, deadline_s=180, contains="verify-trial")
            ctok = tlink.split("#token=")[-1].split("&")[0] if "#token=" in tlink else ""
            if not ctok:
                cr = _mail_ask(mailbox, cmd="code", deadline=120, timeout=180)
                ctok = cr.get("code") or ""
            log(tag, "claim token:", bool(ctok), "из ссылки" if "#token=" in tlink else "")
            if ctok:
                c = pg.evaluate("""async (h) => {
                    const r = await fetch('/api/account/trial/claim', {method:'POST', credentials:'include',
                        headers:{'Content-Type':'application/json','X-Account-ID':h.uid,'X-Client-Instance':h.ci},
                        body: JSON.stringify({token: h.tok})});
                    return r.status + ' ' + (await r.text()).slice(0,150); }""", {"uid": uid, "ci": ci, "tok": ctok})
                log(tag, "claim:", c[:100])
                claimed = c.startswith("200")

        # 🪤 Баланс читался ДО trial-шага: кредит, начисленный при подтверждении
        # почты/claim, в запись и пул не попадал - аккаунт выглядел как $0 при
        # живой копейке. Перечитываем ключом после claim.
        bal2 = key_available_usd(secret)
        if bal2 is not None:
            bal = bal2
        if bal:
            log(tag, "баланс после claim:", bal, "USD")

        rec = {"idx": idx, "acc": acc, "secret": secret, "email": mailbox["addr"],
               "password": pw, "uid": uid, "link": link,
               "claimed": claimed, "balance": bal, "proxy": proxy.split("@")[-1],
               "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
        save(rec)
        # В пул хаба пишем ДО лога DONE: аккаунт уже рабочий (ключ есть), и
        # ротация должна видеть его, даже если claim не удался.
        save_pool(rec)
        log(tag, "DONE claimed:", claimed, "(%.1f с)" % (time.time() - t_acc))
        return rec
    except Exception as e:
        log(tag, "ERR", str(e)[:140])
        try:
            save({"idx": idx, "acc": locals().get("acc", ""), "secret": locals().get("secret", ""),
                  "email": mailbox["addr"], "password": locals().get("pw", ""),
                  "uid": locals().get("uid", locals().get("uid_early", "")),
                  "link": locals().get("link", ""),
                  "proxy": proxy, "stage": "exc", "err": str(e)[:120]})
        except Exception:
            pass
        return None
    finally:
        # Закрываем именно fox, а не ctx: Camoufox держит внутри playwright-цикл,
        # и простой ctx.close() оставлял висящую задачу («Task was destroyed but it
        # is pending», TargetClosedError после прогона).
        if fox is not None:
            try: fox.__exit__(None, None, None)
            except Exception: pass
        elif ctx is not None:
            try: ctx.close()
            except Exception: pass
        # 🪤 Ящик здесь НЕ гасим: им владеет воркер. При раннем отказе
        # (goto/CF) тот же живой процесс-ящик идёт в следующую попытку с
        # другим прокси; остановка — один раз в finally воркера.


def scrape_proxies(want=12, timeout=600):
    """Скрапим СВЕЖИЕ прокси нашим же скрапером хаба перед каждой волной.

    Почему каждый раз: бесплатные SOCKS5 дохнут за часы, а не дни — замер 24.11
    показал 8 мёртвых из 16 в списке суточной давности. Список «socks-alive.txt»
    живёт как вход, а не как истина: истина — то, что отдал скрапер сейчас.

    Возвращает список строк socks5://host:port или [] при неудаче.
    """
    import subprocess
    # 🪤 Путь к скраперу считается ОТ ФАЙЛА, как и путь пула: <repo>/tools/
    # proxy-validator. Хардкод C:/Users/... не работал на другой машине, а
    # теперь ещё и маскировался — скрипт молча уходил на старый список.
    validator = os.path.abspath(os.path.join(HERE, "..", "..", "tools", "proxy-validator"))
    out = os.path.join(HERE, "socks-fresh.txt")
    # 🎯 Свежий список моложе UC_SCRAPE_TTL (10 мин) не перескрапываем: прокси
    # всё равно живут минуты, а скрап всех источников стоит 1-3 мин. Форс -
    # UC_FORCE_SCRAPE=1.
    try:
        age = time.time() - os.path.getmtime(out)
        cached = [x.strip() for x in open(out, encoding="utf-8") if x.strip()]
        if cached and age < float(os.environ.get("UC_SCRAPE_TTL", "600"))                 and os.environ.get("UC_FORCE_SCRAPE") != "1":
            log(f"список {int(age)} с назад, {len(cached)} адресов — скрап пропущен")
            return cached
    except Exception:
        pass
    log(f"скрап свежих прокси (want={want})…")
    log(f"скрапер: {validator}")
    try:
        r = subprocess.run(
            [sys.executable, "-m", "proxy_scraper.find_for_host",
             "--host", "uncensoredlabs.dev", "--path", "/v1/models",
             "--want", str(want), "--json", "--out", out],
            cwd=validator, capture_output=True, text=True, timeout=timeout,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
    except Exception as e:
        log("скрап упал:", str(e)[:120])
        return []
    if r.returncode != 0:
        log("скрап rc:", r.returncode, (r.stderr or "")[-160:])
        return []
    try:
        fresh = [x.strip() for x in open(out, encoding="utf-8") if x.strip()]
    except Exception:
        fresh = []
    log(f"скрап дал {len(fresh)} прокси")
    return fresh


def main():
    # 🪤 Первый запуск на чужой машине: python-пакет camoufox стоит, а браузер
    # не скачан (`version.json` отсутствует) - падение на launch выглядит как
    # «ящик не создан»/EOF без причины. Говорим прямо и выходим.
    try:
        from camoufox.pkgman import camoufox_path
        camoufox_path()
    except Exception as e:
        log("Camoufox не установлен или не скачан:", str(e)[:200])
        log('Выполните в этом же интерпретаторе: "%s" -m camoufox fetch' % sys.executable)
        return 2
    ap = argparse.ArgumentParser()
    ap.add_argument("--per-ip", type=int, default=2, help="аккаунтов на прокси за прогон")
    ap.add_argument("--proxies", default=os.path.join(HERE, "socks-alive.txt"))
    ap.add_argument("--rounds", type=int, default=1, help="сколько прогонов по списку прокси")
    ap.add_argument("--want", type=int, default=0,
                    help="сколько прокси нужно (0 = свои прокси, иначе 12 со скрапом)")
    ap.add_argument("--parallel", type=int, default=3,
                    help="сколько аккаунтов гонять ОДНОВРЕМЕННО (каждому свой прокси)")
    ap.add_argument("--accounts", type=int, default=0,
                    help="ограничить число аккаунтов за прогон (0 = все прокси × per_ip)")
    ap.add_argument("--no-scrape", action="store_true",
                    help="не скрапить, взять готовый --proxies (отладка)")
    args = ap.parse_args()
    parallel = max(1, min(8, args.parallel))

    proxies = []
    # 🎯 Диагностический/аварийный режим: без прокси, с домашнего IP. Нужен, когда
    # свободные прокси не живут и надо проверить сам тракт signup→key→claim.
    # Лимит площадки 5/IP/24ч действует - это один-два аккаунта, не ферма.
    if os.environ.get('UC_DIRECT') == '1':
        proxies = ['']
        log('режим без прокси (UC_DIRECT=1): прямой канал, домашний IP')
    else:
        # Свои прокси (ноды флота) идут ПЕРВЫМИ: они стабильны и отвечают CF за
        # <1 с. Скрап добирает только недостачу до --want.
        # Флотские ноды (routing/own-proxies.txt) по умолчанию НЕ используем -
        # их всего 4, и они нужны другим задачам (решение владельца 07.12).
        # Включить для разовой диагностики: UC_OWN=1.
        own = read_own_proxies() if os.environ.get('UC_OWN') == '1' else []
        if own:
            log(f"свои прокси: {len(own)} (приоритет над скрапом)")
        proxies = own[:]
        # 🎯 По умолчанию работаем на СВОИХ прокси и не тратим минуты на свободные:
        # скрап включается только если явно просят больше адресов, чем есть в пуле.
        want = args.want or (len(own) if own else 12)
        need = max(0, want - len(proxies))
        if not args.no_scrape and need:
            scraped = scrape_proxies(want=need)
            proxies += [p for p in scraped if p not in proxies]
    if not proxies and os.environ.get('UC_DIRECT') != '1':
        proxies = [x.strip() for x in open(args.proxies, encoding="utf-8") if x.strip()]
        log(f"свежих нет — беру готовый список: {len(proxies)}")
    if not proxies:
        log("нет живых прокси"); return 2
    log(f"пул: {len(proxies)} прокси × {args.per_ip} акк × {args.rounds} раунд(ов) · параллельно {parallel}")

    # ── очередь задач: один АККАУНТ = один ящик; прокси берётся из общего пула ──
    # 🪤 Раньше задача была парой (прокси, аккаунт): если прокси мёртв или CF не
    # пройден, ящик сжигался вместе с попыткой. Ящик дороже прокси — smailpro-
    # аккаунт создаётся один раз. Теперь при раннем отказе тот же ящик идёт в
    # следующую попытку с ДРУГИМ адресом (EARLY_TRIES), а бюджет 5/24ч на адрес
    # считается явно: per_ip × rounds регистраций, не больше.
    # 🪤 Лимит площадки — 5 signup на IP за 24 часа (`signup_ip_limit`), а не
    # «5 на раунд»: per_ip × rounds мог дать 10 регистраций с одного адреса, и
    # лишние падали бы по IP-лимиту. Бюджет адреса режем пятёркой.
    budget_per_proxy = min(5, args.per_ip * args.rounds)
    # 🛠 Число задач решается ПОСЛЕ прогрева пула (ниже): считать по всему
    # списку значит нарезать работу на мёртвые адреса, а считать до прогрева -
    # получить ноль, потому что карты годности ещё нет.
    # 🪤 Последовательная предпроверка по 20 с на мёртвый адрес складывалась в
    # минуты ещё до первого ящика. Проверяем весь список ПАРАЛЛЕЛЬНО, один раз:
    # результат кешируется, мёртвые сразу получают бюджет 0.
    t_pc = time.time()
    from concurrent.futures import ThreadPoolExecutor as _TPE

    # ── Фаза 1: curl. Дешёвый отсев недоступных и жёстко заблокированных.
    with _TPE(max_workers=min(8, len(proxies))) as _pre:
        precheck = dict(zip(proxies, _pre.map(proxy_http_ok, proxies)))
    curl_ok = [px for px in proxies if precheck.get(px)]
    log(f"curl-проверка /signup: живых {len(curl_ok)} из {len(proxies)} за {time.time() - t_pc:.1f} с")

    # ── Фаза 2: ПРОГРЕВ ПУЛА. Главный отсев - браузером, ДО рега-цикла.
    # 🪤 Раньше браузерная проверка шла внутри воркера: три воркера перебирали
    # по одному адресу, и прогон кончался «0 аккаунтов» при 8 curl-живых.
    # Теперь каждый кандидат проверяется параллельно (столько колёс, сколько
    # браузеров подняли), а в очередь задач попадают ТОЛЬКО прошедшие.
    # Стоимость: один тёплый Camoufox на слот + по ~5-20 с на кандидата.
    warmed_good = set()
    if os.environ.get('UC_PREFLIGHT', '1') != '0' and curl_ok:
        # 🪤 ДВА sync-Camoufox в одном процессе невозможны (Playwright Sync API
        # падает «inside the asyncio loop», та же грабля, что у почты). Поэтому
        # прогрев - ОДИН браузер и несколько КОНТЕКСТОВ, опрашиваемых в общем
        # цикле: один прокси-адрес на контекст, все ждут форму одновременно.
        slots = max(1, min(int(os.environ.get('UC_PREFLIGHT_SLOTS', parallel + 2)),
                           len(curl_ok)))
        good, bad = [], []
        warmer = None
        try:
            warmer = Camoufox(headless=False, humanize=10.0, os="windows",
                              disable_coop=True, main_world_eval=True,
                              i_know_what_im_doing=True, window=(1280, 900))
            wb = warmer.__enter__()
        except Exception as e:
            log('прогрев: браузер не поднялся — проверю по ходу:', str(e)[:90])
            wb = None
        if wb is not None:
            t_bp = time.time()
            queue_px = list(curl_ok)
            active = []          # [{ctx, pg, px, until}]
            while queue_px or active:
                while queue_px and len(active) < slots:
                    px = queue_px.pop(0)
                    try:
                        c = wb.new_context(**context_options(px))
                        pg = c.new_page()
                        pg.set_default_timeout(15000)
                        try:
                            pg.goto(SITE + "/signup", wait_until="commit", timeout=30000)
                        except Exception:
                            bad.append(px)
                            try: c.close()
                            except Exception: pass
                            continue
                        # 🪤 Дедлайн СТАВИТСЯ ПОСЛЕ goto: при 5 контекстах
                        # загрузка идёт дольше 20 с, и окно истекало ещё до
                        # первого опроса - прогрев давал 0 при живых адресах.
                        active.append({"ctx": c, "pg": pg, "px": px,
                                       "until": time.time() + WARM_SECONDS})
                    except Exception:
                        bad.append(px)
                still = []
                for a in active:
                    try:
                        if a["pg"].evaluate(
                                "() => !!(document.querySelector('input[type=email],input[name=email]'))"):
                            good.append(a["px"])
                            try: a["ctx"].close()
                            except Exception: pass
                            continue
                    except Exception:
                        pass
                    if time.time() < a["until"]:
                        if _cf_frame_geo(a["pg"]):
                            _cf_click(a["pg"])
                        still.append(a)
                    else:
                        bad.append(a["px"])
                        try: a["ctx"].close()
                        except Exception: pass
                active = still
                if not active and not queue_px:
                    break
                time.sleep(0.6)
            warmed_good = set(good)
            log(f"прогрев пула: форма открылась у {len(good)} из {len(curl_ok)} "
                f"за {time.time() - t_bp:.1f} с (контекстов {slots})")
            try: warmer.__exit__(None, None, None)
            except Exception: pass
            good_set = set(good)
            precheck = {px: (px in good_set) for px in proxies}
            if good:
                proxies = good + [px for px in proxies if px not in good_set]
            else:
                # 🪤 Ноль в прогреве не значит «нет прокси»: окно могло быть
                # коротким, а воркер сам проверит браузером. Возвращаем
                # curl-живых, иначе один неудачный прогрев обнуляет весь прогон
                # (замер 08.12: три раза по 0 при 9 curl-живых).
                log('прогрев: 0 годных — отдаю curl-живых воркерам на их проверку')
                proxies = curl_ok + [px for px in proxies if px not in curl_ok]
                precheck = {px: True for px in curl_ok}
        else:
            log('прогрев пула пропущен — проверка по ходу воркера')

    ready_count = sum(1 for px in proxies if precheck.get(px, True))
    total_tasks = max(0, ready_count) * budget_per_proxy
    if args.accounts > 0:
        total_tasks = min(total_tasks, args.accounts)
    log(f"план: готовых прокси {ready_count} × бюджет {budget_per_proxy} "
        f"-> аккаунтов {total_tasks} (лимит площадки 5/IP/24ч)")
    if total_tasks == 0:
        log("прогрев не дал ни одного пригодного прокси — регистрация не начинается")
        return 1
    task_q = queue.Queue()
    done_q = queue.Queue()
    idx_base = int(time.time()) % 100000
    for i in range(total_tasks):
        task_q.put(idx_base + i + 1)

    # 🎯 Не прошедшие прогрев адреса получают бюджет 0 - они больше не
    # всплывают в воркере, где раньше съедали переключения.
    proxy_budget = {px: (budget_per_proxy if precheck.get(px, True) else 0) for px in proxies}
    proxy_used = {px: 0 for px in proxies}
    proxy_checked = dict(precheck)
    proxy_lock = threading.Lock()
    proxy_cursor = {'i': 0}
    stats = {'cf_blocked': 0}

    def reserve_proxy():
        """Следующий живой прокси с остатком бюджета; каждый проверяется один раз."""
        n = len(proxies)
        for _ in range(n):
            with proxy_lock:
                start = proxy_cursor['i']
                px = None
                for k in range(n):
                    cand = proxies[(start + k) % n]
                    if proxy_used[cand] < proxy_budget[cand]:
                        px = cand
                        proxy_cursor['i'] = (start + k + 1) % n
                        break
                if px is None:
                    return None
                proxy_used[px] += 1
                known = proxy_checked.get(px)
            if known is None:
                known = proxy_http_ok(px)
                with proxy_lock:
                    proxy_checked[px] = known
            if known:
                return px
            # Мёртвый адрес не берём вовсе: возвращаем попытку и обнуляем бюджет.
            log(f"прокси {mask_proxy(px)}: нет ответа на /signup за "
                f"{int(PROXY_CHECK_TIMEOUT)} с — пропуск")
            with proxy_lock:
                proxy_used[px] = max(0, proxy_used[px] - 1)
                proxy_budget[px] = 0
        return None

    def refund_proxy(px, stage):
        """Ранний отказ не дошёл до signup-POST — IP-бюджет не потрачен.

        🪤 Но CF-отказ (`no_signup_token`) — это вердикт адресу, а не разовый
        сбой: другой аккаунт через него сгорит так же. Такой прокси выводим из
        пула целиком, чтобы не жечь ящики и время на заведомо заблокированный IP.
        """
        with proxy_lock:
            proxy_used[px] = max(0, proxy_used[px] - 1)
            # 🪤 «Умер при использовании» и CF-отказ - вердикт адресу в этом
            # прогоне: возвращать его в пул значит перебирать по кругу те же
            # трупы (прогон 08:28: два адреса гонялись до лимита переключений).
            if stage in ("no_signup_token", "dead_at_use"):
                if stage == "no_signup_token" and proxy_budget[px] > 0:
                    stats['cf_blocked'] += 1
                proxy_budget[px] = 0

    made = claimed = 0
    money = 0
    counter_lock = threading.Lock()

    def worker():
        nonlocal made, claimed, money
        # 🎯 Тёплый браузер на воркер (только прямой канал): экономит ~15 с
        # холодного старта Camoufox на каждом аккаунте. Контекст новый на аккаунт,
        # куки/локальное хранилище не переезжают.
        warm = None
        warm_browser = None
        while True:
            try:
                idx = task_q.get_nowait()
            except queue.Empty:
                return
            holder = None
            try:
                # Тёплый браузер: прямой канал всегда, прокси-прогоны - по
                # умолчанию (UC_WARM_PROXY=0 отключает), прокси и гео на контексте.
                if (os.environ.get('UC_DIRECT') == '1'
                        or os.environ.get('UC_WARM_PROXY', '1') != '0') and warm_browser is None:
                    try:
                        warm = Camoufox(headless=False, humanize=10.0, os="windows",
                                        disable_coop=True, main_world_eval=True,
                                        i_know_what_im_doing=True, window=(1280, 900))
                        warm_browser = warm.__enter__()
                        log('[warm] браузер воркера поднят')
                    except Exception as e:
                        log('[warm] браузер не поднялся:', str(e)[:80])
                        warm_browser = None
                px = reserve_proxy()
                if px is None:
                    log(f"[{idx}] живых прокси с бюджетом не осталось — пропуск")
                    continue
                rec = None
                # 🪤 Счётчики РАЗДЕЛЬНЫЕ: неудача перепроверки прокси не тратит
                # попытку браузера. Иначе три мёртвых адреса подряд съедают все
                # попытки, и до самой регистрации дело не доходит (прогон 07.12).
                browser_tries = EARLY_TRIES
                switches = 0
                while browser_tries > 0:
                    # 🪤 Для адресов, только что прошедших БРАУЗЕРНЫЙ прогрев,
                    # curl-перепроверка вредна: curl строже браузера (замер
                    # 08.12 - прогретый адрес через 40 с не прошёл curl, хотя
                    # в браузере форма открывалась). Падение поймает farm_one.
                    if px not in warmed_good and not proxy_http_ok(px):
                        log(f"[{idx}] прокси {mask_proxy(px)} сейчас не проходит /signup — другой")
                        refund_proxy(px, "dead_at_use")
                        switches += 1
                        if switches > 6:
                            break
                        nxt = reserve_proxy()
                        if nxt is None:
                            break
                        px = nxt
                        continue
                    # 🎯 Браузерная предпроверка: curl пропустил, но форма может
                    # не открыться (невидимый челлендж). Проверяем ДО создания
                    # ящика, чтобы не тратить его на такой адрес.
                    # адрес уже подтверждён прогревом - браузерную проверку
                    # повторять не нужно (экономит 5-20 с на аккаунт)
                    if px not in warmed_good and not preflight_proxy(warm_browser, px):
                        log(f"[{idx}] предпроверка браузером: форма не открылась "
                            f"({mask_proxy(px)}) — другой прокси")
                        refund_proxy(px, "dead_at_use")
                        switches += 1
                        if switches > 6:
                            break
                        nxt = reserve_proxy()
                        if nxt is None:
                            break
                        px = nxt
                        continue
                    # Прокси годен - только теперь ящик в фоне, пока идёт реальная
                    # CF-заставка (создание smailpro ~8-15 с прячется за ней).
                    if holder is None:
                        holder = {"event": threading.Event(), "mb": None}

                        def _mk_mail(_h=holder, _idx=idx):
                            for _mtry in range(1, 3):
                                m = make_mailbox(None)
                                if m:
                                    _h["mb"] = m
                                    break
                                log(f"[{_idx}] mailbox FAIL — повтор {_mtry}/2")
                            _h["event"].set()

                        threading.Thread(target=_mk_mail, daemon=True).start()
                        log(f"[{idx}] ящик в фоне, прокси:", mask_proxy(px))
                    browser_tries -= 1
                    rec = farm_one(None, idx, px, holder, warm_browser)
                    if rec and rec.get("early"):
                        refund_proxy(px, rec.get("stage"))
                        nxt = reserve_proxy()
                        if nxt is None:
                            break
                        log(f"[{idx}] ранний отказ ({rec.get('stage')}) — тот же ящик, "
                            f"другой прокси, попыток браузера осталось {browser_tries}")
                        px = nxt
                        continue
                    break
                if rec and rec.get("secret"):
                    with counter_lock:
                        made += 1
                        if rec.get("claimed"): claimed += 1
                        if isinstance(rec.get("balance"), (int, float)) and rec["balance"] > 0:
                            money += 1
                else:
                    log(f"[{idx}] попытка без результата")
            except Exception as e:
                log(f"[{idx}] farm ERR", str(e)[:120])
            finally:
                if holder is not None:
                    # дождаться фоновый ящик, чтобы не оставить процесс висеть
                    try:
                        holder["event"].wait(timeout=200)
                    except Exception:
                        pass
                    mb = holder.get("mb")
                    if mb:
                        _mail_stop(mb)
                done_q.put(idx)

    # 🪤 ThreadPoolExecutor вместо ручных Thread: исключение воркера не убивает
    # пул, а join прост. Каждый аккаунт поднимает СВОЙ Camoufox (farm_one), окно
    # своё — окно владельца не трогается.
    from concurrent.futures import ThreadPoolExecutor
    n_workers = min(parallel, total_tasks)
    log(f"воркеров: {n_workers}, задач: {total_tasks}")
    with ThreadPoolExecutor(max_workers=n_workers) as pool:
        for _ in range(n_workers):
            pool.submit(worker)
        # ждём: done_q наполняется по одному на завершённую задачу
        for _ in range(total_tasks):
            done_q.get()

    log(f"ИТОГО: {made} аккаунтов, {money} с балансом ({claimed} claim200), "
        f"CF-адресов заблокировано: {stats['cf_blocked']}, банк: {BANK}")
    return 0 if made else 1


if __name__ == "__main__":
    sys.exit(main())
