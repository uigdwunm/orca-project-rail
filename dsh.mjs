import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import * as zlib from "node:zlib";

const idOf = (s) => (typeof s === "string" ? s.replace(/^session-/, "") : null);

// Each DSH file starts with a separate compressed session header. Read only
// that frame for discovery, so unrelated conversations need no body scan.
async function discover(root, headers) {
  const files = new Map();
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const base = root + "/" + dir.name;
    for (const session of await readdir(base, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const folder = base + "/" + session.name;
      const name = (await readdir(folder))
        .filter((n) => /^session\.v[34]\.jsonl\.zstd$/.test(n))
        .sort()
        .pop();
      if (!name) continue;
      const path = folder + "/" + name;
      if (!headers.has(path)) {
        let file;
        try {
          file = await open(path, "r");
          const buf = Buffer.alloc(4096);
          const { bytesRead } = await file.read(buf);
          const boundary = buf.indexOf(Buffer.from("28b52ffd", "hex"), 4);
          const first = zlib.zstdDecompressSync(
            buf.subarray(0, boundary < 0 ? bytesRead : boundary),
            { maxOutputLength: 65536 },
          );
          const h = JSON.parse(first.toString().split("\n", 1)[0]);
          if (h.type !== "session" || !idOf(h.id))
            throw Error("无效 DSH 会话头");
          headers.set(path, {
            id: idOf(h.id),
            parent: idOf(h.parentSession),
            path,
          });
        } catch {
          // A missing linked header is counted below. Retry partial writes on refresh.
          continue;
        } finally {
          await file?.close();
        }
      }
      const info = headers.get(path);
      files.set(info.id, info);
    }
  }
  return files;
}

async function sample(path, prior, day) {
  const file = await open(path, "r");
  try {
    const { ino, size, mtimeMs } = await file.stat();
    if (
      prior?.ino !== ino ||
      size < prior.offset ||
      (size === prior.offset && prior.mtimeMs !== mtimeMs)
    )
      prior = null;
    if (prior?.offset === size) return prior;
    const state = prior
      ? { ...prior, mtimeMs }
      : { ino, mtimeMs, offset: 0, tokens: 0, today: 0 };
    const buf = Buffer.alloc(size - state.offset);
    const { bytesRead } = await file.read(buf, 0, buf.length, state.offset);
    if (bytesRead !== buf.length) throw Error("DSH 日志长度变化");
    // Node versions differ on concatenated frames. Advance by bytes actually consumed.
    for (let pos = 0; pos < buf.length; ) {
      const { buffer, engine } = zlib.zstdDecompressSync(buf.subarray(pos), {
        info: true,
        maxOutputLength: 67108864,
      });
      if (!engine.bytesWritten || buffer.at(-1) !== 10)
        throw Error("DSH 日志帧不完整");
      pos += engine.bytesWritten;
      for (const line of buffer.toString().split("\n")) {
        if (!line.includes('"usage"') && !line.includes('"model"')) continue;
        const { type, time, data } = JSON.parse(line);
        if (
          ["request/context", "model/selection"].includes(type) &&
          typeof data?.model === "string"
        )
          state.model = data.model;
        if (
          !["assistant/message", "compaction/summary"].includes(type) ||
          !data?.usage
        )
          continue;
        // stream.chunk.usage repeats the same request.
        const n = data.usage.totalTokens;
        if (!Number.isSafeInteger(n) || n < 0 || !Number.isFinite(time))
          throw Error("无效 DSH 用量");
        state.tokens += n;
        if (time >= day) state.today += n;
      }
    }
    state.offset = size;
    return state;
  } finally {
    await file.close();
  }
}

export function dshReader(query, root = homedir() + "/.dsh/sessions") {
  const headers = new Map(),
    cache = new Map();
  let day,
    next = 0,
    pending,
    result = { rows: [], missing: 0 };
  async function refresh(now) {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    if (day !== midnight) {
      day = midnight;
      cache.clear();
      result = { rows: [], missing: 0 };
    }
    next = Math.min(now + 30000, new Date(now).setHours(24, 0, 0, 0));
    let source = "dsh-db";
    try {
      const links = await query();
      const owners = new Map(links.map((r) => [r.id, r]));
      if (!owners.size) return { rows: [], missing: 0 };
      source = "dsh-log";
      const files = await discover(root, headers);
      const rows = [];
      let missing = 0;
      for (const id of owners.keys()) if (!files.has(id)) missing++;
      let failure = missing
        ? { source, error: { code: "MISSING_HEADER" } }
        : undefined;
      for (const { id, path } of files.values()) {
        let ancestor = id;
        const seen = new Set();
        while (ancestor && !owners.has(ancestor) && !seen.has(ancestor)) {
          seen.add(ancestor);
          ancestor = files.get(ancestor)?.parent;
        }
        const owner = owners.get(ancestor);
        if (!owner) continue;
        let state = cache.get(path);
        try {
          state = await sample(path, state, day);
          cache.set(path, state);
        } catch (error) {
          failure ??= { source, error };
          missing++;
        }
        if (state)
          rows.push({
            session: owner.session,
            workspace: owner.workspace,
            coordinator: owner.coordinator,
            thread: "dsh:" + id,
            provider: "DSH",
            model: state.model || (ancestor === id ? owner.model : null),
            tokens: state.tokens,
            today: state.today,
          });
      }
      return { rows, missing, failure };
    } catch (error) {
      return {
        ...result,
        failure: { source, error },
        missing: Math.max(1, result.missing),
      };
    }
  }
  return (now = Date.now()) => {
    if (pending) return pending;
    if (
      !result.missing &&
      now < next &&
      day === new Date(now).setHours(0, 0, 0, 0)
    )
      return result;
    return (pending = refresh(now)
      .then((value) => (result = value))
      .finally(() => {
        pending = null;
      }));
  };
}
