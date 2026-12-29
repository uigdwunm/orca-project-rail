import fs from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

function usableCli(command, path) {
  if (typeof command !== "string" || !path.isAbsolute(command) || command.includes("\0")) return false;
  // A drive-relative root such as \bin\orca.exe depends on the worker's current drive.
  if (path === win32 && path.parse(command).root.length === 1) return false;
  try {
    if (!fs.statSync(command).isFile()) return false;
    fs.accessSync(command, fs.constants.X_OK);
    return true;
  } catch {
    // A stale launcher may disappear during an update. Use the bundled path.
    return false;
  }
}

// Packaged workers run under Electron or resources/runtime/bun-aot/orca-runtime.
export function orcaPaths(platform, executable, env, home) {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const bin = path.dirname(executable);
  const resources = /^orca-runtime(\.exe)?$/i.test(path.basename(executable))
    ? path.resolve(bin, "../..")
    : path.resolve(bin, platform === "darwin" ? "../Resources" : "resources");
  const profile = env.ORCA_USER_DATA_PATH || (windows
    ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "orca")
    : platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Orca")
      : path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "orca"));
  return {
    client: path.join(resources, "app.asar.unpacked", "out", "cli", "runtime", "client.js"),
    cli: usableCli(env.ORCA_CLI_COMMAND, path) ? env.ORCA_CLI_COMMAND
      : path.join(resources, "bin", windows ? "orca.exe" : platform === "darwin" ? "orca" : "orca-ide"),
    profile,
    sessions: path.join(profile, "agent-session-domain.db"),
    orchestration: path.join(profile, "orchestration.db"),
  };
}

export const paths = orcaPaths(process.platform, process.execPath, process.env, homedir());

export function isSessionLog(root, file, path = process.platform === "win32" ? win32 : posix) {
  if (typeof file !== "string" || !file.endsWith(".jsonl") || !path.isAbsolute(file)) return false;
  const relative = path.relative(path.toNamespacedPath(root), path.toNamespacedPath(file));
  return !!relative && !path.isAbsolute(relative) && !relative.startsWith(".." + path.sep);
}

// Only expose the module name and a resource-relative location. Loader errors
// can include absolute paths, connection strings and a full require stack.
export class ModuleDiagnostic extends Error {
  constructor(cause, stage, method, executable = process.execPath, client = paths.client) {
    const engine = process.versions.bun ? "Bun" : process.versions.electron ? "Electron" : "Node";
    const root = /[\\/]daemon-host(?:-profiles)?[\\/]/i.test(executable) ? "daemon-host"
      : /[\\/]orca-runtime(?:\.exe)?$/i.test(executable) ? "orca-runtime" : "app";
    const location = client.replaceAll("\\", "/").match(/\/resources\/(app\.asar\.unpacked\/out\/cli\/runtime\/client\.js)$/i);
    const spec = /(?:Cannot find (?:module|package)|Module not found:?)[ :]*['"]([^'"\r\n]+)['"]/i.exec(cause.message)?.[1];
    const name = spec && !/[?#@]|:\/\//.test(spec) ? win32.basename(spec) : "";
    const safe = /^[a-z0-9_][a-z0-9._-]{0,63}$/i.test(name) ? name : "?";
    super([stage, method, cause.code, safe, process.platform + "/" + engine,
      root + "/resources/" + (location?.[1] ?? "…"), fs.existsSync(client) ? "file OK" : "file missing"].join(" · "), { cause });
  }
}

// The Windows Bun worker cannot reliably start Orca's separate environment
// store worker. Select the same in-process mode as cli-main before first use.
export function prepareRemoteStore(load, client, platform = process.platform, bun = !!process.versions.bun) {
  if (platform !== "win32" || !bun) return "default";
  const file = win32.resolve(win32.dirname(client),
    "../../shared/remote-runtime/host-store/runtime-environment-store-execution.js");
  let store;
  try {
    store = load(file);
    if (store.environmentStoreRunsInline()) return "inline";
    if (typeof store.useInlineEnvironmentStoreForCli !== "function") return "unavailable";
  } catch {
    // Older Orca builds may only support the default worker.
    return "unavailable";
  }
  try {
    store.useInlineEnvironmentStoreForCli();
    return store.environmentStoreRunsInline() ? "inline" : "unavailable";
  } catch {
    // Another consumer may already have sealed the store. Never reset it.
    return "locked";
  }
}
