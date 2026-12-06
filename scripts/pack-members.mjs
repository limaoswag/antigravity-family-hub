/**
 * 一键按家庭成员名单生成专属 ZIP 安装包（兼容 Windows / macOS 解压即用）
 * 并同步生成服务端 server/config.json。
 *
 * 用法：
 *   node scripts/pack-members.mjs
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_SRC = path.join(ROOT, 'plugin-src');
const MEMBERS_CFG_PATH = path.join(ROOT, 'members-config.json');
const SERVER_CFG_PATH = path.join(ROOT, 'server', 'config.json');
const DIST_DIR = path.join(ROOT, 'dist-zips');

const EXCLUDE_DIRS = new Set(['.git', 'node_modules', 'test']);
const EXCLUDE_FILES = new Set(['.family-report-status.json', 'family-report.json']);

function ensureDefaultMembersConfig() {
  if (fs.existsSync(MEMBERS_CFG_PATH)) {
    return JSON.parse(fs.readFileSync(MEMBERS_CFG_PATH, 'utf8'));
  }
  const randHex = (n) => crypto.randomBytes(n).toString('hex');
  const cfg = {
    serverUrl: 'https://monitor.example.com',
    dashboardPassword: `agy-${randHex(6)}`,
    sessionSecret: randHex(24),
    intervalSec: 300,
    members: [
      { id: 'm1', name: '成员1-管理员', token: `fam_${randHex(18)}` },
      { id: 'm2', name: '成员2', token: `fam_${randHex(18)}` },
      { id: 'm3', name: '成员3', token: `fam_${randHex(18)}` },
      { id: 'm4', name: '成员4', token: `fam_${randHex(18)}` },
      { id: 'm5', name: '成员5', token: `fam_${randHex(18)}` },
      { id: 'm6', name: '成员6', token: `fam_${randHex(18)}` },
    ],
  };
  fs.writeFileSync(MEMBERS_CFG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  console.log(`[init] 已生成默认配置: ${MEMBERS_CFG_PATH}`);
  return cfg;
}

function writeServerConfig(cfg) {
  const serverCfg = {
    host: '127.0.0.1',
    port: 7870,
    dbPath: '/opt/agy-family-hub/data/family-monitor.db',
    dashboardPassword: cfg.dashboardPassword,
    sessionSecret: cfg.sessionSecret || crypto.randomBytes(24).toString('hex'),
    members: cfg.members.map((m) => ({
      id: m.id,
      name: m.name,
      token: m.token,
    })),
  };
  fs.writeFileSync(SERVER_CFG_PATH, JSON.stringify(serverCfg, null, 2), 'utf8');
  console.log(`[sync] 已同步服务端配置: ${SERVER_CFG_PATH}`);
}

function copyFilteredPlugin(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      copyFilteredPlugin(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
    } else if (entry.isFile()) {
      if (EXCLUDE_FILES.has(entry.name)) continue;
      fs.copyFileSync(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
    }
  }
}

function zipWithPosixPaths(stageRoot, outZipPath) {
  if (fs.existsSync(outZipPath)) fs.unlinkSync(outZipPath);
  if (process.platform === 'win32') {
    // 使用 .NET ZipFile 手动写入 POSIX '/' 路径，确保 macOS 与 Windows 解压 100% 兼容
    const psScript = `
      Add-Type -AssemblyName System.IO.Compression
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $src = '${stageRoot.replace(/'/g, "''")}'
      $out = '${outZipPath.replace(/'/g, "''")}'
      $zip = [System.IO.Compression.ZipFile]::Open($out, [System.IO.Compression.ZipArchiveMode]::Create)
      try {
        $baseLen = $src.TrimEnd('\\','/').Length + 1
        Get-ChildItem -LiteralPath $src -Recurse -File | ForEach-Object {
          $rel = $_.FullName.Substring($baseLen).Replace('\\', '/')
          [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
      } finally {
        $zip.Dispose()
      }
    `;
    execFileSync('powershell', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
  } else {
    execFileSync('zip', ['-qr', outZipPath, 'usage-monitor'], { cwd: stageRoot, stdio: 'inherit' });
  }
}

function safeFileSegment(str) {
  return String(str || 'member').replace(/[<>:"/\\|?*\s]+/g, '_');
}

function main() {
  const cfg = ensureDefaultMembersConfig();
  writeServerConfig(cfg);
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const tmpStageBase = path.join(ROOT, '.tmp-pack');
  fs.rmSync(tmpStageBase, { recursive: true, force: true });

  try {
    for (const m of cfg.members) {
      const stageRoot = path.join(tmpStageBase, m.id);
      const pluginDir = path.join(stageRoot, 'usage-monitor');
      copyFilteredPlugin(PLUGIN_SRC, pluginDir);

      const reportCfg = {
        enabled: true,
        serverUrl: String(cfg.serverUrl || '').replace(/\/+$/, ''),
        memberName: m.name,
        memberToken: m.token,
        intervalSec: Number(cfg.intervalSec) || 300,
        deviceLabel: '',
      };
      fs.writeFileSync(
        path.join(pluginDir, 'family-report.json'),
        JSON.stringify(reportCfg, null, 2),
        'utf8'
      );

      const zipName = `usage-monitor-${safeFileSegment(m.id)}-${safeFileSegment(m.name)}.zip`;
      const outZip = path.join(DIST_DIR, zipName);
      zipWithPosixPaths(stageRoot, outZip);
      const sizeKb = (fs.statSync(outZip).size / 1024).toFixed(1);
      console.log(`[pack] ${zipName} (${sizeKb} KB)`);
    }
  } finally {
    fs.rmSync(tmpStageBase, { recursive: true, force: true });
  }

  console.log(`\n全部打包完成！输出目录: ${DIST_DIR}`);
}

main();
