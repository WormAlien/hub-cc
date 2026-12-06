"""Быстрая разведка smailpro: какие домены/типы ящика предлагает страница.

Нужно, чтобы понять, можно ли получить адрес @outlook.com (он в вайтлисте TalosAPI),
если пул @gmail.com письма не принимает.
"""
import asyncio
import json

from camoufox import AsyncCamoufox

URL = "https://smailpro.com/temporary-email"


def page_of(browser):
    if hasattr(browser, "pages"):
        pages = browser.pages or []
        return (pages[0] if pages else None), browser
    ctx = browser.contexts[0] if getattr(browser, "contexts", None) else None
    if ctx is None:
        return None, browser
    pages = ctx.pages or []
    return (pages[0] if pages else None), ctx


async def main():
    async with AsyncCamoufox(headless=True, os="windows", humanize=4.0,
                             main_world_eval=True, i_know_what_im_doing=True) as br:
        page, _ = page_of(br)
        if page is None:
            # headless=True отдаёт Browser без persistent-context: страниц нет вовсе.
            page = await br.new_page()
        await page.goto(URL, wait_until="domcontentloaded", timeout=90000)
        for _ in range(40):
            await asyncio.sleep(3)
            st = await page.evaluate("() => { const i = document.querySelector('input[name=limitEmail]'); return i ? i.value : ''; }")
            if st:
                break
        info = await page.evaluate("""() => {
          const sels = [...document.querySelectorAll('select')].map(s => ({
            id: s.id, name: s.name,
            options: [...s.options].map(o => ({ v: o.value, t: o.text })),
          }));
          const txt = document.body ? document.body.innerText : '';
          const domains = [...new Set((txt.match(/@[a-z0-9.-]+\\.[a-z]{2,}/gi) || []))];
          const inputs = [...document.querySelectorAll('input')].map(i => ({ id: i.id, name: i.name, type: i.type, v: i.value }));
          return { sels, domains, inputs, txt: txt.slice(0, 1200) };
        }""")
        print(json.dumps(info, ensure_ascii=False, indent=1)[:4000])


asyncio.run(main())
