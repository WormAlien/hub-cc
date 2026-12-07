#!/usr/bin/env python3
"""Find a small number of live proxies for one specific host.

Why this exists
---------------
Public proxies are short-lived: the pool scraped an hour ago is mostly dead by
the time autoreg runs, and re-running the whole scraper pipeline (scrape ->
classify -> three stability passes over thousands of candidates) takes minutes.
For "I need N accounts right now" that is the wrong shape.

This tool answers exactly one question: *which proxies can reach this host right
now?* It scrapes the enabled sources, keeps only CONNECT/TLS-capable transport
(both HTTP-family and SOCKS), checks every candidate against the target host's
real HTTPS endpoint, and stops as soon as ``--want`` usable proxies are found.
SOCKS is tried first because that is what actually survives here: 148 of 244
HTTP/HTTPS entries could not tunnel at all.

Output is written in the same per-line-scheme format the pool reads, so
``routing/proxy-pool.json`` can point ``file`` straight at it.

Usage
-----
    python -m proxy_scraper.find_for_host --host www.aikeysapi.com --want 3
    python -m proxy_scraper.find_for_host --host www.aikeysapi.com --want 3 --json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
from dataclasses import replace
from pathlib import Path
from typing import List, Optional, Sequence

from .domain_checker import DomainProxyChecker
from .models import DomainTarget, ProxyRecord
from .proxy_io import format_proxy_uri, parse_proxy_file, parse_proxy_files
from .scraper import ProxyScraper
from .services import load_services

# Public sources are re-scraped on every run on purpose: a cached list is the
# thing that goes stale. This is the whole point of the tool.
DEFAULT_SOURCES = Path(__file__).resolve().parents[1] / "config" / "proxy_services.json"
DEFAULT_OUT = Path(__file__).resolve().parents[1] / "export" / "live-for-host.txt"

# Cheap proxy-type prefilter: only keep candidates whose port looks like a proxy.
# A public list is mostly web servers and CDN edges that answer 400 to CONNECT
# (measured 12.09: 16 of 30 sampled "HTTP proxies" were Cloudflare edges). The
# real verdict is still the HTTPS check below; this only avoids paying for it.
PROXY_PORTS = {
    80, 443, 1080, 1081, 1088, 1147, 2080, 3128, 3129, 3310, 4145, 5432,
    8008, 8020, 8080, 8081, 8088, 8118, 8888, 9000, 9090, 9098, 9200, 9677,
    10007, 10080, 10800, 10801, 10809, 10811, 10997, 11108, 11209, 12648,
    12677, 14222, 20800,
}

# 🔴 Формат строки прогресса — контракт с дашбордом, а не украшение лога.
# `routing/transparent-proxy.js` (akFindProxyLine / rmFindProxyLine) читает stderr
# валидатора регуляркой /^…\s*проверено\s+(\d+)\/(\d+),\s*живых\s+(\d+)/ и только из неё
# берёт счётчики `checked` / `total` и текст фазы. В скобках строки `✓` стоит
# найдено/нужно, а не проверено/всего, поэтому честные счётчики приходят ТОЛЬКО отсюда.
# Пока проверка шла чанками, строка печаталась после каждого чанка; окно проверок теперь
# скользящее, границ батча нет — расписание ниже её и заменяет. Любая правка слов, «/»
# или «, живых » оставит панель с надписью «ищу…» и нулями на всё время прогона
# (ровно баг 13.09: минуты без единой цифры).
PROGRESS_EVERY = 25          # каждые N завершённых проверок
PROGRESS_SECONDS = 1.5       # и не реже, чем раз в столько секунд — период опроса вкладки


def _pool_protocol(record: ProxyRecord) -> str:
    """Protocol as the pool must read it.

    HTTP-family collapses to ``http``: the strict checker labels a CONNECT-capable
    proxy ``HTTPS`` ("can tunnel TLS"), while the pool reads ``https://`` as "speak
    TLS to the proxy itself", which public proxies do not do.
    """
    protocol = (record.protocol or "").strip().lower()
    return "http" if protocol in {"http", "https"} else protocol


def _safe_uri(record: ProxyRecord) -> str:
    """URI for log lines. Never raises: a log line must not abort a run.

    ``format_proxy_uri`` rejects non-tunnelable protocols on purpose, but it is
    called here from inside the progress callback, and an exception there would
    propagate out of ``check_many`` and lose every proxy already found.
    """
    try:
        return format_proxy_uri(record)
    except ValueError:
        return f"{(record.protocol or '?').strip().lower()}://{record.address}"


def _target_for(host: str, path: str, response: str = "json_any") -> DomainTarget:
    return DomainTarget(
        name="host",
        url=f"https://{host}{path}",
        host=host,
        path=path,
        port=443,
        use_tls=True,
        enabled=True,
        # Критерий ответа задаёт вызывающий: `json_any` - для API-ручек,
        # `cf_challenge` - для HTML-страниц за Cloudflare (/signup автореги).
        response=response,
    )


def _thordata_scores() -> dict:
    """Оценка адресов по метаданным Thordata (ip_type, tier, streak).

    🪤 Бесплатные списки почти целиком datacenter, и CF их не пускает. В JSON
    Thordata у части адресов есть `ip_type` (residential/unknown), `tier` и
    `streak`; такие ставим в начало проверки. Замер 07.12: 201 запись, из них
    48 residential и 20 fast. Отсутствие JSON - не ошибка, порядок прежний.
    """
    import json as _json
    import urllib.request as _ur
    url = ("https://raw.githubusercontent.com/Thordata/awesome-free-proxy-list/"
           "main/proxies/json/all.json")
    try:
        with _ur.urlopen(url, timeout=10) as r:
            data = _json.load(r)
    except Exception:
        return {}
    out = {}
    for x in data if isinstance(data, list) else []:
        ip, port = x.get("ip"), x.get("port")
        if not ip or not port:
            continue
        score = {"residential": 3, "unknown": 1}.get(x.get("ip_type"), 0)
        score += {"fast": 2, "medium": 1}.get(x.get("tier"), 0)
        score += min(3, int((x.get("streak") or 0) // 7))
        out[f"{ip}:{port}"] = score
    return out


def _apply_thordata_priority(ordered: List[ProxyRecord], log=print) -> List[ProxyRecord]:
    pref = _thordata_scores()
    if not pref:
        return ordered
    # stable sort: внутри одинаковой оценки сохраняется socks-first порядок
    ordered.sort(key=lambda rec: -pref.get(rec.address, 0))
    log(f"приоритет Thordata: {sum(1 for r in ordered if r.address in pref)} адресов с метаданными")
    return ordered


def _socks_first(records: Sequence[ProxyRecord]) -> List[ProxyRecord]:
    """SOCKS before HTTP-family, each group shuffled.

    SOCKS entries are the ones that actually tunnel HTTPS here, so spending the
    time budget on them first means a run reaches its target count sooner.
    """
    import random

    socks = [r for r in records if (r.protocol or "").upper() in {"SOCKS4", "SOCKS5"}]
    http = [r for r in records if (r.protocol or "").upper() in {"HTTP", "HTTPS"}]
    random.shuffle(socks)
    random.shuffle(http)
    return socks + http


def find(
    host: str,
    want: int,
    *,
    path: str = "/api/status",
    response: str = "json_any",
    sources_file: Path = DEFAULT_SOURCES,
    max_candidates: int = 0,
    workers: int = 60,
    timeout: int = 8,
    log=print,
) -> List[ProxyRecord]:
    services = [s for s in load_services(str(sources_file)) if s.enabled]
    # 🔴 Ограничиваем СБОР, а не только проверку. Раньше скрапер тянул все адреса со всех
    # источников (живой замер 17.09: 288 312 кандидатов) и лишь потом обрезал список до
    # `--max`. Держать это в памяти на ровном месте - сотни мегабайт, и 17.09 систему
    # прибило по нехватке памяти прямо посреди прогона.
    #
    # 🪤 Но 200 оказалось МАЛО, и это стоило часа разбора 01.10. Замер того вечера:
    # `find()`, вызванный В ПРОЦЕССЕ, находил 12 живых за считанные секунды, а тот же код
    # через CLI (`python -m proxy_scraper.find_for_host`) на 1481 проверенном кандидате
    # давал ноль - и так шесть прогонов подряд, в том числе на `odysseyapi.tech`, где
    # владелец помнил «работало отлично». Похоже на то, что при частых запросах источники
    # отдают один и тот же головной кусок списка: прогоны подряд травят себя сами, а редкое
    # нажатие кнопки попадало в свежую ротацию. 200 строк на источник - это как раз тот
    # размер, при котором живые адреса остаются за кадром.
    # 800 × 70 источников ≈ 56k кандидатов: вшестеро меньше порога, на котором случился OOM.
    per_source = 800 if not max_candidates else max(100, min(2000, max_candidates * 4 // max(1, len(services))))
    scraper = ProxyScraper(
        services,
        threads=workers, timeout=timeout, retries=0, max_per_source=per_source,
    )
    log(f"скраплю источники → {host}")
    records = scraper.run()
    log(f"собрано кандидатов: {len(records)}")

    candidates = [r for r in records if r.port in PROXY_PORTS]
    log(f"похожи на прокси (порт): {len(candidates)}")

    ordered = _socks_first(candidates)
    ordered = _apply_thordata_priority(ordered, log)
    if max_candidates > 0:
        ordered = ordered[:max_candidates]

    # 🎯 Режим заставки Cloudflare меряет ТЕМ ЖЕ клиентом, что и прод: curl через
    # прокси, тело страницы. Сырой сокет чекера получает от CF пустой блок и
    # бракует пригодные адреса (замер 07.12: 0 живых из 860), а curl видит
    # challenge-page. Поэтому для этого режима свой измеритель.
    if (response or "").lower() == "cf_challenge":
        return _find_cf_challenge(ordered, host, path, want, workers, timeout, log)

    target = _target_for(host, path, response)

    found: List[ProxyRecord] = []
    started = time.perf_counter()
    # Состояние строк прогресса. Раньше их печатал внешний цикл по батчам: батч
    # закончился — вывели «проверено X/Y». Окно проверок теперь скользящее, границ
    # батча нет, поэтому счётчик ведём здесь и печатаем по своему расписанию.
    progress_state = {"last_done": 0, "last_at": time.monotonic()}

    def emit_progress(done: int, total: int) -> None:
        progress_state["last_done"] = done
        progress_state["last_at"] = time.monotonic()
        # Формат дословный, его читает дашборд. См. PROGRESS_EVERY выше.
        log(f"  … проверено {done}/{total}, живых {len(found)}")

    done_so_far = 0

    def collect(_done_in_chunk: int, _total_in_chunk: int, res) -> None:
        nonlocal done_so_far
        if res.passed_targets:
            rec = res.proxy
            rec.working = True
            rec.latency_ms = res.latency_ms
            found.append(rec)
            log(f"  ✓ {_safe_uri(rec)}  {res.latency_ms:.0f} мс  ({len(found)}/{want})")
        done_so_far += 1
        due = (
            done_so_far - progress_state["last_done"] >= PROGRESS_EVERY
            or time.monotonic() - progress_state["last_at"] >= PROGRESS_SECONDS
        )
        if due:
            emit_progress(done_so_far, len(ordered))

    # 🔴 Проверяем ПОРЦИЯМИ, и это не оптимизация, а условие работоспособности.
    # Живой замер 01.10: одна пачка на 15 655 кандидатов дала «живых 0» за 28 минут,
    # тогда как тот же код на первых 252 адресах находил 10 живых за минуту. В гистограмме
    # отказов той пачки — 4577 «timed out» из 8379. То есть мерились не мёртвые прокси, а
    # исчерпание локальных сокетов/портов: тысячи CONNECT подряд подвешивают машину, и
    # дальше живой адрес получает тот же таймаут, что и труп. Порция со своим чекером
    # возвращает дескрипторы системе, и чувствительность не теряется.
    CHUNK = 300
    for start_i in range(0, len(ordered), CHUNK):
        if len(found) >= want:
            break
        chunk = ordered[start_i:start_i + CHUNK]
        checker = DomainProxyChecker(workers=workers, timeout=timeout, retries=0)
        checker.check_many(list(chunk), [target], progress_cb=collect, stop_after=want)
    # Досылаем итоговую строку, если последняя проверка попала между расписаниями:
    # панель иначе замрёт на промежуточной цифре до конца прогона.
    if done_so_far != progress_state["last_done"]:
        emit_progress(done_so_far, len(ordered))
    if len(found) >= want:
        log(f"набрал {len(found)} за {time.perf_counter() - started:.0f} с — останавливаюсь")
        return found[:want]

    log(f"живых найдено {len(found)} из {len(ordered)} за {time.perf_counter() - started:.0f} с")
    return found


def _curl_cf_challenge(proxy_uri: str, target_url: str, timeout: int) -> bool:
    """Отвечает ли /signup заставкой Cloudflare (а не блоком и не трупом)."""
    import subprocess
    try:
        r = subprocess.run(
            ["curl", "-s", "--connect-timeout", "6", "-m", str(int(timeout)),
             "-x", proxy_uri, target_url],
            capture_output=True, timeout=timeout + 4,
        )
    except Exception:
        return False
    # 🪤 text=True декодирует локальной кодировкой Windows (cp1251) и роняет
    # чтение UTF-8-страницы исключением — прокси с заставкой считался мёртвым.
    body = (r.stdout or b"").decode("utf-8", "ignore").lower()
    if not body:
        return False
    if any(m in body for m in ("you have been blocked", "attention required", "cf-error-details")):
        return False
    return any(m in body for m in ("challenge-platform", "just a moment", "turnstile", "cf-chl"))


def _find_cf_challenge(ordered, host, path, want, workers, timeout, log):
    """Параллельная curl-проверка заставки CF вместо сокет-чекера."""
    from concurrent.futures import ThreadPoolExecutor, as_completed

    target_url = f"https://{host}{path}"
    found = []
    done = 0
    blocked = 0
    total = len(ordered)
    t0 = time.perf_counter()
    last_log = {"at": 0.0}

    def check(rec):
        try:
            uri = format_proxy_uri(replace(rec, protocol=_pool_protocol(rec)))
        except ValueError:
            return rec, None, 0.0
        t = time.perf_counter()
        ok = _curl_cf_challenge(uri, target_url, timeout)
        return rec, ok, (time.perf_counter() - t) * 1000

    with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
        futures = [ex.submit(check, r) for r in ordered]
        for fut in as_completed(futures):
            done += 1
            rec, ok, ms = fut.result()
            if ok is True:
                rec.working = True
                rec.latency_ms = ms
                found.append(rec)
                log(f"  ✓ {_safe_uri(rec)}  {ms:.0f} мс  ({len(found)}/{want})")
                if len(found) >= want:
                    for f in futures:
                        f.cancel()
                    break
            elif ok is False:
                blocked += 1
            if time.monotonic() - last_log["at"] >= PROGRESS_SECONDS or done % PROGRESS_EVERY == 0:
                last_log["at"] = time.monotonic()
                log(f"  … проверено {done}/{total}, живых {len(found)}, блок/труп {blocked}")
    log(f"CF-заставка: найдено {len(found)} из {done} за {time.perf_counter() - t0:.0f} с")
    return found[:want]


def write_pool(records: Sequence[ProxyRecord], out_file: Path, *, log=print) -> Path:
    """Write pool-ready lines, translating the checker's protocol semantics.

    The strict checker labels a CONNECT-capable HTTP-family proxy as ``HTTPS``,
    meaning "this proxy can tunnel TLS". The pool reads ``https://`` differently:
    "open a TLS session TO the proxy first", which public proxies do not speak.
    Writing the checker's label straight through made every one of 41 freshly
    verified proxies fail in the pool (measured 12.09), so the translation
    happens here, at the boundary, instead of changing either side's meaning.

    A record whose protocol is not tunnelable (``AUTO`` from a bare ``ip:port``
    line) is skipped with a warning rather than aborting the write: the
    ``ValueError`` from ``format_proxy_uri`` used to escape this function and
    take every verified proxy of the run down with it. The gate stays — such a
    line is junk for ``routing/lib/proxy-pool.js`` — but it now costs one entry,
    not the whole file.

    The write is atomic: contents land in a sibling temp file that is flushed and
    fsynced, then ``os.replace``d over the target. A crash mid-write therefore
    leaves the previous pool file intact instead of a truncated one, and readers
    never see a half-written list.
    """
    out_file.parent.mkdir(parents=True, exist_ok=True)
    # Canonicalize before writing so retries/source overlap cannot produce
    # duplicate lines, while format_proxy_uri remains the safety gate.
    seen: set[str] = set()
    for record in records:
        try:
            seen.add(format_proxy_uri(replace(record, protocol=_pool_protocol(record))))
        except ValueError as exc:
            log(f"  ! пропускаю запись: {exc}")
    lines = sorted(seen)
    temp_name: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=out_file.parent,
            prefix=f".{out_file.name}.", suffix=".tmp", delete=False,
        ) as temp:
            temp_name = temp.name
            if lines:
                temp.write("\n".join(lines) + "\n")
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp_name, out_file)
    except BaseException:
        if temp_name:
            try:
                os.unlink(temp_name)
            except FileNotFoundError:
                pass
        raise
    return out_file


def main(argv: Optional[Sequence[str]] = None) -> int:
    # Windows console is cp1252 by default: a stray arrow or a Russian word in a
    # log line kills the run with UnicodeEncodeError before anything is checked.
    # Reconfiguring is cheaper than policing every message.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass

    p = argparse.ArgumentParser(description="Find live proxies able to reach one host")
    p.add_argument("--host", required=True, help="Target host, e.g. www.aikeysapi.com")
    p.add_argument("--want", type=int, default=3, help="How many live proxies are enough")
    p.add_argument("--path", default="/api/status", help="HTTPS path used as the probe")
    p.add_argument("--response", default="json_any",
                   choices=("json_any", "html", "newapi_status", "cf_challenge"),
                   help="How the probe response is validated: API JSON, HTML, New API or Cloudflare challenge")
    p.add_argument("--sources-file", default=str(DEFAULT_SOURCES))
    p.add_argument("--max-candidates", type=int, default=0, help="Cap candidates checked (0 = all)")
    p.add_argument("--workers", type=int, default=60)
    p.add_argument("--timeout", type=int, default=8)
    p.add_argument("--out", default=str(DEFAULT_OUT))
    p.add_argument("--json", action="store_true", help="Print a machine-readable summary")
    args = p.parse_args(argv)

    # При --json stdout зарезервирован под ровно одну машинную строку — итоговый
    # JSON, поэтому прогресс уходит в stderr, и потоки не смешиваются. Раньше он
    # глушился совсем, и панель дашборда, которая парсит эти же строки, минутами
    # показывала «ищу…» без единой цифры. flush нужен, чтобы строки шли по ходу.
    progress = (lambda *a, **kw: print(*a, file=sys.stderr, flush=True, **kw)) if args.json else print

    try:
        found = find(
            args.host, max(1, args.want),
            path=args.path, response=args.response, sources_file=Path(args.sources_file),
            max_candidates=args.max_candidates, workers=args.workers, timeout=args.timeout,
            log=progress,
        )
    except Exception as exc:  # noqa: BLE001 - CLI boundary
        if args.json:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        else:
            print(f"ОШИБКА: {exc}", file=sys.stderr)
        return 1

    # log=progress: под --json предупреждения о пропущенных записях обязаны уйти в
    # stderr, иначе они встанут в stdout рядом с единственной машинной строкой.
    #
    # 🔴 Нулевой результат НЕ пишется. Иначе прогон, ничего не нашедший, затирает
    # боевой файл пула пустотой — а снаружи это выглядит как «прокси кончились», а не
    # как сломанный измеритель. Живой случай 01.10 20:07: `--out export/live-for-host.txt`
    # завершился «Записано 0» и обнулил пул, который до этого наполнили 26 живыми
    # адресами. В дашбордном пути от этого есть защита (валидатор пишет во временный
    # файл, живой трогается только слиянием) — у CLI её не было.
    if not found:
        msg = f"⚠️ живых не найдено — файл {args.out} НЕ тронут (был бы затёрт пустотой)"
        print(msg, file=sys.stderr) if args.json else print(msg)
        out = Path(args.out)
    else:
        out = write_pool(found, Path(args.out), log=progress)
    if args.json:
        print(json.dumps({
            "ok": True,
            "host": args.host,
            "found": len(found),
            "want": args.want,
            "out": str(out),
            "proxies": [_safe_uri(r) for r in found],
            "latency_ms": [round(r.latency_ms or 0) for r in found],
        }, ensure_ascii=False))
    else:
        print(f"Записано {len(found)} в {out}")
    return 0 if found else 2


if __name__ == "__main__":
    raise SystemExit(main())
