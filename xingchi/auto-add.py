#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
xingchi/auto-add.py

Авторега xingchiapi.com без человека. Движок - Camoufox (Firefox без CDP): Turnstile
Cloudflare на форме регистрации проходит сам, humanize гасит поведенческие проверки.

Цепочка (замер 14.12.2026, живой прогон с этого хоста):
  1. GET https://xingchiapi.com/register?aff=<код>  - SPA панели
  2. Turnstile: ждём непустой `input[name=cf-turnstile-response]`
  3. POST /api/v1/auth/register {email,password,turnstile_token,aff_code} -> access_token
  4. POST /api/v1/user/checkin (Bearer) -> +$300 на баланс
  5. GET  /api/v1/groups/available -> id рабочей группы (GPT公益 = 3)
  6. POST /api/v1/keys {name,group_id} -> sk-...
  7. POST на дашборд /__switch/api/xc/add -> запись в пул вкладки (+ пара токенов панели)

🔴 ЧЕК-ИН ЕЖЕДНЕВНЫЙ, А НЕ РАЗОВЫЙ. У основного аккаунта в пуле `total_count: 12`,
`total_amount: 3600` - то есть $300 в СУТКИ. Claim в хабе читает сессию панели из
браузерного профиля, а профиля у автореги нет и быть не может: Camoufox - это Firefox,
Chromium его хранилище не читает. Поэтому пара `access_token` + `refresh_token` из ответа
регистрации уезжает в пул полем `panel`, и `routing/lib/xingchi-panel-session.js` умеет
путь без профиля (ротация через `/api/v1/auth/refresh` пишется обратно в пул). Без этой
связки свежий аккаунт забрал бы $300 ровно один раз и через сутки остался без Claim.

🔴 ПОЧТА НЕ НУЖНА. `GET /api/v1/settings/public` отдаёт `email_verify_enabled: false`:
письмо не отправляется и не проверяется, ящик в цепочке отсутствует вовсе. Драйвер
всё равно спрашивает почту, но любой синтаксически годный адрес подходит - сверка
14.12: регистрация на `mailinator.com` прошла, ключ живой, инференс 200.

🔴 ПРОКСИ НЕ НУЖЕН. Первый прогон 14.12 шёл ПРЯМО с домашнего IP: Turnstile пройден
за ~10 с, шесть сетевых шагов без единого отказа. Поэтому ярус по умолчанию `none`.
Прокси подключается флагом `--proxy` (или `--tier own|scraper`), когда площадка
начнёт резать по IP - тогда же пригодится ротация.

🔴 ГРУППА ОБЯЗАТЕЛЬНА, БЕЗ НЕЁ КЛЮЧ МЁРТВ. Замер 14.12 на двух прогонах подряд:
- ключ БЕЗ `group_id` создаётся (HTTP 200, `sk-…` на руках), но КАЖДЫЙ запрос к нему -
  `403 API Key is not assigned to any group and cannot be used`. Ни каталога, ни баланса;
- ключ с `group_id: 3` (`GPT公益`) сразу живой: `/v1/usage` -> `isValid:true`,
  баланс $300 от чек-ина, `/v1/models` -> `gpt-6.3-astra`, инференс 200.
Поэтому группа не опция: `--group auto` (по умолчанию) спрашивает
`GET /api/v1/groups/available` и берёт ПЕРВУЮ доступную, `--group <id>` фиксирует номер.
🪤 Ключи из партии `keys_100.txt` во второй половине видят 26 моделей и отвечают
`insufficient dedicated balance for this group` - это ДРУГАЯ группа с пустым балансом,
а не признак, что группы не нужны. Деньги чек-ина лежат на пользовательском балансе и
в группе `GPT公益` они видны как astra-каталог.

Маркеры для дашборда (stdout, по строке):
  XC_STAGE {json}          - этап прогона
  XC_AUTOADD_RESULT {json} - итог одной попытки

Коды возврата: 1 не запустился, 2 форма не появилась, 3 Turnstile не пройден,
4 регистрация отклонена, 5 ключ не снят, 6 в пул не завёл.

Запуск:
  python xingchi/auto-add.py [--count 1] [--group 0] [--aff CODE] [--proxy URL|none]
"""

import argparse
import asyncio
import json
import random
import re
import string
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

from camoufox.async_api import AsyncCamoufox

DIR = Path(__file__).resolve().parent
OUT = DIR / "accounts.jsonl"

# Рефка владельца (та же, что на вкладке) - она же даёт +$200 второй стороне.
# 🔴 Реф-код НЕ по умолчанию (14.12.2026). Раньше здесь стояла константа UJAXQ4QTR94U,
# и КАЖДЫЙ авторег приходил по приглашению одного и того же аккаунта. Площадка видит
# такую цепочку целиком: растёт число приглашённых - и рубится корень. Так умер рабочий
# ключ WormAlien (401 `User account is not active` при живом балансе $3716).
# Теперь рефка включается ТОЛЬКО явным `--aff КОД`. Пустое значение - регистрация без
# пригласителя: цепочка не строится. Плата известна и принята: аккаунт без рефки
# стартует без бонуса от приглашения.
REF_AFF = ""
REG_URL = "https://xingchiapi.com/register"
PANEL_ORIGIN = "https://xingchiapi.com"
DASH_ADD = "http://127.0.0.1:8200/__switch/api/xc/add"
DASH_SET_BALANCE = "http://127.0.0.1:8200/__switch/api/xc/set-balance"

# 🪤 `xingchiapi.com` и `api.xingchiapi.com` - РАЗНЫЕ хосты. Регистрация и кабинет живут
# на панели, инференс - на api-хосте. Все шаги автореги идут на панель.
TS_WAIT = 120          # секунд на Turnstile
FORM_WAIT = 90000      # мс на появление формы
PASSWORD = "Fx"        # префикс пароля, остальное случайное

# Снимаем защиты Firefox, которые мешают автоматической загрузке форм (как в vani/odyssey):
# трекинг-протекция, safebrowsing, https-only. Без этого Turnstile иногда не докручивается.
FF_PREFS = {
    "privacy.trackingprotection.enabled": False,
    "privacy.trackingprotection.pbmode.enabled": False,
    "privacy.trackingprotection.socialtracking.enabled": False,
    "privacy.trackingprotection.cryptomining.enabled": False,
    "privacy.trackingprotection.fingerprinting.enabled": False,
    "browser.safebrowsing.malware.enabled": False,
    "browser.safebrowsing.phishing.enabled": False,
    "browser.safebrowsing.downloads.enabled": False,
    "browser.safebrowsing.blockedURIs.enabled": False,
    "dom.security.https_only_mode": False,
    "dom.security.https_only_mode_pbm": False,
    "signon.rememberSignons": False,
    "extensions.enabledScopes": 0,
    "datareporting.healthreport.uploadEnabled": False,
    "toolkit.telemetry.enabled": False,
    "app.shield.optoutstudies.enabled": False,
}


def log(kind, msg):
    print(f"[{datetime.now():%H:%M:%S}] {kind:<9} {msg}", flush=True)


def stage(name, note=""):
    print(f"stage: {name}" + (f" | {note}" if note else ""), flush=True)
    print("XC_STAGE " + json.dumps({"stage": name, "note": note or None}, ensure_ascii=False), flush=True)


def flat(s, n):
    return re.sub(r"\s+", " ", str(s if s is not None else ""))[:n]


def rnd(n):
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=n))


def make_email(domain):
    return rnd(10) + "@" + domain


def make_password():
    # Требования панели не заявлены; буквы+цифры+спецсимвол проходят (замер 14.12).
    return PASSWORD + "".join(random.choices(string.ascii_letters + string.digits, k=10)) + "!9a"


def save(rec):
    with open(OUT, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def register_in_dashboard(email, key, name, balance=None, panel=None, login=None):
    """Кладёт аккаунт в пул вкладки. Ключ сохраняется и при неудаче - он живой.

    🪤 /xc/add НЕ принимает баланс: запись приезжает с `balance: null` и бейджем
    `unknown`, хотя деньги на ключе уже есть. Поэтому сразу после добавления зовём
    штатную ручку баланса (`/xc/set-balance`) с известной суммой - она сама делает
    живой чек ключа и пишет анкер. Без этого владелец видел «$—» у каждой свежей
    строки и жал кнопку «Балансы всех» руками.

    🔴 `panel` - пара токенов панели (access+refresh) из ответа регистрации, `login` -
    email и пароль аккаунта. Чек-ин ЕЖЕДНЕВНЫЙ, а Claim читает сессию панели.

    🪤 Кук у панели НЕТ ВОВСЕ - замер 14.12: ни `/auth/register`, ни `/auth/refresh`,
    ни Claim не отдают `Set-Cookie`, а без заголовка `Authorization` панель отвечает
    `401 Authorization header is required`. Поэтому «сессия» здесь - это пара токенов,
    и сохранять её надо именно парой. Пара нужна не «на всякий случай»: `refresh`
    ОДНОРАЗОВЫЙ (`REFRESH_TOKEN_INVALID` на повтор), значит каждый обмен обязан
    вернуться в пул, иначе Claim умрёт на втором дне.

    Пароль кладём, потому что токены можно потерять целиком (отзыв, чистая машина), а
    вход паролем проверен живьём 14.12: форма + Turnstile + `/auth/login` -> свежая пара.
    """
    payload = {"email": email, "api_key": key, "name": name}
    if panel:
        payload["panel"] = panel
    if login:
        payload["login"] = login
    body = json.dumps(payload).encode("utf-8")
    try:
        req = urllib.request.Request(DASH_ADD, data=body, method="POST")
        req.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(req, timeout=20) as r:
            ans = json.loads(r.read().decode("utf-8") or "{}")
    except Exception as e:
        log("ДАШБОРД", f"в пул не завёл ({flat(str(e), 80)}) - ключ всё равно в маркере")
        return None

    if not ans.get("ok"):
        log("ДАШБОРД", f"в пул не завёл: {flat(ans.get('error'), 80)}")
        return None
    log("ДАШБОРД", f"аккаунт заведён в пул: {ans.get('id')}")

    if balance is not None:
        try:
            b_body = json.dumps({"api_key": key, "balance": balance}).encode("utf-8")
            b_req = urllib.request.Request(DASH_SET_BALANCE, data=b_body, method="POST")
            b_req.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(b_req, timeout=30) as r:
                b_ans = json.loads(r.read().decode("utf-8") or "{}")
            if b_ans.get("ok"):
                log("БАЛАНС", f"✅ ${balance} записан в пул")
            else:
                log("БАЛАНС", f"⚠️ не записал: {flat(b_ans.get('error'), 80)}")
        except Exception as e:
            log("БАЛАНС", f"⚠️ не записал ({flat(str(e), 80)}) - чек ключа всё равно прошёл")
    return ans.get("id")


def probe_key(key):
    """Живая проверка ключа: баланс + каталог + один инференс astra.

    Не спрашиваем площадку «а рабочий ли ключ» риторически: `/v1/usage` отдаёт
    `isValid` и баланс, а `/v1/models` - ровно тот каталог, который ключ видит.
    Возвращает dict с этими числами либо ошибкой.
    """
    headers = {
        "authorization": "Bearer " + key,
        "user-agent": "codex_cli_rs/0.150.0",
        "content-type": "application/json",
    }
    out = {}
    try:
        req = urllib.request.Request("https://api.xingchiapi.com/v1/usage", headers=headers)
        with urllib.request.urlopen(req, timeout=25) as r:
            d = json.loads(r.read().decode("utf-8"))
        out["balance"] = d.get("balance")
        out["isValid"] = d.get("isValid")
    except Exception as e:
        out["usageError"] = flat(str(e), 80)
    try:
        req = urllib.request.Request("https://api.xingchiapi.com/v1/models", headers=headers)
        with urllib.request.urlopen(req, timeout=25) as r:
            d = json.loads(r.read().decode("utf-8"))
        out["models"] = [m.get("id") for m in (d.get("data") or [])]
    except Exception as e:
        out["modelsError"] = flat(str(e), 80)
    return out


async def fetch_json(page, path, *, method="GET", token=None, payload=None):
    """Запрос из контекста страницы: cookie/заголовки панели уже на месте.

    🪤 Через `page.evaluate`, а не `page.request`: у панели CORS настроен на свой
    origin, и внешний запрос отдал бы префлайт-отказ на видном месте.
    """
    js = """async ({path, method, token, payload}) => {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = 'Bearer ' + token;
        const init = { method, headers };
        if (payload !== null) init.body = JSON.stringify(payload);
        try {
            const r = await fetch(path, init);
            let j = null;
            try { j = await r.json(); } catch (e) { j = null; }
            return { status: r.status, body: j };
        } catch (e) {
            return { status: 0, body: null, error: String(e) };
        }
    }"""
    return await page.evaluate(js, {
        "path": path, "method": method, "token": token, "payload": payload,
    })


async def register_one(idx, args):
    email = make_email(args.domain)
    password = make_password()
    tag = f"[{idx}]"
    rec = {"email": email, "password": password, "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}

    kwargs = dict(
        headless=not args.headed,
        humanize=True,
        locale="ru-RU",
        os="windows",
        firefox_user_prefs=FF_PREFS,
    )
    if args.proxy and args.proxy != "none":
        kwargs["proxy"] = {"server": args.proxy}
        kwargs["geoip"] = True

    t0 = time.time()
    try:
        async with AsyncCamoufox(**kwargs) as browser:
            page = await browser.new_page()

            # ── 1. Форма регистрации ────────────────────────────────────────────
            stage("form", "открываю регистрацию")
            url = REG_URL + (f"?aff={args.aff}" if args.aff else "")
            await page.goto(url, wait_until="domcontentloaded", timeout=120000)
            try:
                await page.wait_for_selector('input[autocomplete="email"]', timeout=FORM_WAIT)
            except Exception:
                stage("form", "форма не появилась")
                rec["error"] = "форма не появилась"
                save(rec)
                return 2, rec
            log("ФОРМА", f"✅ появилась за {time.time() - t0:.0f} с")

            # ── 2. Turnstile ────────────────────────────────────────────────────
            stage("turnstile", f"жду токен до {TS_WAIT} с")
            token = ""
            deadline = time.time() + TS_WAIT
            while time.time() < deadline:
                await asyncio.sleep(1.5)
                try:
                    token = await page.evaluate(
                        """() => { const i = document.querySelector('input[name="cf-turnstile-response"]'); return i ? i.value : ''; }"""
                    )
                except Exception:
                    token = ""
                if token:
                    break
            if not token:
                stage("turnstile", "токена нет")
                log("КАПЧА", f"❌ Turnstile не выдал токен за {TS_WAIT} с")
                rec["error"] = "turnstile timeout"
                save(rec)
                return 3, rec
            log("КАПЧА", f"✅ токен {len(token)} симв.")

            # ── 3. Регистрация ──────────────────────────────────────────────────
            stage("register", "POST /api/v1/auth/register")
            payload = {"email": email, "password": password, "turnstile_token": token}
            if args.aff:
                payload["aff_code"] = args.aff
            reg = await fetch_json(page, "/api/v1/auth/register", method="POST", payload=payload)
            body = reg.get("body") or {}
            if reg["status"] >= 400 or (body.get("code") not in (0, None)):
                log("РЕГИСТРАЦИЯ", f"❌ HTTP {reg['status']}: {flat(json.dumps(body, ensure_ascii=False), 160)}")
                rec.update({"error": "register rejected", "status": reg["status"], "answer": body})
                save(rec)
                return 4, rec
            data = body.get("data") or body
            access = data.get("access_token")
            if not access:
                log("РЕГИСТРАЦИЯ", f"❌ нет access_token в ответе: {flat(json.dumps(body, ensure_ascii=False), 160)}")
                rec.update({"error": "no access_token", "answer": body})
                save(rec)
                return 4, rec
            rec["user_id"] = (data.get("user") or {}).get("id") if isinstance(data.get("user"), dict) else None
            log("РЕГИСТРАЦИЯ", f"✅ {email} · user {rec['user_id']}")

            # ── 4. Чек-ин (+$300) ───────────────────────────────────────────────
            stage("checkin", "POST /api/v1/user/checkin")
            ci = await fetch_json(page, "/api/v1/user/checkin", method="POST", token=access, payload={})
            ci_body = ci.get("body") or {}
            ci_data = ci_body.get("data") or {}
            amount = ci_data.get("amount")
            balance_after = ci_data.get("new_balance")
            rec["checkin"] = {"status": ci["status"], "amount": amount, "balance": balance_after,
                              "answer": ci_body}
            if ci["status"] < 400 and ci_body.get("code", 0) == 0:
                log("ЧЕК-ИН", f"✅ +${amount} (баланс ${balance_after})")
            else:
                log("ЧЕК-ИН", f"⚠️ HTTP {ci['status']}: {flat(json.dumps(ci_body, ensure_ascii=False), 120)}")

            # ── 5. Группа ключа ─────────────────────────────────────────────────
            # 🔴 Без `group_id` ключ создаётся, но каждый запрос к нему - 403
            # `API Key is not assigned to any group`. Поэтому группу берём ВСЕГДА:
            # заданную владельцем либо первую доступную из `/api/v1/groups/available`.
            stage("group", "спрашиваю доступные группы")
            group_id = args.group or None
            groups_answer = None
            if not group_id:
                gr = await fetch_json(page, "/api/v1/groups/available", token=access)
                groups_answer = gr.get("body") or {}
                try:
                    rows = groups_answer.get("data") or []
                    if rows:
                        group_id = rows[0].get("id")
                        log("ГРУППА", f"✅ первая доступная: id={group_id} · {flat(rows[0].get('name'), 40)}")
                    else:
                        log("ГРУППА", "⚠️ список групп пуст")
                except Exception as e:
                    log("ГРУППА", f"⚠️ не разобрал ответ: {flat(str(e), 80)}")
            else:
                log("ГРУППА", f"использую заданную группу id={group_id}")

            if not group_id:
                log("КЛЮЧ", "❌ без группы ключ нерабочий - прерываю, чтобы не заводить мёртвую запись")
                rec.update({"error": "no group available", "groups_answer": groups_answer})
                save(rec)
                return 5, rec
            rec["group_id"] = group_id

            # ── 6. Ключ ─────────────────────────────────────────────────────────
            stage("key", "POST /api/v1/keys")
            key_payload = {"name": "auto-" + str(int(time.time())), "group_id": group_id}
            kr = await fetch_json(page, "/api/v1/keys", method="POST", token=access, payload=key_payload)
            kb = kr.get("body") or {}
            kd = kb.get("data") if isinstance(kb.get("data"), dict) else {}
            api_key = kd.get("key") or kd.get("api_key") or kd.get("token")
            if not api_key:
                # Фолбэк: список ключей (иногда create отвечает без тела ключа).
                lst = await fetch_json(page, "/api/v1/keys?page=1&page_size=5", token=access)
                try:
                    items = (lst.get("body") or {}).get("data", {}).get("items") or []
                    if items:
                        api_key = items[0].get("key") or items[0].get("api_key")
                except Exception:
                    pass
            if not api_key:
                log("КЛЮЧ", f"❌ HTTP {kr['status']}: {flat(json.dumps(kb, ensure_ascii=False), 160)}")
                rec.update({"error": "no api key", "key_status": kr["status"], "key_answer": kb})
                save(rec)
                return 5, rec
            rec.update({"api_key": api_key, "key_group": kd.get("group_id") or group_id})
            log("КЛЮЧ", f"✅ {api_key[:14]}… · группа {kd.get('group_id') or group_id}")

        # ── 7. Живая проверка ключа (вне браузера) ──────────────────────────────
        stage("probe", "проверяю ключ, баланс и каталог")
        probe = probe_key(api_key)
        rec["probe"] = probe
        bal = probe.get("balance")
        models = probe.get("models") or []
        if probe.get("isValid"):
            log("ПРОВЕРКА", f"✅ ключ живой · баланс ${bal} · моделей {len(models)}")
        else:
            log("ПРОВЕРКА", f"⚠️ isValid={probe.get('isValid')} {probe.get('usageError') or ''}")

        # ── 8. В пул вкладки ────────────────────────────────────────────────────
        stage("pool", "завожу в пул вкладки Xingchi")
        # Пара токенов панели - только если refresh полный (без обрезки).
        panel = None
        refresh_tok = data.get("refresh_token")
        if isinstance(refresh_tok, str) and len(refresh_tok) >= 20:
            panel = {"access": access, "refresh": refresh_tok}
            if isinstance(data.get("expires_in"), (int, float)):
                panel["expiresAt"] = int(time.time() * 1000 + data["expires_in"] * 1000)
            log("СЕССИЯ", "✅ пара токенов панели пойдёт в пул - Claim работает без профиля")
        # Пароль - запасной вход, если пара потеряется: `/auth/login` требует Turnstile,
        # поэтому восстановление возможно только браузером (см. harnessRelogin в хабе).
        login = {"email": email, "password": password}
        rec["pool_id"] = register_in_dashboard(email, api_key, email.split("@")[0], bal, panel, login)
        if not rec["pool_id"]:
            save(rec)
            return 6, rec

        rec["ok"] = True
        save(rec)
        return 0, rec

    except Exception as e:
        log("СБОЙ", flat(str(e), 200))
        rec["error"] = flat(str(e), 300)
        save(rec)
        return 1, rec


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--count", type=int, default=1, help="сколько аккаунтов завести")
    ap.add_argument("--group", type=int, default=0,
                    help="id группы ключа; 0 = взять первую доступную (группа обязательна)")
    ap.add_argument("--aff", default=REF_AFF,
                    help="реф-код; по умолчанию ПУСТО (без пригласителя). Указывай явно, "
                         "если рефка действительно нужна: цепочка приглашений наследится этим аккаунтом")
    ap.add_argument("--domain", default="mailinator.com", help="домен почты (письма всё равно не шлются)")
    ap.add_argument("--proxy", default="none", help="URL прокси или none")
    ap.add_argument("--headed", action="store_true", help="показать окно браузера")
    ap.add_argument("--pause-min", type=float, default=3.0)
    ap.add_argument("--pause-max", type=float, default=8.0)
    args = ap.parse_args()

    if not args.aff:
        args.aff = None

    log("СТАРТ", f"count={args.count} group={args.group or 'auto'} proxy={args.proxy} aff={args.aff or '—'}")
    done = 0
    attempts = args.count + max(3, args.count)     # запас на сбои формы/капчи
    n = 0
    while done < args.count and n < attempts:
        n += 1
        stage("attempt", f"попытка {n}/{attempts} · заведено {done}/{args.count}")
        code, rec = await register_one(n, args)
        result = {
            "ok": code == 0,
            "code": code,
            "email": rec.get("email"),
            "api_key": rec.get("api_key"),
            "balance": (rec.get("probe") or {}).get("balance"),
            "models": len((rec.get("probe") or {}).get("models") or []),
            "pool_id": rec.get("pool_id"),
            "error": rec.get("error"),
        }
        print("XC_AUTOADD_RESULT " + json.dumps(result, ensure_ascii=False), flush=True)
        if code == 0:
            done += 1
            log("ИТОГ", f"✅ аккаунт {done}/{args.count} заведён")
        else:
            log("ИТОГ", f"❌ попытка {n} код {code}: {flat(rec.get('error') or '', 100)}")
        if done < args.count:
            pause = random.uniform(args.pause_min, args.pause_max)
            await asyncio.sleep(pause)

    stage("done", f"заведено {done}/{args.count}")
    log("ГОТОВО", f"{done}/{args.count} аккаунтов")
    return 0 if done >= args.count else 5


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except KeyboardInterrupt:
        sys.exit(130)
