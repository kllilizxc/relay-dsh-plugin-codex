import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

// Share user configuration, never the desktop's mutable thread store or index.
const SHARED_FILES = ["config.toml", "auth.json", "AGENTS.md", "AGENTS.override.md", ".credentials.json"];
const SHARED_DIRECTORIES = ["skills", "plugins", "rules", "agents", ".hook-trust"];

export function prepareCodexHome(home, source = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  const sourceHome = existsSync(source) ? realpathSync(source) : resolve(source);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const runtimeHome = realpathSync(home);
  if (contains(sourceHome, runtimeHome) || contains(runtimeHome, sourceHome)) {
    throw new Error("Codex runtime home must be separate from the desktop Codex home");
  }
  for (const name of ["sessions", "archived_sessions", "thread-writer-locks"]) {
    let entry;
    try { entry = lstatSync(join(runtimeHome, name)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (entry?.isSymbolicLink()) throw new Error(`Codex runtime ${name} must not link to another home`);
  }
  for (const [names, directory] of [[SHARED_FILES, false], [SHARED_DIRECTORIES, true]]) {
    for (const name of names) {
      const target = join(runtimeHome, name), origin = join(sourceHome, name);
      let existing;
      try { existing = lstatSync(target); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (existing) continue; // A private login/configuration remains authoritative.
      if (!existsSync(origin)) continue;
      symlinkSync(origin, target, directory && process.platform === "win32" ? "junction" : directory ? "dir" : "file");
    }
  }
  // Explicit environment overrides also keep SQLite outside the desktop home.
  return { runtimeHome, sourceHome, env: { ...process.env, CODEX_HOME: runtimeHome, CODEX_SQLITE_HOME: runtimeHome } };
}

export function resolveCodexLinkPath(value) {
  const configured = value ?? process.env.RELAY_CODEX_LINK_PATH;
  return configured ? resolve(configured) : join(homedir(), ".relay", "codex-dsh-links.json");
}

export function defaultCodexHome(linkPath) {
  return join(dirname(linkPath), basename(linkPath, ".json") + "-home");
}

export function contains(root, path) {
  const part = relative(resolve(root), resolve(path));
  return part === "" || !isAbsolute(part) && part !== ".." && !part.startsWith("../") && !part.startsWith("..\\");
}
