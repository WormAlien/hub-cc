#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
inferway/open-session-camoufox.py

Видимое окно Inferway в Camoufox (Firefox без CDP) для регистрации/входа.
Нужно потому, что Clerk на /sign-up/protect-check показывает Cloudflare Turnstile,
а Chromium под CDP его не проходит даже при ручном клике (odyssey, 16.09.2026:
комплектный Chromium и настоящий Chrome - красная галочка / «The security check
did not appear»; Camoufox показывает виджет и пропускает ручной клик).

Что делает скрипт:
  1. Берёт свежий снимок сессии из inferway/sessions/<label>.json (его готовит
     open-session.js: github-куки + при наличии куки Clerk).
  2. Засевает GitHub-куки в контекст Camoufox (не затирая свежие куки профиля).
  3. Открывает рефку/страницу регистрации и держит окно, пока владелец проходит
     GitHub и Turnstile руками.
  4. Пока окно открыто, ловит ручной GitHub-вход и пишет его в gh-sessions,
     общий github/sessions/<ghId>.json и seed модуля.
  5. Как только страница дошла до /console (Clerk-сессия жива), сохраняет полный
     storageState (cookies + origins) в inferway/sessions/<label>.json. После этого
     читалка квоты и консоль в Chromium подхватывают вход без повторного логина.

Запуск (обычно из open-session.js):
  IW_LABEL=acct_... IW_MODE=register IW_TARGET_URL=... python inferway/open-session-camoufox.py
"""

import asyncio
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

# Windows при запуске из дашборда (cp1251/cp866) падает на эмодзи в print():
# `'charmap' codec can't encode character '\U0001f419'` (25.12.2026).
for _s in (sys.stdout, sys.stderr):
    try:
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

from camoufox import AsyncCamoufox

DIR = Path(__file__).resolve().parent
SESSIONS_DIR = DIR / "sessions"
GH_SESSIONS_DIR = DIR / "gh-sessions"
SHARED_GH_DIR = DIR.parent / "github" / "sessions"
PROFILES_DIR = DIR / "camoufox-profiles"
CONSOLE_URL = "https://inferway.ai/console"

label = re.sub(r"[^\w-]", "_", os.environ.get("IW_LABEL", "") or "")
mode = os.environ.get("IW_MODE", "register") or "register"
target_url = os.environ.get("IW_TARGET_URL", "") or "https://inferway.ai/sign-in"
gh_id = os.environ.get("IW_GH_ID", "") or ""
gh_login_hint = os.environ.get("IW_GH_LOGIN", "") or ""

if not label:
    print("[inferway/camoufox] IW_LABEL не передан", file=sys.stderr, flush=True)
    raise SystemExit(1)

profile_dir = PROFILES_DIR / label
last_gh_us = None
last_full_at = 0.0


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def log(*a):
    print("[inferway/camoufox]", *a, flush=True)


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return None


def write_json_atomic(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
        f.flush()
        try:
            os.fsync(f.fileno())
        except OSError:
            pass
    os.replace(tmp, path)


def is_gh_cookie(c):
    d = str((c or {}).get("domain") or "").lstrip(".").lower()
    return d == "github.com" or d.endswith(".github.com")


def clean_cookie(c):
    """Оставляет только поля, которые Playwright/Firefox принимает в add_cookies."""
    if not isinstance(c, dict):
        return None
    out = {}
    for k in ("name", "value", "domain", "path", "expires", "httpOnly", "secure"):
        if k in c and c[k] is not None:
            out[k] = c[k]
    if "path" not in out:
        out["path"] = "/"
    ss = c.get("sameSite")
    if isinstance(ss, str):
        low = ss.strip().lower()
        if low == "strict":
            out["sameSite"] = "Strict"
        elif low == "lax":
            out["sameSite"] = "Lax"
        elif low == "none":
            out["sameSite"] = "None"
    return out if out.get("name") and out.get("domain") is not None else None


def is_gh_origin(o):
    return bool(re.match(r"^https://([\w-]+\.)*github\.com$", str((o or {}).get("origin") or ""), re.I))


def user_session_of(cookies):
    for c in cookies or []:
        if c.get("name") == "user_session" and c.get("value"):
            return c.get("value")
    return None


def cookie_sig(cookies):
    return ";".join(sorted(
        f"{c.get('domain') or ''}|{c.get('name')}={c.get('value')}" for c in (cookies or [])
    ))


def gh_login_of(cookies, fallback=None):
    for c in cookies or []:
        if c.get("name") == "dotcom_user" and c.get("value"):
            return c.get("value")
    return fallback


def existing_user_session():
    paths = [SESSIONS_DIR / f"{label}.json", GH_SESSIONS_DIR / f"{label}.json"]
    if gh_id:
        paths.append(SHARED_GH_DIR / f"{gh_id}.json")
    for p in paths:
        j = read_json(p)
        if isinstance(j, dict):
            us = user_session_of(j.get("cookies") or [])
            if us:
                return us
    return None


def update_module_seed(gh_cookies, gh_origins):
    p = SESSIONS_DIR / f"{label}.json"
    cur = read_json(p)
    login = gh_login_of(gh_cookies, gh_login_hint) or (cur.get("ghLogin") if isinstance(cur, dict) else None)
    if isinstance(cur, dict) and cur.get("seed") != "github" and isinstance(cur.get("cookies"), list):
        others = [c for c in cur["cookies"] if not is_gh_cookie(c)]
        merged = others + list(gh_cookies)
        if cookie_sig(cur.get("cookies") or []) == cookie_sig(merged):
            return False
        nxt = dict(cur)
        nxt["cookies"] = merged
        nxt["ghSyncedAt"] = now_iso()
        write_json_atomic(p, nxt)
        log(f"seed модуля обновлён (github-кук {len(gh_cookies)}, Clerk-куки сохранены)")
        return True
    if isinstance(cur, dict) and cur.get("seed") == "github" \
            and cookie_sig(cur.get("cookies") or []) == cookie_sig(gh_cookies) \
            and cur.get("ghLogin") == login:
        return False
    write_json_atomic(p, {
        "seed": "github",
        "ghLogin": login,
        "seededAt": now_iso(),
        "cookies": list(gh_cookies),
        "origins": list(gh_origins or []),
    })
    log(f"seed модуля обновлён (github-кук {len(gh_cookies)})")
    return True


async def seed_context(ctx):
    p = SESSIONS_DIR / f"{label}.json"
    snap = read_json(p)
    if not isinstance(snap, dict):
        log("снимок сессии не найден - профиль стартует гостем")
        return
    seed_cookies = snap.get("cookies") if isinstance(snap.get("cookies"), list) else []
    origins = snap.get("origins") if isinstance(snap.get("origins"), list) else []
    try:
        existing = await ctx.cookies()
    except Exception:
        existing = []
    have = {(c.get("name"), c.get("domain"), c.get("path", "/")) for c in existing}
    to_add = []
    for c in seed_cookies:
        key = (c.get("name"), c.get("domain"), c.get("path", "/"))
        # GitHub-куки всегда кладём свежие: seed из management/снимка важнее старой
        # куки в долгоживущем профиле. Остальные (Clerk/панель) - только если в
        # профиле таких ещё нет: профиль Camoufox мог обновить их сам.
        if is_gh_cookie(c) or key not in have:
            cc = clean_cookie(c)
            if cc:
                to_add.append(cc)
    if to_add:
        try:
            await ctx.add_cookies(to_add)
        except Exception as e:
            log("часть cookies не применилась:", str(e).splitlines()[0][:160])
            # Пробуем по одной: одна кривая кука не должна ронять весь seed.
            for c in to_add:
                try:
                    await ctx.add_cookies([c])
                except Exception:
                    pass
    ls_map = {}
    for o in origins:
        origin = o.get("origin")
        items = o.get("localStorage") or []
        if origin and items:
            ls_map[origin] = {x.get("name"): x.get("value") for x in items
                              if isinstance(x, dict) and x.get("name") is not None}
    if ls_map:
        # Только добираем отсутствующие ключи: в живом профиле Clerk обновляет
        # localStorage после логина, и скрипт не должен затирать свежие значения
        # старым снимком на каждой навигации.
        script = """
(() => {
  try {
    const map = __MAP__;
    const entries = map[location.origin];
    if (!entries) return;
    for (const k of Object.keys(entries)) {
      try {
        if (localStorage.getItem(k) === null) localStorage.setItem(k, entries[k]);
      } catch (e) {}
    }
  } catch (e) {}
})();
""".replace("__MAP__", json.dumps(ls_map, ensure_ascii=True))
        try:
            await ctx.add_init_script(script)
        except Exception as e:
            log("localStorage seed:", str(e).splitlines()[0][:160])
    gh_login = gh_login_of(seed_cookies) or (snap.get("ghLogin") if isinstance(snap, dict) else None)
    log(f"🐙 сессия заселена: кук {len(to_add)} из {len(seed_cookies)}"
        + (f" (GitHub {gh_login})" if gh_login else ""))


async def collect_state(ctx, old_origins=None, only_origins=None):
    """Снимок кук + localStorage БЕЗ `ctx.storage_state()`.

    🪤 Playwright `storageState()` для origin'ов, которых сейчас нет среди
    открытых вкладок, создаёт временную страницу и уходит на этот origin.
    В headful Firefox это на миг открывает лишнее окно поверх Camoufox и тут
    же закрывает его - владелец 22.12 видел «сверху появляется окно, потом
    исчезает / Camoufox мерцает» каждые 10 с, пока открыт /console.
    Здесь куки берутся через `ctx.cookies()`, а localStorage читается только
    с реально открытых вкладок; для закрытых origin'ов остаётся то, что уже
    было в прежнем снимке.
    """
    cookies = await ctx.cookies()
    origins = {}
    for o in (old_origins or []):
        if isinstance(o, dict) and o.get("origin") and isinstance(o.get("localStorage"), list):
            origins[o["origin"]] = o["localStorage"]
    for p in list(ctx.pages):
        try:
            if p.is_closed():
                continue
            parts = urlsplit(p.url or "")
            if parts.scheme not in ("http", "https") or not parts.netloc:
                continue
            origin = f"{parts.scheme}://{parts.netloc}"
            if only_origins and origin not in only_origins:
                continue
            items = await p.evaluate(
                "() => { try { const out = []; for (let i = 0; i < localStorage.length; i++) {"
                " const k = localStorage.key(i); out.push({ name: k, value: localStorage.getItem(k) }); }"
                " return out; } catch (e) { return []; } }"
            )
            if items:
                origins[origin] = items
        except Exception:
            continue
    out = [{"origin": k, "localStorage": v} for k, v in origins.items() if v]
    return {"cookies": cookies or [], "origins": out}


async def capture_github(ctx, force=False):
    global last_gh_us
    try:
        cookies = await ctx.cookies()
    except Exception:
        return False
    gh_now = [c for c in (cookies or []) if isinstance(c, dict) and is_gh_cookie(c)]
    us = user_session_of(gh_now)
    if not us:
        return False
    if not force and us == last_gh_us:
        return False
    old_snap = read_json(SESSIONS_DIR / f"{label}.json") or {}
    state = await collect_state(ctx, old_snap.get("origins") if isinstance(old_snap, dict) else None)
    gh_cookies = [c for c in (state.get("cookies") or []) if is_gh_cookie(c)]
    if not user_session_of(gh_cookies):
        return False
    gh_origins = [o for o in (state.get("origins") or []) if is_gh_origin(o)]
    login = gh_login_of(gh_cookies, gh_login_hint)
    write_json_atomic(GH_SESSIONS_DIR / f"{label}.json", {
        "savedAt": now_iso(),
        "cookies": gh_cookies,
    })
    if gh_id:
        cur = read_json(SHARED_GH_DIR / f"{gh_id}.json") or {}
        write_json_atomic(SHARED_GH_DIR / f"{gh_id}.json", {
            "seed": "github",
            "ghLogin": login or cur.get("ghLogin"),
            "harvestedAt": now_iso(),
            "verifiedAt": now_iso(),
            "source": str(profile_dir),
            "cookies": gh_cookies,
            "origins": gh_origins,
        })
        log(f"🐙 GitHub-вход сохранён в gh-sessions и общий снимок {gh_id}"
            + (f" ({login})" if login else "") + f", кук {len(gh_cookies)}")
    else:
        log(f"🐙 GitHub-вход сохранён в gh-sessions/{label}.json, кук {len(gh_cookies)}")
    update_module_seed(gh_cookies, gh_origins)
    last_gh_us = us
    return True


async def save_full_session(ctx, page):
    """Сохраняет полный storageState после входа в /console.

    🪤 Раньше здесь был цикл из трёх `page.goto(/console)` с ожиданием куки
    `__refresh`: у Inferway её нет, условие не срабатывало, и окно перезагружало
    консоль каждые 10 секунд - владелец видел жёсткое мерцание. Теперь просто
    снимаем состояние; если Clerk ещё дописывает куки, следующий тик через 10 с
    сохранит их без перезагрузки страницы.
    """
    global last_full_at
    p = SESSIONS_DIR / f"{label}.json"
    old = read_json(p)
    try:
        state = await collect_state(ctx, old.get("origins") if isinstance(old, dict) else None)
    except Exception as e:
        log("collect_state:", str(e).splitlines()[0][:140])
        return False
    cookies = (state.get("cookies") or [])
    origins = (state.get("origins") or [])
    if not any("inferway.ai" in str(c.get("domain") or "") for c in cookies):
        return False
    login = gh_login_hint or gh_login_of(cookies)
    if isinstance(old, dict) and old.get("seed") != "github" and cookie_sig(old.get("cookies") or []) == cookie_sig(cookies):
        last_full_at = asyncio.get_event_loop().time()
        return True
    write_json_atomic(p, {
        "cookies": cookies,
        "origins": origins,
        "ghLogin": login or (old.get("ghLogin") if isinstance(old, dict) else None),
        "savedAt": now_iso(),
        "source": "camoufox",
    })
    last_full_at = asyncio.get_event_loop().time()
    log(f"✅ сессия Inferway сохранена для консоли/квоты: кук {len(cookies)}, origins {len(origins)}")
    return True


def is_console_url(url):
    u = str(url or "")
    return "inferway.ai/console" in u and "/sign-in" not in u and "/sign-up" not in u


async def main():
    global last_gh_us
    profile_dir.mkdir(parents=True, exist_ok=True)
    log(f"Camoufox: профиль {profile_dir} · режим {mode} · старт {target_url}")

    # 22.12.2026: без `window` Camoufox берёт случайную геометрию из отпечатка, и
    # окно на 4K-экране разъезжается больше самого монитора. `window` с no_viewport
    # (новый Camoufox сам включает его при подмене размеров) даёт нормальное окно.
    base = dict(
        headless=False,
        os="windows",
        window=(1440, 960),
        persistent_context=True,
        user_data_dir=str(profile_dir),
        disable_coop=True,
        humanize=True,
        main_world_eval=True,
        i_know_what_im_doing=True,
    )
    cm = None
    ctx = None
    try:
        cm = AsyncCamoufox(**base)
        ctx = await cm.__aenter__()
        closed = asyncio.Event()
        try:
            ctx.on("close", lambda *_: closed.set())
        except Exception:
            pass
        await seed_context(ctx)
        page = ctx.pages[0] if ctx.pages else await ctx.new_page()
        try:
            await page.goto(target_url, wait_until="domcontentloaded", timeout=60000)
        except Exception as e:
            log("goto:", str(e).splitlines()[0][:160])
        try:
            await page.bring_to_front()
        except Exception:
            pass
        log("окно открыто:", page.url)
        log("жми GitHub (или Google/X); капчу Clerk на protect-check проходишь руками")
        log("после входа откроется /console - сессия сохранится сама; закрой окно, когда закончишь")

        last_gh_us = existing_user_session()
        console_seen = False
        while not closed.is_set():
            try:
                pages = [p for p in ctx.pages if not p.is_closed()]
                if not pages:
                    break
                page = next((p for p in pages if is_console_url(p.url)), pages[-1])
                try:
                    await capture_github(ctx)
                except Exception as e:
                    log("github capture:", str(e).splitlines()[0][:140])
                url = page.url
                if is_console_url(url):
                    if not console_seen:
                        console_seen = True
                        log("в кабинете: сохраняю сессию Inferway…")
                    now = asyncio.get_event_loop().time()
                    if now - last_full_at > 10:
                        await save_full_session(ctx, page)
            except Exception as e:
                if closed.is_set():
                    break
                msg = str(e).splitlines()[0][:140] if str(e) else e.__class__.__name__
                if "closed" not in msg.lower() and "target" not in msg.lower():
                    log("ожидание:", msg)
            await asyncio.sleep(1.0)
    except SystemExit:
        raise
    except Exception as e:
        print(f"[inferway/camoufox] ошибка: {str(e).splitlines()[0][:240]}", file=sys.stderr, flush=True)
        raise SystemExit(1)
    finally:
        if cm is not None:
            try:
                await cm.__aexit__(None, None, None)
            except Exception:
                pass
    log("окно закрыто")
    return 0


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        raise SystemExit(0)
