/**
 * @fileoverview Cross-platform Antigravity host & Usage Monitor path resolver (`host-paths.mjs`).
 *
 * Single source of truth for OS-specific Desktop app-data, Electron log directories,
 * `app_storage.json`, `DevToolsActivePort`, and Usage Monitor vault base directories.
 * Pure path computation only (zero filesystem I/O, zero side effects).
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

function pushUniquePath(out, seen, rawPath) {
  const clean = String(rawPath || '').trim();
  if (clean && !seen.has(clean)) {
    seen.add(clean);
    out.push(clean);
  }
}

function resolveWindowsAppDataDir(env, homeDir) {
  const fromEnv = String(env?.APPDATA || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, 'AppData', 'Roaming') : '';
}

function resolveWindowsLocalAppDataDir(env, homeDir) {
  const fromEnv = String(env?.LOCALAPPDATA || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, 'AppData', 'Local') : '';
}

function resolveLinuxConfigHome(env, homeDir) {
  const fromEnv = String(env?.XDG_CONFIG_HOME || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, '.config') : '';
}

function resolveLinuxDataHome(env, homeDir) {
  const fromEnv = String(env?.XDG_DATA_HOME || '').trim();
  if (fromEnv) return fromEnv;
  const home = String(homeDir || '').trim();
  return home ? join(home, '.local', 'share') : '';
}

/**
 * Resolves the `~/.gemini` base directory (honoring `ANTIGRAVITY_GEMINI_DIR`).
 */
export function resolveAntigravityGeminiDir({
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const override = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (override) return override;
  const home = String(homeDir || '').trim();
  return home ? join(home, '.gemini') : '';
}

/**
 * Resolves the primary Antigravity Desktop Electron userData / AppData directory.
 *
 * - Windows: `%APPDATA%\Antigravity`
 * - macOS:   `~/Library/Application Support/Antigravity`
 * - Linux:   `${XDG_CONFIG_HOME:-~/.config}/Antigravity`
 */
export function getAntigravityDesktopAppDataDir({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const home = String(homeDir || '').trim();
  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    return appData ? join(appData, 'Antigravity') : '';
  }
  if (platform === 'darwin') {
    return home ? join(home, 'Library', 'Application Support', 'Antigravity') : '';
  }
  const configHome = resolveLinuxConfigHome(env, home);
  return configHome ? join(configHome, 'Antigravity') : '';
}

/**
 * Resolves candidate Antigravity Desktop log directories in priority order.
 *
 * On macOS (`darwin`), Electron's `app.getPath('logs')` writes to
 * `~/Library/Logs/Antigravity` rather than `~/Library/Application Support/Antigravity/logs`.
 * The `Library/Logs` directory is always checked first, with `Application Support/.../logs`
 * retained as a fallback for older builds or user-created symlinks.
 */
export function getAntigravityDesktopLogDirs({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  includeLocalAppData = false,
  includeLegacyGemini = false,
} = {}) {
  const out = [];
  const seen = new Set();
  const home = String(homeDir || '').trim();

  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    if (appData) pushUniquePath(out, seen, join(appData, 'Antigravity', 'logs'));
    if (includeLocalAppData) {
      const localAppData = resolveWindowsLocalAppDataDir(env, home);
      if (localAppData) pushUniquePath(out, seen, join(localAppData, 'Antigravity', 'logs'));
    }
  } else if (platform === 'darwin') {
    if (home) {
      pushUniquePath(out, seen, join(home, 'Library', 'Logs', 'Antigravity'));
      pushUniquePath(out, seen, join(home, 'Library', 'Application Support', 'Antigravity', 'logs'));
    }
  } else {
    const configHome = resolveLinuxConfigHome(env, home);
    if (configHome) pushUniquePath(out, seen, join(configHome, 'Antigravity', 'logs'));
  }

  if (includeLegacyGemini) {
    const geminiDir = resolveAntigravityGeminiDir({ env, homeDir: home });
    if (geminiDir) pushUniquePath(out, seen, join(geminiDir, 'antigravity', 'logs'));
  }

  return out;
}

/**
 * Resolves candidate Desktop `language_server.log` file paths in priority order.
 */
export function getAntigravityDesktopLogFiles({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  logFileName = 'language_server.log',
} = {}) {
  return getAntigravityDesktopLogDirs({
    env,
    platform,
    homeDir,
    includeLocalAppData: false,
    includeLegacyGemini: false,
  }).map((dir) => join(dir, logFileName));
}

/**
 * Resolves candidate Antigravity `app_storage.json` paths across Windows, macOS, Linux, and WSL2.
 */
export function getAntigravityAppStoragePaths({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  wslMode = false,
  wslWindowsAppDataPosix = '',
} = {}) {
  const out = [];
  const seen = new Set();
  const home = String(homeDir || '').trim();

  if (env?.ANTIGRAVITY_USER_DATA_DIR) {
    pushUniquePath(out, seen, join(env.ANTIGRAVITY_USER_DATA_DIR, 'app_storage.json'));
  }
  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    if (appData) {
      pushUniquePath(out, seen, join(appData, 'Antigravity', 'app_storage.json'));
      pushUniquePath(out, seen, join(appData, 'Antigravity IDE', 'app_storage.json'));
    }
    return out;
  }
  if (platform === 'darwin') {
    if (home) {
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity IDE', 'app_storage.json')
      );
    }
    return out;
  }
  if (wslMode && wslWindowsAppDataPosix) {
    const cleanPosix = String(wslWindowsAppDataPosix).replace(/\/+$/, '');
    pushUniquePath(out, seen, `${cleanPosix}/Antigravity/app_storage.json`);
    pushUniquePath(out, seen, `${cleanPosix}/Antigravity IDE/app_storage.json`);
  }
  const configHome = resolveLinuxConfigHome(env, home);
  if (configHome) {
    pushUniquePath(out, seen, join(configHome, 'Antigravity', 'app_storage.json'));
    pushUniquePath(out, seen, join(configHome, 'antigravity', 'app_storage.json'));
    pushUniquePath(out, seen, join(configHome, 'Antigravity IDE', 'app_storage.json'));
  }
  return out;
}

/**
 * Resolves static candidate `DevToolsActivePort` paths for Antigravity Desktop / IDE.
 * Dynamic Linux Flatpak / Snap directory scans remain in `window-bridge.mjs` to keep this
 * module strictly I/O-free.
 */
export function getAntigravityDevToolsPortPaths({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const out = [];
  const seen = new Set();
  const home = String(homeDir || '').trim();
  const portableRoot = String(env?.VSCODE_PORTABLE || '').trim();

  if (platform === 'win32') {
    const appData = resolveWindowsAppDataDir(env, home);
    const localAppData = resolveWindowsLocalAppDataDir(env, home);
    if (appData) pushUniquePath(out, seen, join(appData, 'Antigravity', 'DevToolsActivePort'));
    if (localAppData) pushUniquePath(out, seen, join(localAppData, 'Antigravity', 'DevToolsActivePort'));
    if (appData) pushUniquePath(out, seen, join(appData, 'Antigravity IDE', 'DevToolsActivePort'));
    if (localAppData) {
      pushUniquePath(out, seen, join(localAppData, 'Antigravity IDE', 'DevToolsActivePort'));
    }
    if (portableRoot) pushUniquePath(out, seen, join(portableRoot, 'user-data', 'DevToolsActivePort'));
    return out;
  }

  if (platform === 'darwin') {
    if (home) {
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'antigravity', 'DevToolsActivePort')
      );
      pushUniquePath(
        out,
        seen,
        join(home, 'Library', 'Application Support', 'antigravity-ide', 'DevToolsActivePort')
      );
      pushUniquePath(out, seen, join(home, '.config', 'Antigravity', 'DevToolsActivePort'));
      pushUniquePath(out, seen, join(home, '.config', 'Antigravity IDE', 'DevToolsActivePort'));
    }
    if (portableRoot) pushUniquePath(out, seen, join(portableRoot, 'user-data', 'DevToolsActivePort'));
    return out;
  }

  const defaultConfigHome = home ? join(home, '.config') : '';
  const configHome = resolveLinuxConfigHome(env, home);
  if (configHome) {
    pushUniquePath(out, seen, join(configHome, 'Antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(configHome, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(configHome, 'antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(configHome, 'antigravity-ide', 'DevToolsActivePort'));
  }
  if (defaultConfigHome && configHome !== defaultConfigHome) {
    pushUniquePath(out, seen, join(defaultConfigHome, 'Antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(defaultConfigHome, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(defaultConfigHome, 'antigravity', 'DevToolsActivePort'));
    pushUniquePath(out, seen, join(defaultConfigHome, 'antigravity-ide', 'DevToolsActivePort'));
  }
  if (portableRoot) pushUniquePath(out, seen, join(portableRoot, 'user-data', 'DevToolsActivePort'));
  return out;
}

/**
 * Resolves the Antigravity Usage Monitor account-vault base directory.
 *
 * - Override: `USAGE_MONITOR_VAULT_DIR`
 * - Windows:  `%LOCALAPPDATA%\AntigravityUsageMonitor`
 * - macOS:    `~/Library/Application Support/AntigravityUsageMonitor`
 * - Linux:    `${XDG_DATA_HOME:-~/.local/share}/AntigravityUsageMonitor`
 */
export function getUsageMonitorVaultBaseDir({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const customDir = String(env?.USAGE_MONITOR_VAULT_DIR || '').trim();
  if (customDir) return customDir;
  const home = String(homeDir || '').trim();
  if (platform === 'darwin') {
    return home ? join(home, 'Library', 'Application Support', 'AntigravityUsageMonitor') : '';
  }
  if (platform === 'win32') {
    const localAppData = resolveWindowsLocalAppDataDir(env, home);
    return localAppData ? join(localAppData, 'AntigravityUsageMonitor') : '';
  }
  const dataHome = resolveLinuxDataHome(env, home);
  return dataHome ? join(dataHome, 'AntigravityUsageMonitor') : '';
}
