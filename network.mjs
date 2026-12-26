import { connect } from "node:tls";

// Only negotiate TLS. No HTTP request, authentication or conversation data.
export function handshake(dial = connect, timeout = 4000) {
  const host = "chatgpt.com";
  const start = performance.now();
  return new Promise((resolve) => {
    const socket = dial({
      host,
      port: 443,
      servername: host,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => finish({ error: "超时" }), timeout);
    function finish(result) {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    }
    socket.once("secureConnect", () => {
      finish({ ms: Math.round(performance.now() - start) });
    });
    socket.once("error", ({ code }) => {
      const error =
        code === "ETIMEDOUT"
          ? "超时"
          : ["ENOTFOUND", "EAI_AGAIN"].includes(code)
            ? "解析失败"
            : /CERT|TLS|SSL/.test(code)
              ? "TLS 异常"
              : "连接失败";
      finish({ error });
    });
    socket.once("close", () => {
      clearTimeout(timer);
      resolve({ error: "连接断开" });
    });
  });
}

// All supported conversations probe the same host. Share in-flight work, but
// never attribute a sample taken before the current wait to a new request.
export function networkReader(probe = handshake, now = Date.now) {
  let pending, checked;
  return (since) => {
    const time = now();
    if (!Number.isFinite(since) || time - since < 10000) return null;
    if (!pending || time - checked >= 10000) {
      checked = time;
      pending = probe().then(
        (result) => ({ ...result, checked: time }),
        () => ({ error: "探测不可用", checked: time }),
      );
    }
    return pending;
  };
}
