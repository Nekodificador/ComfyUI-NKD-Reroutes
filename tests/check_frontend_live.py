"""Manual check in a real browser, against a running ComfyUI. Not a unit test.

    python tests/check_frontend_live.py http://127.0.0.1:8188 [chrome path]

It opens headless Chrome with an empty profile and checks, in both renderers:
- the API prompt is the same with a bus and a loose reroute as with plain wires, and the
  same when that workflow is opened with this extension blocked;
- the image export works when the node images come from another site, readable or not;
- a folder name with HTML in it is shown as text in a grouped dropdown.
Use a test server: it changes the settings of that server's user. Needs input/example.png.
"""
import asyncio
import io
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from aiohttp import ClientSession, web
from PIL import Image

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else sys.exit(__doc__)
CHROME = sys.argv[2] if len(sys.argv) > 2 else (
    shutil.which("chrome") or shutil.which("google-chrome") or r"C:\Program Files\Google\Chrome\Application\chrome.exe")
PACK = "ComfyUI-NKD-Reroutes"
# a red square: the colour says whether it made it into the picture
_png = io.BytesIO()
Image.new("RGB", (64, 64), (255, 0, 0)).save(_png, "PNG")


class Page:
    def __init__(self, ws):
        self.ws, self.n, self.waiting, self.redirect = ws, 0, {}, None
        self.task = asyncio.create_task(self.read())

    async def read(self):
        async for msg in self.ws:
            m = json.loads(msg.data)
            if m.get("id") in self.waiting:
                self.waiting.pop(m["id"]).set_result(m)
            elif m.get("method") == "Fetch.requestPaused":
                rid = m["params"]["requestId"]
                if self.redirect:   # like a server that hands its images over to another site
                    asyncio.create_task(self.cdp("Fetch.fulfillRequest", requestId=rid, responseCode=302,
                                                 responseHeaders=[{"name": "Location", "value": self.redirect}]))
                else:
                    asyncio.create_task(self.cdp("Fetch.continueRequest", requestId=rid))

    async def cdp(self, method, **params):
        self.n += 1
        fut = self.waiting[self.n] = asyncio.get_running_loop().create_future()
        await self.ws.send_json({"id": self.n, "method": method, "params": params})
        return (await asyncio.wait_for(fut, 120)).get("result", {})

    async def js(self, code):
        r = await self.cdp("Runtime.evaluate", expression=f"(async () => {{ {code} }})()", awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in r:
            raise RuntimeError(r["exceptionDetails"].get("exception", {}).get("description", r))
        return r.get("result", {}).get("value")

    async def open(self, blocked=False):
        await self.cdp("Network.setBlockedURLs", urls=[f"*/extensions/{PACK}/*"] if blocked else [])
        await self.cdp("Page.navigate", url=URL)
        for _ in range(240):
            await asyncio.sleep(0.5)
            try:
                if await self.js("return !!(window.app?.canvas?.graph && window.LiteGraph?.registered_node_types?.KSampler && app.extensionManager?.setting)"):
                    break
            except RuntimeError:
                pass
        else:
            raise TimeoutError("ComfyUI did not load")
        await asyncio.sleep(2)
        has = await self.js("return app.extensions.some(e => e.name === 'NKD Reroutes')")
        assert has != blocked, f"extension loaded: {has}"

    async def renderer(self, vue):
        await self.js(f"await app.extensionManager.setting.set('Comfy.VueNodes.Enabled', {str(vue).lower()});"
                      "await new Promise(r => setTimeout(r, 800))")
        assert await self.js("return !!LiteGraph.vueNodesMode") == vue


BUILD = """
const g = app.canvas.graph; g.clear()
const add = (t, x, y) => { const n = LiteGraph.createNode(t); n.pos = [x, y]; g.add(n); return n }
const a = add('LoadImage', 0, 60), b = add('InvertMask', 700, 60), c = add('PreviewImage', 700, 260), d = add('ImageInvert', 700, 560)
a.widgets.find(w => w.name === 'image').value = 'example.png'
const m = add('MaskToImage', 1000, 60), p = add('PreviewImage', 1300, 60)
a.connect(1, b, 0); a.connect(0, c, 0); a.connect(0, d, 0); b.connect(0, m, 0); m.connect(0, p, 0)
app.canvas.ds.scale = 0.6; app.canvas.ds.offset = [300, 200]
await new Promise(r => setTimeout(r, 1200)); app.canvas.draw(true, true)
"""

BUS = """
const cv = app.canvas, g = cv.graph, el = cv.canvas, rect = el.getBoundingClientRect()
const ev = (type, x, y, buttons) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true,
  button: 0, buttons, pointerId: 1, isPrimary: true, ctrlKey: true, altKey: true,
  clientX: rect.left + (x + cv.ds.offset[0]) * cv.ds.scale, clientY: rect.top + (y + cv.ds.offset[1]) * cv.ds.scale }))
const a = g._nodes[0], x = (a.pos[0] + a.size[0] + 700) / 2
ev('pointerdown', x, -100, 1); ev('pointermove', x, 400, 1); ev('pointermove', x, 900, 1); ev('pointerup', x, 900, 0)
g.createReroute([960, 100], [...g.links.values()].find(l => l.type === 'MASK' && l.origin_id !== a.id))
app.canvas.draw(true, true)
return { bus: g.extra.nkdBuses?.map(b => b.rerouteIds.length), reroutes: g.reroutes.size }
"""
PROMPT = "return JSON.stringify((await app.graphToPrompt()).output)"


async def prompt_check(page):
    for vue in (False, True):
        name = "Nodes 2.0" if vue else "classic"
        await page.open()
        await page.renderer(vue)
        await page.js("await app.extensionManager.setting.set('NKD Reroutes.RerouteBus', true)")
        await page.js(BUILD)
        plain = await page.js(PROMPT)
        made = await page.js(BUS)
        assert made == {"bus": [3], "reroutes": 4}, made
        wired = await page.js(PROMPT)
        assert wired == plain and len(json.loads(plain)) == 6, f"{name}: the bus changes the prompt"
        wf = await page.js("return JSON.stringify(app.graph.serialize())")
        await page.open(blocked=True)
        await page.js(f"await app.loadGraphData({wf}); await new Promise(r => setTimeout(r, 800))")
        assert await page.js("return app.graph.reroutes.size") == 4
        bare = await page.js(PROMPT)
        assert json.loads(bare) == json.loads(wired), f"{name}: the prompt is not the same without the extension"
        print(f"ok  prompt, {name}: {len(json.loads(bare))} nodes, 1 bus of 3 and 1 reroute")


EXPORT = """
const { exportWorkflowImage, renderWorkflow } = await import('/extensions/%s/export/workflowImage.js')
const toasts = [], mgr = app.extensionManager.toast, add = mgr.add, click = HTMLAnchorElement.prototype.click
let file = null
mgr.add = t => toasts.push(t.severity + ': ' + t.detail)
HTMLAnchorElement.prototype.click = function () { if (this.download) file = this.href; else click.call(this) }
const warn = console.warn, warns = []; console.warn = (...a) => { warns.push(a.join(' ')); }
let red = 0, size = 0
try {
  await exportWorkflowImage({ format: 'png', embed: true, background: 'ui', brand: true, brandText: 'x' })
  if (file) {
    const blob = await (await fetch(file)).blob(); size = blob.size
    const bmp = await createImageBitmap(blob), c = new OffscreenCanvas(bmp.width, bmp.height), x = c.getContext('2d')
    x.drawImage(bmp, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data
    for (let i = 0; i < d.length; i += 4) if (d[i] > 240 && d[i + 1] < 15 && d[i + 2] < 15) red++
  }
} finally { mgr.add = add; HTMLAnchorElement.prototype.click = click; console.warn = warn }
return { toasts, red, size, warns: warns.filter(w => w.includes('NKD')), vue: LiteGraph.vueNodesMode }
""" % PACK


async def export_check(page, site):
    wrong = []
    for vue in (False, True):
        name = "Nodes 2.0" if vue else "classic"
        for kind in ("same", "cors", "plain"):
            page.redirect = None if kind == "same" else f"{site}/{kind}.png"
            await page.open()
            await page.renderer(vue)
            await page.js(BUILD + "a.widgets.find(w => w.name === 'image').callback?.('example.png'); await new Promise(r => setTimeout(r, 1500))")
            out = await page.js(EXPORT)
            print(f"    export, {name}, {kind}: {out}")
            # every image it can read is in the picture; the rest are left out and the user is told once
            good = (out["size"] > 5000 and not out["warns"] and (out["red"] > 500) == (kind == "cors")
                    and len(out["toasts"]) == (kind == "plain") and all("left out" in t for t in out["toasts"]))
            if not good:
                wrong.append(f"{name}/{kind}")
    page.redirect = None
    assert not wrong, f"export: {wrong}"
    print("ok  export")


COMBO = """
window.__xss = 0
await app.extensionManager.setting.set('NKD Reroutes.ComboNest', true)
const evil = '<img src=x onerror=window.__xss=1>'
const g = app.canvas.graph; g.clear()
const n = LiteGraph.createNode('KSampler'); g.add(n)
const values = [...Array(12).keys()].map(i => 'a/b' + i).concat(evil + '/c')
app.canvas.current_node = n
const menu = new LiteGraph.ContextMenu(values, { event: new MouseEvent('click', { clientX: 300, clientY: 300 }), className: 'dark', callback() {} })
await new Promise(r => setTimeout(r, 800))
const out = { xss: window.__xss, folders: [...menu.root.querySelectorAll('.nkd-combo-folder')].map(f => f.textContent) }
menu.close(); return out
"""


async def combo_check(page):
    await page.open()
    out = await page.js(COMBO)
    assert out == {"xss": 0, "folders": ["▶ a", "▶ <img src=x onerror=window.__xss=1>"]}, out
    print("ok  folder names")


async def image(request):
    cors = {"Access-Control-Allow-Origin": "*"} if "cors" in request.path else {}
    return web.Response(body=_png.getvalue(), content_type="image/png", headers=cors)


async def main():
    other = web.Application()
    other.router.add_get("/{name}", image)
    runner = web.AppRunner(other)
    await runner.setup()
    tcp = web.TCPSite(runner, "127.0.0.1", 0)   # any free port: a different site for the browser
    await tcp.start()
    site = f"http://127.0.0.1:{runner.addresses[0][1]}"
    profile = tempfile.mkdtemp(prefix="nkd_chrome_")
    chrome = subprocess.Popen([CHROME, "--headless=new", "--remote-debugging-port=0", f"--user-data-dir={profile}", "--no-first-run",
                               "--window-size=1600,1000", "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    failed = 0
    try:
        port_file = Path(profile, "DevToolsActivePort")
        for _ in range(60):
            if port_file.is_file() and port_file.read_text().strip():
                break
            await asyncio.sleep(0.5)
        port = port_file.read_text().split()[0]
        async with ClientSession() as http:
            tabs = await (await http.get(f"http://127.0.0.1:{port}/json")).json()
            tab = next(t for t in tabs if t["type"] == "page")
            async with http.ws_connect(tab["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                page = Page(ws)
                await page.cdp("Network.enable")
                await page.cdp("Page.setBypassCSP", enabled=True)   # --disable-api-nodes blocks images from other sites
                await page.cdp("Network.setCacheDisabled", cacheDisabled=True)
                await page.cdp("Fetch.enable", patterns=[{"urlPattern": "*/view?*"}])
                for check in (prompt_check(page), combo_check(page), export_check(page, site)):
                    try:
                        await check
                    except (AssertionError, RuntimeError) as e:
                        failed += 1
                        print("FAIL", e)
    finally:
        chrome.terminate()
        chrome.wait()
        await runner.cleanup()
        await asyncio.sleep(1)
        shutil.rmtree(profile, ignore_errors=True)
    sys.exit(failed)


if __name__ == "__main__":
    asyncio.run(main())
