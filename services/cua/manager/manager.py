"""Container-only Cua manager: authenticated HTTP MCP and the native Spaces viewer."""

import asyncio
import hashlib
import hmac
import os
import signal
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from aiohttp import ClientConnectorError, ClientError, ClientSession, ClientTimeout, WSMsgType, web

TOKEN = os.environ["CUA_MANAGER_TOKEN"]
ORIGIN = "https://cua-spaces.p.si14.space"
COOKIE = "cua_manager_session"
SESSION = web.AppKey("session", ClientSession)
VIEWER_KEY = web.AppKey("viewer_key", str)
HOP_HEADERS = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "cookie",
}
LOGIN = """<!doctype html><html lang=en><meta charset=utf-8>
<meta name=viewport content="width=device-width"><title>Cua Spaces</title>
<style>body{background:#0b0d10;color:#e8eaed;font:16px system-ui;max-width:360px;margin:15vh auto;padding:24px}input,button{box-sizing:border-box;width:100%;padding:12px;margin-top:12px;font:inherit}input{background:#16191e;color:inherit;border:1px solid #454b55;border-radius:6px}button{cursor:pointer}</style>
<h1>Cua Spaces</h1><form method=post action=/login>
<label for=token>Management token</label><input id=token name=token type=password required autocomplete=current-password autofocus>
<button>Sign in</button></form></html>"""


def bearer(request):
    return hmac.compare_digest(request.headers.get("Authorization", "").encode(), ("Bearer " + TOKEN).encode())


def authenticated(request):
    if bearer(request):
        return True
    value = request.cookies.get(COOKIE, "")
    expiry, _, signature = value.partition(".")
    if not expiry.isdecimal() or int(expiry) <= time.time():
        return False
    expected = hmac.new(TOKEN.encode(), ("cua-manager:" + expiry).encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature.encode(), expected.encode())


async def login(request):
    if request.headers.get("Origin", ORIGIN) != ORIGIN:
        raise web.HTTPForbidden()
    form = await request.post()
    if not hmac.compare_digest(str(form.get("token", "")).encode(), TOKEN.encode()):
        return web.Response(text=LOGIN, content_type="text/html", status=401,
                            headers={"Cache-Control": "no-store"})
    expiry = str(int(time.time()) + 8 * 3600)
    signature = hmac.new(TOKEN.encode(), ("cua-manager:" + expiry).encode(), hashlib.sha256).hexdigest()
    response = web.HTTPSeeOther("/", headers={"Cache-Control": "no-store"})
    response.set_cookie(COOKIE, expiry + "." + signature, httponly=True,
                        secure=True, samesite="Strict", max_age=8 * 3600, path="/")
    raise response


async def logout(request):
    if request.headers.get("Origin", ORIGIN) != ORIGIN:
        raise web.HTTPForbidden()
    response = web.HTTPSeeOther("/")
    response.del_cookie(COOKIE, path="/")
    raise response


async def cli(*args, env=None):
    process = await asyncio.create_subprocess_exec(
        "cua", *args, env=env, stdout=asyncio.subprocess.PIPE,
    )
    output, _ = await process.communicate()
    if process.returncode:
        raise RuntimeError("Cua command failed: " + " ".join(args[:3]))
    return output


async def supervise(children):
    """Restart the container if its daemon, viewer, or MCP bridge exits."""
    waits = [asyncio.create_task(child.wait()) for child in children]
    try:
        await asyncio.wait(waits, return_when=asyncio.FIRST_COMPLETED)
        print("Cua component exited; restarting manager", flush=True)
        os.kill(os.getpid(), signal.SIGTERM)
    finally:
        for wait in waits:
            wait.cancel()
        await asyncio.gather(*waits, return_exceptions=True)


async def resources(app):
    # Management secrets must never become env_from_host values for guest agents.
    environment = {key: value for key, value in os.environ.items() if key != "CUA_MANAGER_TOKEN"}
    children = []
    watcher = None
    async with ClientSession(auto_decompress=False, timeout=ClientTimeout(total=None, sock_connect=10)) as session:
        app[SESSION] = session
        try:
            daemon = await asyncio.create_subprocess_exec(
                "cua", "daemon", "start", "--foreground", "--loopback", "127.0.0.1:3216", env=environment,
            )
            children.append(daemon)
            async with asyncio.timeout(20):
                while not Path("/data/.cua/cua.sock").is_socket():
                    if daemon.returncode is not None:
                        raise RuntimeError("Cua daemon exited during startup")
                    await asyncio.sleep(0.1)
            await cli("config", "set", "runtime.linux", "system", env=environment)
            await cli("config", "set", "default.runtime", "runc", env=environment)
            viewer = await asyncio.create_subprocess_exec(
                "cua", "viewer", "--listen", "127.0.0.1:3213", "--no-open", env=environment,
                stdout=asyncio.subprocess.PIPE,
            )
            children.append(viewer)
            async with asyncio.timeout(20):
                while True:
                    line = await viewer.stdout.readline()
                    if not line:
                        raise RuntimeError("Cua viewer did not start")
                    text = line.decode().strip()
                    if "http://127.0.0.1:3213/" in text:
                        url = text[text.index("http://127.0.0.1:3213/"):]
                        app[VIEWER_KEY] = parse_qs(urlsplit(url).query)["key"][0]
                        break
            proxy = await asyncio.create_subprocess_exec(
                "mcp-proxy", "--host", "127.0.0.1", "--port", "3214",
                "--allow-origin", ORIGIN, "--pass-environment",
                "--", "cua", "daemon", "mcp", env={**environment, "MCP_PROXY_AUTH_TOKEN": TOKEN},
            )
            children.append(proxy)
            async with asyncio.timeout(30):
                while True:
                    if proxy.returncode is not None:
                        raise RuntimeError("Cua MCP proxy exited during startup")
                    try:
                        async with session.get("http://127.0.0.1:3214/healthz",
                                               headers={"Authorization": "Bearer " + TOKEN}) as response:
                            response.raise_for_status()
                            break
                    except ClientConnectorError:
                        pass
                    await asyncio.sleep(0.1)
            print("Cua manager ready", flush=True)
            watcher = asyncio.create_task(supervise(children))
            yield
        finally:
            if watcher is not None:
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)
            for child in reversed(children):
                if child.returncode is None:
                    child.terminate()
            for child in reversed(children):
                try:
                    await asyncio.wait_for(child.wait(), timeout=10)
                except TimeoutError:
                    child.kill()
                    await child.wait()


async def relay_messages(source, destination):
    async for message in source:
        if message.type == WSMsgType.BINARY:
            await destination.send_bytes(message.data)
        elif message.type == WSMsgType.TEXT:
            await destination.send_str(message.data)
        elif message.type == WSMsgType.ERROR:
            raise source.exception()


async def proxy(request):
    is_mcp = request.path in {"/mcp", "/mcp/"}
    is_management = request.path == "/" or (request.path.startswith("/s/") and request.path.endswith("/open"))
    if is_mcp and not bearer(request):
        raise web.HTTPUnauthorized(headers={"WWW-Authenticate": "Bearer"})
    if is_management and not authenticated(request):
        return web.Response(text=LOGIN, content_type="text/html", status=401,
                            headers={"Cache-Control": "no-store"})
    port = 3214 if is_mcp else 3213
    url = f"http://127.0.0.1:{port}" + request.raw_path
    headers = {name: value for name, value in request.headers.items() if name.lower() not in HOP_HEADERS}
    if is_management:
        headers["Cookie"] = "cua_viewer_key=" + request.app[VIEWER_KEY]
    session = request.app[SESSION]
    if request.headers.get("Upgrade", "").lower() == "websocket":
        protocols = [value.strip() for value in request.headers.get("Sec-WebSocket-Protocol", "").split(",") if value.strip()]
        headers = {name: value for name, value in headers.items() if not name.lower().startswith("sec-websocket-")}
        async with session.ws_connect(url, headers=headers, protocols=protocols, max_msg_size=0) as upstream:
            downstream = web.WebSocketResponse(protocols=[upstream.protocol] if upstream.protocol else [], max_msg_size=0)
            await downstream.prepare(request)
            tasks = [asyncio.create_task(relay_messages(upstream, downstream)),
                     asyncio.create_task(relay_messages(downstream, upstream))]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                await downstream.close()
            return downstream
    async with session.request(request.method, url, headers=headers,
                               data=request.content.iter_chunked(65536), allow_redirects=False) as upstream:
        response_headers = {name: value for name, value in upstream.headers.items() if name.lower() not in HOP_HEADERS}
        if is_management:
            response_headers["Cache-Control"] = "no-store"
        response = web.StreamResponse(status=upstream.status, headers=response_headers)
        await response.prepare(request)
        async for chunk in upstream.content.iter_chunked(65536):
            await response.write(chunk)
        await response.write_eof()
        return response


async def health(request):
    return web.Response(text="ok")


@web.middleware
async def errors(request, handler):
    try:
        return await handler(request)
    except (ClientError, TimeoutError):
        # Upstream exception strings may contain signed viewer/media URLs.
        raise web.HTTPBadGateway(text="Cua connection failed") from None


app = web.Application(middlewares=[errors])
app.cleanup_ctx.append(resources)
app.router.add_get("/healthz", health)
app.router.add_post("/login", login)
app.router.add_post("/logout", logout)
app.router.add_route("*", "/{path:.*}", proxy)
web.run_app(app, host="0.0.0.0", port=3212, access_log=None)
