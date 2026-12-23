#!/usr/bin/env python3
# download-router — python 传输（OpenSSL 栈，http/https/代理/断点）
#
# 用法：python pyfetch.py --request <req.json> --result <res.json>
# request: {mode: probe|fetch, url, dest?, proxy?, bytes?, timeoutMs?}
# result:  {ok, status, bytes, total, ms, kbps, sha256?, error?}
import sys, json, time, os, re, hashlib, urllib.request, urllib.error


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """不自动跟随重定向：把 Location 交回 Node 侧逐跳校验（防重定向进私网）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def build_opener(proxy):
    handlers = [NoRedirect()]
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(*handlers)


def main():
    args = sys.argv[1:]
    req_path = None
    res_path = None
    i = 0
    while i < len(args):
        if args[i] == "--request" and i + 1 < len(args):
            req_path = args[i + 1]; i += 2
        elif args[i] == "--result" and i + 1 < len(args):
            res_path = args[i + 1]; i += 2
        else:
            i += 1

    req = {}
    if req_path:
        with open(req_path, "r", encoding="utf-8") as f:
            req = json.load(f)

    url = req.get("url")
    proxy = req.get("proxy")
    mode = req.get("mode", "probe")
    timeout = max(1, int(req.get("timeoutMs", 30000) / 1000))
    t0 = time.time()
    out = {"ok": False, "status": 0, "bytes": 0, "ms": 0, "kbps": 0}

    try:
        opener = build_opener(proxy)
        headers = {"User-Agent": "download-router/1.0"}
        if mode == "probe":
            n = int(req.get("bytes", 1048576))
            headers["Range"] = "bytes=0-%d" % (n - 1)
        r = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout)
        out["status"] = r.status
        try:
            cr = r.headers.get("Content-Range") or ""
            m = re.search(r"/(\d+)\s*$", cr)
            if m:
                out["total"] = int(m.group(1))
            elif r.headers.get("Content-Length"):
                out["total"] = int(r.headers.get("Content-Length"))
        except Exception:
            out["total"] = 0

        if mode == "probe":
            n = int(req.get("bytes", 1048576))
            got = 0
            deadline = time.time() + timeout
            while got < n and time.time() < deadline:
                chunk = r.read(min(65536, n - got))
                if not chunk:
                    break
                got += len(chunk)
            out["bytes"] = got
            out["ok"] = got > 0
            r.close()
        else:
            dest = req.get("dest")
            os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
            h = hashlib.sha256()
            got = 0
            with open(dest + ".part", "wb") as f:
                while True:
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    h.update(chunk); f.write(chunk); got += len(chunk)
            os.replace(dest + ".part", dest)
            out["bytes"] = got
            out["sha256"] = h.hexdigest()
            out["ok"] = got > 0
            r.close()
    except urllib.error.HTTPError as e:
        out["status"] = e.code
        if 300 <= e.code < 400 and e.headers is not None:
            loc = e.headers.get("Location")
            if loc:
                out["redirect"] = loc
        out["error"] = "%s: %s" % (type(e).__name__, e)
    except Exception as e:
        out["error"] = "%s: %s" % (type(e).__name__, e)
        try:
            if hasattr(e, "code"):
                out["status"] = e.code
        except Exception:
            pass

    out["ms"] = int((time.time() - t0) * 1000)
    if out["ms"] > 0 and out["bytes"] > 0:
        out["kbps"] = round(out["bytes"] / 1024 / (out["ms"] / 1000), 1)
    if res_path:
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False)
    else:
        print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
