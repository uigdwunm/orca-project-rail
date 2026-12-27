import { homedir } from "node:os";
import { posix, win32 } from "node:path";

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
    cli: path.join(resources, "bin", windows ? "orca.exe" : platform === "darwin" ? "orca" : "orca-ide"),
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
