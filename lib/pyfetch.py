#!/usr/bin/env python3
# download-router — python 传输（OpenSSL 栈，http/https/代理/断点）
#
# 用法：python pyfetch.py --request <req.json> --result <res.json>
# request: {mode: probe|fetch, url, dest?, proxy?, bytes?, timeoutMs?}
# result:  {ok, status, bytes, total, ms, kbps, sha256?, error?}
import sys, json, time, os, re, hashlib, socket, urllib.request, urllib.error


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """不自动跟随重定向：把 Location 交回 Node 侧逐跳校验（防重定向进私网）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def build_opener(proxy):
    handlers = [NoRedirect()]
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    else:
        # Direct path must not silently use environment proxies: the pinned IP would be bypassed.
        handlers.append(urllib.request.ProxyHandler({}))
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
    pin_host = req.get("pinHost")
    pin_ips = [str(ip) for ip in (req.get("pinIps") or []) if str(ip)]
    mode = req.get("mode", "probe")
    timeout = max(1, int(req.get("timeoutMs", 30000) / 1000))
    t0 = time.time()
    out = {"ok": False, "status": 0, "bytes": 0, "ms": 0, "kbps": 0}

    try:
        # Bind this request's hostname to the already validated addresses from Node.
        # SNI/Host stay the original hostname; every address was CIDR-checked upstream.
        orig_getaddrinfo = socket.getaddrinfo
        if pin_host and pin_ips:
            def pinned_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
                if host == pin_host:
                    out = []
                    for ip in pin_ips:
                        fam = socket.AF_INET6 if ":" in ip else socket.AF_INET
                        try:
                            out.extend(orig_getaddrinfo(ip, port, fam, type or socket.SOCK_STREAM,
                                                       proto, socket.AI_NUMERICHOST))
                        except Exception:
                            pass
                    if out:
                        return out
                return orig_getaddrinfo(host, port, family, type, proto, flags)
            socket.getaddrinfo = pinned_getaddrinfo
        opener = build_opener(proxy)
        headers = {"User-Agent": "download-router/1.0"}
        if mode == "probe":
            n = int(req.get("bytes", 1048576))
            headers["Range"] = "bytes=0-%d" % (n - 1)
        r = opener.open(urllib.request.Request(url, headers=headers), timeout=timeout)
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
            # Write directly to the caller-provided unique work path; Node publishes
            # atomically after validation. Never truncate/append an unknown target.
            with open(dest, "wb") as f:
                while True:
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    h.update(chunk); f.write(chunk); got += len(chunk)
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
