#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
jarvis/relogin.py

Поднимает сессию панели JarvisAI ВХОДОМ ПО ПАРОЛЮ, когда сохранённая пара токенов
мертва. Читает одну запись пула через `/__switch/api/jv/sessions`, возвращает свежую
пару телу ответа на stdout - запись обновляет вызывающий (хаб), а не этот скрипт.

🔴 ЗАЧЕМ. Кук у панели нет вовсе - замер 14.12: `/auth/register`, `/auth/refresh` и
сам Claim не отдают ни одного `Set-Cookie`, а без `Authorization` панель отвечает
`401 Authorization header is required`. «Сессия» здесь - пара `access` + `refresh`,
и `refresh` ОДНОРАЗОВЫЙ: повторный обмен даёт `REFRESH_TOKEN_INVALID`. Значит двух
несохранённых обменов достаточно, чтобы аккаунт ослеп, и тогда остаётся только вход
паролем. Он требует Turnstile, то есть браузера - отсюда Camoufox, а не curl.

🪤 Почему не «логин через fetch как при регистрации». `/auth/login` пускает только с
живым `turnstile_token`, и токен этот выдаётся виджету страницы входа. Замер 14.12:
пустое поле токена -> `400 turnstile verification failed`; с токеном страницы входа ->
`200` и полная пара (396/67 симв.). Поэтому скрипт сначала проходит Turnstile, потом шлёт
login из контекста страницы - так же, как драйвер автореги.

Маркеры (stdout, по строке):
  JV_RELOGIN_RESULT {json} - итог: {ok, panel:{access,refresh,expiresAt}} либо {ok:false,error}

Коды возврата: 1 не запустился, 2 форма входа не появилась, 3 Turnstile не пройден,
4 вход отклонён площадкой, 5 пара неполная.

Запуск:
  python jarvis/relogin.py --panel-url http://127.0.0.1:8200 --id xc_...
"""

import argparse
import asyncio
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

from camoufox.async_api import AsyncCamoufox

DIR = Path(__file__).resolve().parent

LOGIN_URL = "https://jarvisai.to/login"
TS_WAIT = 120
FORM_WAIT = 90000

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
    print("JV_STAGE " + json.dumps({"stage": name, "note": note or None}, ensure_ascii=False), flush=True)


def flat(s, n):
    return re.sub(r"\s+", " ", str(s if s is not None else ""))[:n]


def credentials(args):
    """Логин и пароль: аргументами либо из env.

    🔴 ЧЕРЕЗ ENV, А НЕ ОБРАТНЫМ ЗАПРОСОМ В ХАБ. Первая версия читала запись пула
    ручкой `/__switch/api/jv/sessions` - и вставала намертво: хаб звал этот скрипт
    СИНХРОННО (`spawnSync`), из-за чего его сервер не мог ответить на тот самый
    запрос, и прогон падал по таймауту («jarvis relogin failed: ... timed out»),
    хотя руками скрипт проходил целиком. Теперь креды приходят аргументами/env,
    обращений в хаб нет вовсе.
    """
    email = (args.email or os.environ.get("JVP_EMAIL") or "").strip()
    password = args.password or os.environ.get("JVP_PASSWORD") or ""
    return email, password


async def run(args):
    email, password = credentials(args)
    if not email or not password:
        log("ЗАПИСЬ", "❌ нет логина/пароля (--email/--password или JVP_EMAIL/JVP_PASSWORD)")
        return 1, {"ok": False, "error": "нет логина или пароля"}

    stage("form", "открываю страницу входа")
    kwargs = dict(headless=not args.headed, humanize=True, locale="ru-RU", os="windows",
                  firefox_user_prefs=FF_PREFS)
    async with AsyncCamoufox(**kwargs) as browser:
        page = await browser.new_page()
        try:
            await page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=120000)
            await page.wait_for_selector('input[type="email"], input[autocomplete="email"]', timeout=FORM_WAIT)
        except Exception as e:
            log("ФОРМА", f"❌ страница входа не появилась: {flat(str(e), 120)}")
            return 2, {"ok": False, "error": "форма входа не появилась"}
        log("ФОРМА", "✅ страница входа открылась")

        # 🪤 Точные селекторы замерены 14.12: поля зовутся просто `#email` и `#password`,
        # без autocomplete - поэтому fill по autocomplete не сработал бы.
        # 🔴 СНАЧАЛА СОГЛАСИЕ. Замер 17.12: у JarvisAI `#email` рендерится с `disabled` и
        # включается только после галочки `#login-agreement-consent`; без неё `fill`
        # висит 30 с и падает `element is not enabled`.
        for _ in range(8):
            if await page.evaluate("() => { const c = document.querySelector('#login-agreement-consent'); return !!(c && c.checked); }"):
                break
            try:
                await page.locator("#login-agreement-consent").click(timeout=4000, force=True)
            except Exception:
                try:
                    await page.evaluate("() => { const c = document.querySelector('#login-agreement-consent'); if (c) c.click(); }")
                except Exception:
                    pass
            await asyncio.sleep(1)
        for _ in range(20):
            if await page.evaluate("() => { const e = document.querySelector('#email'); return !!(e && !e.disabled); }"):
                break
            await asyncio.sleep(0.5)
        try:
            if await page.query_selector("#email"):
                await page.fill("#email", email)
                await page.fill("#password", password)
            else:
                await page.fill('input[type="email"]', email)
                await page.fill('input[type="password"]', password)
        except Exception as e:
            log("ФОРМА", f"❌ поля не заполнились: {flat(str(e), 120)}")
            return 2, {"ok": False, "error": "поля не заполнились"}
        log("ФОРМА", f"✅ поля заполнены для {email}")

        stage("turnstile", f"жду токен до {TS_WAIT} с (при чекбоксе жму его)")
        token = ""
        deadline = time.time() + TS_WAIT
        clicks = 0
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
            # 🪤 Замер 14.12 вечером: Cloudflare вернул интерактивный чекбокс
            # `Verify you are human`, и пассивное ожидание висело до таймаута, хотя
            # виджет ждал клика. Клик по левому краю контейнера даёт токен за ~5 с.
            # Внутри iframe Cloudflare DOM недоступен - только координаты.
            if clicks < 6:
                try:
                    wrapper = page.locator(".turnstile-wrapper").first
                    if await wrapper.count():
                        box = await wrapper.bounding_box()
                        if box and box.get("width") and box.get("height"):
                            x, y = box["x"] + 30, box["y"] + box["height"] / 2
                            await page.mouse.move(x, y, steps=10)
                            await asyncio.sleep(0.3)
                            await page.mouse.click(x, y)
                            clicks += 1
                            log("КАПЧА", f"клик по чекбоксу #{clicks}")
                except Exception as e:
                    log("КАПЧА", f"клик не прошёл: {flat(str(e), 80)}")
        if not token:
            log("КАПЧА", f"❌ Turnstile не выдал токен за {TS_WAIT} с")
            return 3, {"ok": False, "error": "turnstile timeout"}
        log("КАПЧА", f"✅ токен {len(token)} симв.")

        stage("login", "POST /api/v1/auth/login")
        js = """async ({email, password, token}) => {
            try {
                const r = await fetch('/api/v1/auth/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, password, turnstile_token: token }),
                });
                let j = null;
                try { j = await r.json(); } catch (e) { j = null; }
                return { status: r.status, body: j };
            } catch (e) { return { status: 0, body: null, error: String(e) }; }
        }"""
        res = await page.evaluate(js, {"email": email, "password": password, "token": token})
        body = res.get("body") or {}
        data = body.get("data") or {}
        access = data.get("access_token")
        refresh = data.get("refresh_token")
        if res["status"] >= 400 or not access:
            log("ВХОД", f"❌ HTTP {res['status']}: {flat(json.dumps(body, ensure_ascii=False), 160)}")
            return 4, {"ok": False, "error": f"login rejected HTTP {res['status']}"}
        if not isinstance(refresh, str) or len(refresh) < 20:
            log("ВХОД", "❌ пара неполная: refresh отсутствует или обрезан")
            return 5, {"ok": False, "error": "неполная пара токенов"}
        log("ВХОД", f"✅ свежая пара: access {len(access)} симв., refresh {len(refresh)} симв.")

    panel = {"access": access, "refresh": refresh}
    if isinstance(data.get("expires_in"), (int, float)):
        panel["expiresAt"] = int(time.time() * 1000 + data["expires_in"] * 1000)
    return 0, {"ok": True, "email": email, "panel": panel}


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--email", default="", help="логин; иначе env JVP_EMAIL")
    ap.add_argument("--password", default="", help="пароль; лучше env JVP_PASSWORD (не виден в списке процессов)")
    ap.add_argument("--headed", action="store_true")
    args = ap.parse_args()

    log("СТАРТ", f"перелогин {(args.email or os.environ.get('JVP_EMAIL') or '—')}")
    try:
        code, result = await run(args)
    except Exception as e:
        log("СБОЙ", flat(str(e), 200))
        code, result = 1, {"ok": False, "error": flat(str(e), 200)}
    print("JV_RELOGIN_RESULT " + json.dumps(result, ensure_ascii=False), flush=True)
    return code


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except KeyboardInterrupt:
        sys.exit(130)
