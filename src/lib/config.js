// Component configuration: ~/zylos/components/browser-remote/config.json
//
// Resolution order for every setting, highest first:
//   1. an explicit argument passed by the caller (tests, embedders)
//   2. the environment variable, parsed exactly as it always has been
//   3. config.json in the component data directory
//   4. the built-in default
//
// Environment keeps precedence on purpose: pm2/ecosystem and one-off shell
// runs must stay able to override a file they cannot see. A component with no
// config.json therefore behaves exactly as it did before this file existed.
//
// Two families are deliberately NOT settable here -- see PORTS_ARE_ENV_ONLY
// and MONITOR_IS_ENV_ONLY below.
//
// ESM: package.json declares "type": "module". The data-directory paths are
// therefore resolved lazily rather than at module load -- see dataDir() below.

import fs from "fs";
import path from "path";
import { zylosDir } from "./c4.js";

// Resolved on every call, never memoised at module load. Under CommonJS the
// tests forced a re-resolution by deleting require.cache and re-requiring this
// module; ESM has no such escape hatch, and a module is evaluated exactly once
// per process. Computing the paths lazily keeps HOME swappable, so a test only
// has to call resetConfigCache() to get a clean read against a fresh HOME.
function dataDir() {
  return path.join(zylosDir(), "components", "browser-remote");
}

function configPath() {
  return path.join(dataDir(), "config.json");
}

// The extension port is baked into SKILL.md `http_routes` (Caddy proxies to
// 127.0.0.1:3802) and the agent port is baked into every CLI client in
// scripts/. A config.json that moved either one would leave those pointing at
// the old port and break the component silently, so both stay environment-only
// where a single export reaches the service and its clients together.
const PORTS_ARE_ENV_ONLY = true;

// The debug trace family (BROWSER_REMOTE_MONITOR, _MONITOR_FILE,
// _MONITOR_AGENT_DIR) is environment-only for a harder reason: the shipped
// ecosystem.config.cjs pins BROWSER_REMOTE_MONITOR=0 so a deployment never
// inherits a developer shell's trace setting. Environment wins over this file,
// so a config.json asking for the trace would resolve to false under pm2 and
// silently disagree with itself. A switch that cannot work in the only
// deployment that matters does not belong in the file, so the trace stays
// where a single export reaches it: the environment.
const MONITOR_IS_ENV_ONLY = true;

// Built-in defaults. Keys absent here are rejected when read from config.json,
// so a typo cannot silently do nothing.
const DEFAULT_CONFIG = {
  // Stream agent activity to connected panels. Off means panels still work,
  // they just stop receiving the live run feed.
  activityEnabled: true,
};

const SETTINGS = {
  activityEnabled: {
    env: "BROWSER_REMOTE_ACTIVITY",
    // Historical semantics: any value other than "0" enables.
    parseEnv: (raw) => raw !== "0",
    valid: (value) => typeof value === "boolean",
    expected: "a boolean",
  },
};

let cached = null;

function warn(message) {
  console.warn(`[browser-remote] config: ${message}`);
}

/**
 * Read and validate config.json. A missing file is the normal case, not an
 * error. A malformed file is loud but never fatal: the service must still come
 * up on defaults rather than leave the owner with no transport at all.
 *
 * @returns {Object} validated settings, defaults filled in
 */
function loadConfig() {
  const config = { ...DEFAULT_CONFIG };
  const file = configPath();
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") {
      warn(`cannot read ${file} (${err.message}); using defaults`);
    }
    cached = config;
    return cached;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warn(`${file} is not valid JSON (${err.message}); using defaults`);
    cached = config;
    return cached;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warn(`${file} must contain a JSON object; using defaults`);
    cached = config;
    return cached;
  }

  for (const [key, value] of Object.entries(parsed)) {
    const spec = SETTINGS[key];
    if (!spec) {
      // `enabled` is the marker hooks/configure.js writes; it is expected and
      // says nothing about this component, so it passes without comment.
      // Anything else is almost always a typo ("activtyEnabled"), and a typo
      // that fails silently is worse than one that fails loudly: the owner
      // edits the file, sees no complaint, and believes the switch was taken.
      if (key !== "enabled") warn(`ignoring unknown key ${key}`);
      continue;
    }
    if (!spec.valid(value)) {
      warn(`ignoring ${key}: expected ${spec.expected}`);
      continue;
    }
    config[key] = value;
  }

  cached = config;
  return cached;
}

/**
 * @returns {Object} the cached configuration, loading it on first use
 */
function getConfig() {
  return cached || loadConfig();
}

/** Drop the cache so the next read hits disk again. Used by tests. */
function resetConfigCache() {
  cached = null;
}

/**
 * Resolve one setting across environment, config.json and the built-in
 * default, in that order.
 *
 * @param {string} name key of SETTINGS
 * @returns {*} the resolved value
 */
function setting(name) {
  const spec = SETTINGS[name];
  if (!spec) throw new Error(`unknown setting ${name}`);
  const raw = process.env[spec.env];
  if (raw !== undefined) return spec.parseEnv(raw);
  return getConfig()[name];
}

export {
  dataDir,
  configPath,
  DEFAULT_CONFIG,
  SETTINGS,
  PORTS_ARE_ENV_ONLY,
  MONITOR_IS_ENV_ONLY,
  loadConfig,
  getConfig,
  resetConfigCache,
  setting,
};