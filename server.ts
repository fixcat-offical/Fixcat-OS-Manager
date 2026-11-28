import express from 'express';
import http from 'http';
import https from 'https';
import os from 'os';
import fs from 'fs';
import path from 'path';
import net from 'net';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { exec, execSync, spawn } from 'child_process';
import { registerInstallerRoutes, getInstallerScript, getModuleImages } from './installer.ts';
import { registerHardwareRoutes } from './hardware.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Port is configurable: env PORT (set by installer's systemd unit / .env override)
const PORT = Number(process.env.PORT) || 3000;
const BIND_HOST = process.env.FIXCAT_BIND_HOST || '0.0.0.0';

app.set('query parser', 'simple');
app.set('trust proxy', false);
app.use(express.json({ limit: '1mb', inflate: false }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// Ensure local data directory for Auth database
// Overridable via FIXCAT_DATA_DIR so the installer can point to /opt/fixcat-os-manager/data
const dataDir = process.env.FIXCAT_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
try { fs.chmodSync(dataDir, 0o700); } catch { /* unsupported filesystem */ }
const usersDbFile = path.join(dataDir, 'users.json');
const setupTokenFile = path.join(dataDir, 'setup-token');

function savePrivateJson(file: string, value: unknown): void {
  const tempFile = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(value, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try { fs.chmodSync(tempFile, 0o600); } catch { /* unsupported filesystem */ }
  fs.renameSync(tempFile, file);
}

function secureExistingDataFiles(): void {
  for (const file of ['users.json', 'settings.json', 'nodes.json', 'ports.json', 'rdp-credentials.json']) {
    const fullPath = path.join(dataDir, file);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isFile() && !stat.isSymbolicLink()) fs.chmodSync(fullPath, 0o600);
    } catch { /* unsupported filesystem */ }
  }
}
secureExistingDataFiles();

interface UserRecord {
  username: string;
  passwordHash: string;
  createdAt: string;
  role?: 'admin' | 'user';
  status?: 'active' | 'disabled';
  lastLoginAt?: string;
}

const appVersion = '2.8.0';

// Multi-session support: token -> username
const sessions = new Map<string, string>();
const sessionExpiresAt = new Map<string, number>();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 8;
setInterval(() => {
  const now = Date.now();
  for (const [token, expiry] of sessionExpiresAt) {
    if (expiry <= now) {
      sessions.delete(token);
      sessionExpiresAt.delete(token);
    }
  }
  for (const [ip, attempt] of loginAttempts) {
    if (attempt.resetAt <= now) loginAttempts.delete(ip);
  }
}, LOGIN_WINDOW_MS).unref();

function getUsers(): UserRecord[] {
  if (!fs.existsSync(usersDbFile)) return [];
  const parsed: unknown = JSON.parse(fs.readFileSync(usersDbFile, 'utf-8'));
  if (!Array.isArray(parsed) || parsed.some((user) =>
    !user || typeof user.username !== 'string' || typeof user.passwordHash !== 'string'
  )) {
    throw new Error('База пользователей повреждена; регистрация заблокирована до восстановления.');
  }
  return parsed as UserRecord[];
}

function saveUsers(users: UserRecord[]) {
  savePrivateJson(usersDbFile, users);
}

function ensureFirstRunSetupToken(): void {
  if (getUsers().length > 0) {
    try {
      const stat = fs.lstatSync(setupTokenFile);
      if (stat.isFile() && !stat.isSymbolicLink()) fs.unlinkSync(setupTokenFile);
    } catch { /* token file does not exist */ }
    return;
  }

  let token = '';
  try {
    const stat = fs.lstatSync(setupTokenFile);
    if (stat.isFile() && !stat.isSymbolicLink()) token = fs.readFileSync(setupTokenFile, 'utf-8').trim();
    else fs.unlinkSync(setupTokenFile);
  } catch { /* create a new first-run token */ }
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(setupTokenFile, token, { encoding: 'utf-8', mode: 0o600 });
    try { fs.chmodSync(setupTokenFile, 0o600); } catch { /* unsupported filesystem */ }
  }
  console.warn(`[Fixcat OS Manager] First-run setup token (read from ${setupTokenFile}): ${token}`);
}

function hashPassword(pass: string, salt = crypto.randomBytes(16).toString('hex')): string {
  const hash = crypto.scryptSync(pass, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
const DUMMY_PASSWORD_HASH = hashPassword('fixcat-invalid-login-dummy');

function verifyPassword(pass: string, stored: string): { valid: boolean; needsUpgrade: boolean } {
  if (typeof stored !== 'string') return { valid: false, needsUpgrade: false };
  if (stored.startsWith('scrypt$')) {
    const [, salt, expectedHex] = stored.split('$');
    if (!salt || !/^[a-f0-9]{32}$/i.test(salt) || !expectedHex || !/^[a-f0-9]{128}$/i.test(expectedHex)) {
      return { valid: false, needsUpgrade: false };
    }
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = crypto.scryptSync(pass, salt, expected.length);
    return { valid: crypto.timingSafeEqual(actual, expected), needsUpgrade: false };
  }

  // Upgrade hashes created by older releases after a successful login.
  const legacy = crypto.createHash('sha256').update(pass + 'fixcat-salt-2026').digest('hex');
  const valid = stored.length === legacy.length &&
    crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(legacy));
  return { valid, needsUpgrade: valid };
}

function validPassword(password: unknown): password is string {
  return typeof password === 'string' && password.length >= 8 && password.length <= 256;
}

// Resolve the currently logged-in username from the Authorization header
function bearerTokenFromReq(req: any): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header);
  return match?.[1] || null;
}

function currentUserFromReq(req: any): string | null {
  const tokenHeader = bearerTokenFromReq(req);
  if (!tokenHeader) return null;
  const expiry = sessionExpiresAt.get(tokenHeader);
  if (!expiry || expiry <= Date.now()) {
    sessions.delete(tokenHeader);
    sessionExpiresAt.delete(tokenHeader);
    return null;
  }
  return sessions.get(tokenHeader) || null;
}

function createSession(token: string, username: string): void {
  sessions.set(token, username);
  sessionExpiresAt.set(token, Date.now() + SESSION_TTL_MS);
}

function deleteSession(token: string): void {
  sessions.delete(token);
  sessionExpiresAt.delete(token);
}

function revokeUserSessions(username: string, exceptToken?: string): void {
  for (const [token, sessionUsername] of sessions) {
    if (sessionUsername === username && token !== exceptToken) deleteSession(token);
  }
}

// API key grants full admin access over HTTP (used by remote panel nodes)
function isApiKeyAuthorized(req: any): boolean {
  if (!appConfig.apiKey) return false;
  const provided = req.headers['x-fixcat-api-key'] || req.headers['x-api-key'] || bearerTokenFromReq(req);
  if (typeof provided !== 'string') return false;
  const providedBytes = Buffer.from(provided);
  const expectedBytes = Buffer.from(appConfig.apiKey);
  if (providedBytes.length !== expectedBytes.length) return false;
  return crypto.timingSafeEqual(providedBytes, expectedBytes);
}

function isAdminRequest(req: any): boolean {
  if (isApiKeyAuthorized(req)) return true;
  const username = currentUserFromReq(req);
  if (!username) return false;
  const user = getUsers().find((u) => u.username === username);
  return Boolean(user && (user.role || 'admin') === 'admin' && (user.status || 'active') === 'active');
}

function publicConfig(includeAdminFields = false): Record<string, any> {
  const { apiKey: _apiKey, ...safeConfig } = appConfig;
  if (includeAdminFields) return safeConfig;
  delete safeConfig.dockerSocketPath;
  delete safeConfig.dockerTcpHost;
  return safeConfig;
}

// Resolve whether current request holds a real user session even if API key present
function sessionUserFromReq(req: any): string | null {
  const tokenHeader = bearerTokenFromReq(req);
  if (!tokenHeader) return null;
  const u = sessions.get(tokenHeader);
  return u || null;
}

// Auth middleware for protected APIs (session OR panel API key)
function requireAuth(req: any, res: any, next: () => void) {
  if (isApiKeyAuthorized(req)) {
    (req as any).username = 'api-key';
    return next();
  }
  const username = currentUserFromReq(req);
  if (!username) {
    return res.status(401).json({ error: 'Не авторизован. Выполните вход заново.' });
  }
  const user = getUsers().find((u) => u.username === username);
  if (!user || (user.status || 'active') !== 'active') {
    const token = bearerTokenFromReq(req);
    if (token) deleteSession(token);
    return res.status(401).json({ error: 'Учётная запись отключена. Выполните вход заново.' });
  }
  (req as any).username = username;
  next();
}

// Require admin role for user-management APIs (API key passes as admin)
export function requireAdmin(req: any, res: any, next: () => void) {
  if (isApiKeyAuthorized(req)) {
    (req as any).username = 'api-key';
    return next();
  }
  const username = currentUserFromReq(req);
  if (!username) return res.status(401).json({ error: 'Не авторизован.' });
  const user = getUsers().find((u) => u.username === username);
  if (!user || (user.status || 'active') !== 'active') {
    revokeUserSessions(username);
    return res.status(401).json({ error: 'Учётная запись отключена. Выполните вход заново.' });
  }
  if ((user.role || 'admin') !== 'admin') {
    return res.status(403).json({ error: 'Требуются права администратора.' });
  }
  (req as any).username = username;
  next();
}

// In-memory event journal (last 150 events)
interface EventEntry {
  timestamp: string;
  type: string;
  message: string;
  container?: string;
  id?: string;
}

const eventLog: EventEntry[] = [];

export function recordEvent(type: string, message: string, container?: string, id?: string) {
  if (appConfig && appConfig.enableEventJournal === false) return;
  const entry: EventEntry = { timestamp: new Date().toISOString(), type, message };
  if (container) entry.container = container;
  if (id) entry.id = id;
  eventLog.unshift(entry);
  if (eventLog.length > 150) eventLog.length = 150;
}

// In-memory telemetry history for real system charts
interface MetricPoint {
  timestamp: string;
  time: string;
  hostCpu: number;
  hostRam: number;
  gpuUsage?: (number | null)[];
  containers: Record<string, { cpu: number; ramMb: number }>;
}

const telemetryHistory: MetricPoint[] = [];
const MAX_HISTORY = 40;
let previousHostCpu: { idle: number; total: number } | null = null;

function getHostCpuPercent(): number {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
  }
  const previous = previousHostCpu;
  previousHostCpu = { idle, total };
  if (!previous) return 0;
  const idleDelta = idle - previous.idle;
  const totalDelta = total - previous.total;
  if (totalDelta <= 0) return 0;
  return Number((Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100))).toFixed(1));
}

// User / Host configuration (persisted to settings.json)
const DEFAULT_APP_CONFIG: Record<string, any> = {
  hostIp: 'localhost',
  dockerSocketPath: '/var/run/docker.sock',
  dockerTcpHost: '',
  autoDetectNoVnc: true,
  // ---- extended panel settings ----
  panelTitle: 'Fixcat OS Manager',
  language: 'ru',
  theme: 'dark',
  compactMode: false,
  animationsEnabled: true,
  maxHistoryPoints: 40,
  enableEventJournal: true,
  enableGpuTelemetry: true,
  statsEnabled: true,
  enableAutoUpdateCheck: true,
  updateChannel: 'main',
  logLevel: 'info',
  novncScaleMode: 'fit',
  autoOpenNovnc: true,
  defaultRestartPolicy: 'no',
  defaultResolution: '1920x1080',
  defaultRamMb: 2048,
  defaultCpuCores: 2,
  defaultOsTemplate: 'ubuntu',
  swapAutoCleanup: false,
  backupRetentionDays: 7,
  networkPollingEnabled: true,
  apiKey: '',
};
let appConfig: Record<string, any> = { ...DEFAULT_APP_CONFIG };

function isValidConfigValue(key: string, value: unknown): boolean {
  if (!Object.hasOwn(DEFAULT_APP_CONFIG, key)) return false;
  if (typeof DEFAULT_APP_CONFIG[key] === 'boolean') return typeof value === 'boolean';
  if (typeof DEFAULT_APP_CONFIG[key] === 'number') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return false;
    if (key === 'maxHistoryPoints') return value >= 5 && value <= 200;
    if (key === 'defaultRamMb') return value >= 256 && value <= 262144;
    if (key === 'defaultCpuCores') return value >= 1 && value <= 128;
    if (key === 'backupRetentionDays') return value >= 1 && value <= 3650;
    return false;
  }
  if (typeof value !== 'string' || value.length > 255 || /[\0\r\n]/.test(value)) return false;

  const enums: Record<string, string[]> = {
    language: ['ru', 'en', 'uk'],
    theme: ['dark', 'light', 'auto'],
    updateChannel: ['main', 'dev', 'nightly'],
    logLevel: ['debug', 'info', 'warn', 'error'],
    novncScaleMode: ['fit', 'scale', 'remote'],
    defaultRestartPolicy: ['no', 'always', 'unless-stopped', 'on-failure'],
    defaultResolution: ['1920x1080', '1600x900', '1280x720', '1024x768'],
    defaultOsTemplate: ['ubuntu', 'debian', 'kali', 'alpine', 'windows-xp', 'windows-7', 'windows-8', 'windows-10', 'windows-11'],
  };
  if (enums[key]) return enums[key].includes(value);
  if (key === 'hostIp') return /^[a-zA-Z0-9.[\]:_-]{1,255}$/.test(value);
  if (key === 'dockerSocketPath') return value.startsWith('/') && !value.split('/').includes('..');
  if (key === 'dockerTcpHost') {
    if (!value) return true;
    try {
      const url = new URL(value);
      return url.protocol === 'tcp:' && !!url.hostname && !url.username && !url.password &&
        !url.search && !url.hash && (!url.port || (Number(url.port) >= 1 && Number(url.port) <= 65535));
    } catch {
      return false;
    }
  }
  if (key === 'apiKey') return /^[a-f0-9]{48,256}$/i.test(value);
  if (key === 'panelTitle') return value.trim().length > 0 && value.length <= 80;
  return value.length <= 255;
}

function applyConfigPatch(input: unknown, allowApiKey: boolean): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Конфигурация должна быть JSON-объектом.';
  const entries = Object.entries(input as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (!Object.hasOwn(DEFAULT_APP_CONFIG, key)) return `Неизвестный параметр конфигурации: ${key}`;
    if (key === 'apiKey' && !allowApiKey) continue;
    if (!isValidConfigValue(key, value)) return `Некорректное значение параметра «${key}».`;
  }
  for (const [key, value] of entries) {
    if (key === 'apiKey' && !allowApiKey) continue;
    appConfig[key] = value;
  }
  return null;
}

const settingsFile = path.join(dataDir, 'settings.json');
const rdpCredentialsFile = path.join(dataDir, 'rdp-credentials.json');

interface RdpCredential {
  username: string;
  password: string;
  port: number;
  createdAt: string;
}

const rdpCredentials = new Map<string, RdpCredential>();

function loadRdpCredentials(): void {
  try {
    if (!fs.existsSync(rdpCredentialsFile)) return;
    const parsed = JSON.parse(fs.readFileSync(rdpCredentialsFile, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [id, value] of Object.entries(parsed)) {
      const record = value as any;
      if (/^[a-f0-9]{12,64}$/i.test(id) &&
          typeof record?.username === 'string' &&
          typeof record?.password === 'string' &&
          /^[a-f0-9]{48}$/i.test(record.password) &&
          Number.isInteger(record.port) && record.port >= 1 && record.port <= 65535) {
        rdpCredentials.set(id, {
          username: record.username,
          password: record.password,
          port: record.port,
          createdAt: String(record.createdAt || ''),
        });
      }
    }
  } catch {
    // Invalid credentials file is not used.
  }
}

function saveRdpCredentials(): void {
  savePrivateJson(rdpCredentialsFile, Object.fromEntries(rdpCredentials));
}

function findRdpCredentialId(containerSelector: string): string | null {
  if (rdpCredentials.has(containerSelector)) return containerSelector;
  for (const id of rdpCredentials.keys()) {
    if (id.startsWith(containerSelector) || containerSelector.startsWith(id)) return id;
  }
  return null;
}

function deleteRdpCredential(containerSelector: string): boolean {
  const id = findRdpCredentialId(containerSelector);
  return id ? rdpCredentials.delete(id) : false;
}

function loadAppConfig() {
  try {
    if (fs.existsSync(settingsFile)) {
      const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [key, value] of Object.entries(saved)) {
          if (isValidConfigValue(key, value)) appConfig[key] = value;
        }
      }
    }
  } catch {
    // Reset to defaults on corrupt file
  }
  if (!appConfig.apiKey) {
    appConfig.apiKey = crypto.randomBytes(24).toString('hex');
    saveAppConfig();
  }
}

function saveAppConfig() {
  savePrivateJson(settingsFile, appConfig);
}

loadAppConfig();
loadRdpCredentials();
ensureFirstRunSetupToken();

// Map OS image → internal noVNC web port + VNC port
function getImagePorts(image: string): { web: number; vnc: number } {
  const i = image.toLowerCase();
  if (i.includes('accetto')) return { web: 6901, vnc: 5901 };
  if (i.includes('kasmweb')) return { web: 6901, vnc: 5901 };
  if (i.includes('webtop')) return { web: 3000, vnc: 5900 };
  if (i.includes('dockur')) return { web: 8006, vnc: 5900 };
  return { web: 80, vnc: 5900 }; // generic VNC fallback
}

// Helper to query real GPU stats via nvidia-smi with Intel iGPU fallback
interface GpuInfo {
  id: number;
  name: string;
  usagePercent: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  vramPercent: number | null;
  temperatureC: number | null;
  powerWatts: number | null;
  driverVersion?: string;
}

const INTEL_IGPU_ARCH: Record<string, string> = {
  'Sandy Bridge':  'Intel HD Graphics (Sandy Bridge)',
  'Ivy Bridge':    'Intel HD Graphics 4000',
  'Haswell':       'Intel HD Graphics 4600',
  'Broadwell':     'Intel HD Graphics 5300/5500/6000',
  'Skylake':       'Intel HD Graphics 530',
  'Kaby Lake':     'Intel UHD Graphics 620',
  'Coffee Lake':   'Intel UHD Graphics 630',
  'Amber Lake':    'Intel UHD Graphics 620',
  'Whiskey Lake':  'Intel UHD Graphics 620',
  'Comet Lake':    'Intel UHD Graphics 630',
  'Ice Lake':      'Intel Iris Plus Graphics G4/G7',
  'Tiger Lake':    'Intel Iris Xe Graphics',
  'Alder Lake':    'Intel UHD Graphics 730/770',
  'Raptor Lake':   'Intel UHD Graphics 730/770',
  'Meteor Lake':   'Intel Arc Graphics',
  'Arrow Lake':    'Intel Arc Graphics',
  'Lunar Lake':    'Intel Arc Graphics 140V',
};

function readIntelGpuArch(): string | null {
  try {
    const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf-8');
    const m = cpuinfo.match(/^model name\s*:\s*(.+)$/mi);
    if (!m) return null;
    const name = m[1];
    for (const arch of Object.keys(INTEL_IGPU_ARCH)) {
      if (name.includes(arch)) return arch;
    }
  } catch {}
  return null;
}

function getIntelGpuInfo(): GpuInfo[] {
  const arch = readIntelGpuArch();
  if (!arch) return [];
  const gpuName = INTEL_IGPU_ARCH[arch];

  // Try to find DRM card path (e.g. /sys/class/drm/card0/device/)
  let drmBase = '';
  try {
    const cards = fs.readdirSync('/sys/class/drm');
    for (const c of cards) {
      if (!c.startsWith('card') || c.includes('-')) continue;
      const uevent = `/sys/class/drm/${c}/device/uevent`;
      try {
        const uev = fs.readFileSync(uevent, 'utf-8');
        if (uev.includes('8086')) { drmBase = `/sys/class/drm/${c}/device`; break; }
      } catch {}
    }
  } catch {}

  // Do not infer utilization, GPU temperature, or VRAM from CPU frequency/coretemp/RAM.
  // Those are not GPU utilization metrics. Require a real Intel DRM device and
  // report unavailable metrics as null instead of fabricating zero/default values.
  if (!drmBase) return [];

  // Driver version from /sys
  let driverVersion = '';
  try {
    driverVersion = fs.readFileSync(`${drmBase}/driver/module/version`, 'utf-8').trim();
  } catch {}

  return [{
    id: 0,
    name: gpuName,
    usagePercent: null,
    vramUsedMb: null,
    vramTotalMb: null,
    vramPercent: null,
    temperatureC: null,
    powerWatts: null,
    driverVersion: driverVersion || undefined,
  }];
}

function getGpuStats(): Promise<GpuInfo[]> {
  return new Promise((resolve) => {
    exec(
      'nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits',
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (!err && stdout) {
          const lines = stdout.trim().split('\n');
          const gpus: GpuInfo[] = lines.map((line, idx) => {
            const parts = line.split(',').map((s) => s.trim());
            const index = parseInt(parts[0], 10) || idx;
            const name = parts[1] || `NVIDIA GPU ${idx}`;
            const parseMetric = (value: string | undefined): number | null => {
              if (!value || !/^\d+(?:\.\d+)?$/.test(value)) return null;
              const parsed = Number(value);
              return Number.isFinite(parsed) ? parsed : null;
            };
            const util = parseMetric(parts[2]);
            const memUsed = parseMetric(parts[3]);
            const memTotal = parseMetric(parts[4]);
            const temp = parseMetric(parts[5]);
            const power = parseMetric(parts[6]);

            return {
              id: index,
              name,
              usagePercent: util,
              vramUsedMb: memUsed,
              vramTotalMb: memTotal,
              vramPercent: memUsed !== null && memTotal !== null && memTotal > 0
                ? Number(((memUsed / memTotal) * 100).toFixed(1))
                : null,
              temperatureC: temp,
              powerWatts: power,
            };
          });
          return resolve(gpus);
        }

        // No NVIDIA — try Intel iGPU
        const intelGpus = getIntelGpuInfo();
        resolve(intelGpus);
      }
    );
  });
}

// Helper to check if a TCP port is free on host (real connect probe; bind-probe
// lies inside proot/virtualized environments)
function isPortAvailable(port: number): Promise<boolean> {
  const hosts = new Set<string>(['127.0.0.1']);
  const ifs = os.networkInterfaces();
  for (const key of Object.keys(ifs)) {
    for (const a of ifs[key] || []) {
      if (a.family === 'IPv4' && !a.internal && a.address) hosts.add(a.address);
    }
  }
  return new Promise((resolve) => {
    let pending = hosts.size;
    let busy = false;
    if (pending === 0) return resolve(true);
    for (const host of hosts) {
      const sock = net.connect({ port, host });
      let settled = false;
      const finish = (free: boolean) => {
        if (settled) return;
        settled = true;
        if (!free) busy = true;
        sock.destroy();
        if (--pending === 0) resolve(!busy);
      };
      sock.setTimeout(400);
      sock.once('connect', () => finish(false));
      sock.once('error', () => finish(true));
      sock.once('timeout', () => finish(true));
    }
  });
}

async function getAvailablePort(desiredPort: number, maxPort = 65535): Promise<number> {
  let port = Math.max(1024, desiredPort);
  while (port <= maxPort && port <= 65535) {
    const free = await isPortAvailable(port);
    if (free) {
      return port;
    }
    port++;
  }
  throw new Error(`Не удалось найти свободный порт начиная с ${desiredPort}.`);
}

function isValidContainerSelector(selector: string): boolean {
  return /^[a-fA-F0-9]{12,64}$/.test(selector) ||
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(selector);
}

const LINUX_RDP_USERS: Record<string, string> = { ubuntu: 'headless', debian: 'abc', kali: 'kasm_user' };

async function bootstrapLinuxRdp(containerId: string, osType: string, password: string): Promise<void> {
  const user = LINUX_RDP_USERS[osType];
  if (!user) return;
  const script = [
    'set -e',
    'export DEBIAN_FRONTEND=noninteractive',
    'apt-get update -qq',
    'apt-get install -y -qq xrdp',
    `echo "${user}:${password}" | chpasswd`,
    'service xrdp-sesman start',
    'service xrdp start',
  ].join(' && ');
  try {
    const execRes = await queryDockerSocket(`/containers/${containerId}/exec`, 'POST', {
      User: '0',
      AttachStdout: false,
      AttachStderr: false,
      Tty: false,
      Cmd: ['bash', '-c', script],
    });
    const execId = execRes.data?.Id;
    if (execId) {
       await queryDockerSocket(`/exec/${execId}/start`, 'POST', { Detach: true, Tty: false });
    }
  } catch (err) {
    console.error('linux-rdp-bootstrap:', err);
    recordEvent('rdp-bootstrap', `Не удалось подготовить RDP для контейнера ${containerId.slice(0, 12)}`);
  }
}

// Helper to query Docker Unix socket or TCP Host
function queryDockerSocket(pathStr: string, method = 'GET', postData?: any, timeoutMs = 30000): Promise<{ statusCode: number; data: any }> {
  return new Promise((resolve, reject) => {
    const isTcp = appConfig.dockerTcpHost && appConfig.dockerTcpHost.startsWith('tcp://');
    let options: http.RequestOptions;

    if (isTcp) {
      const url = new URL(appConfig.dockerTcpHost.replace('tcp://', 'http://'));
      options = {
        hostname: url.hostname,
        port: url.port || 2375,
        path: pathStr,
        method: method,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Fixcat-OS-Manager/2.5',
        },
      };
    } else {
      options = {
        socketPath: appConfig.dockerSocketPath,
        path: pathStr,
        method: method,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Fixcat-OS-Manager/2.5',
        },
      };
    }

    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        let parsedData = body;
        try {
          parsedData = JSON.parse(body);
        } catch {
          // Plain text response
        }
        resolve({ statusCode: res.statusCode || 500, data: parsedData });
      });
    });

    req.on('error', (err) => {
      reject(err);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Таймаут Docker API (${timeoutMs} мс)`)));

    if (postData) {
      req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
    }

    req.end();
  });
}

// Helper: Inspect Docker container ports and OS type
function detectOSAndVnc(container: any) {
  const name = (container.Names?.[0] || container.Id.slice(0, 12)).replace('/', '');
  const image = (container.Image || '').toLowerCase();
  const lowerName = name.toLowerCase();

  let type = 'linux';
  let displayName = 'Generic Linux OS';
  let distro = 'Linux';
  let version = 'Latest';
  let icon = 'linux';
  let desktopEnv = 'GUI';
  let vncPath = '/vnc.html?autoplay=true&reconnect=true';
  let resolution = '1920x1080';
  let description = 'Контейнер с графическим окружением';

  const labelOs = (container.Labels && (container.Labels['io.fixcat.os'] || container.Labels['fixcat.os'])) || '';
  const containerEnv: string[] = Array.isArray(container.Config?.Env) ? container.Config.Env : [];
  if (labelOs === 'windows' || ['windows-xp', 'windows-7', 'windows-8', 'windows-10', 'windows-11'].includes(labelOs) || image.includes('windows') || lowerName.includes('windows') || lowerName.includes('winxp')) {
    const versionTag = (containerEnv.find((e) => e.startsWith('VERSION=')) || '').split('=')[1] || '';
    if (labelOs === 'windows-11' || versionTag === '11') {
      type = 'windows-11';
      displayName = 'Windows 11 Pro';
      distro = 'Windows';
      version = '11 24H2';
      icon = 'windows-11';
      desktopEnv = 'Modern UI (Fluent)';
    } else if (labelOs === 'windows-10' || versionTag === '10') {
      type = 'windows-10';
      displayName = 'Windows 10 Pro';
      distro = 'Windows';
      version = '10 22H2';
      icon = 'windows-10';
      desktopEnv = 'Modern UI';
    } else if (labelOs === 'windows-8' || versionTag === '8e') {
      type = 'windows-8';
      displayName = 'Windows 8.1 Enterprise';
      distro = 'Windows';
      version = '8.1';
      icon = 'windows-8';
      desktopEnv = 'Modern UI (Metro)';
    } else if (labelOs === 'windows-7' || versionTag === '7u') {
      type = 'windows-7';
      displayName = 'Windows 7 Ultimate';
      distro = 'Windows';
      version = '7 SP1';
      icon = 'windows-7';
      desktopEnv = 'Aero / Basic';
    } else if (labelOs === 'windows-xp' || versionTag === 'xp') {
      type = 'windows-xp';
      displayName = 'Windows XP Professional SP3';
      distro = 'Windows';
      version = 'XP SP3';
      icon = 'windows-xp';
      desktopEnv = 'Luna Shell';
    } else {
      type = 'windows';
      displayName = 'Windows VM (dockur)';
      distro = 'Windows';
      version = 'Latest';
      icon = 'windows';
      desktopEnv = 'Desktop';
    }
    vncPath = '/';
    resolution = '1024x768';
    description = 'Windows в контейнере dockur со встроенным noVNC-просмотрщиком (порт 8006). ISO скачивается при первом запуске.';
  } else if (image.includes('ubuntu') || labelOs === 'ubuntu' || lowerName.includes('ubuntu')) {
    type = 'ubuntu';
    displayName = 'Ubuntu 24.04 LTS (XFCE)';
    distro = 'Ubuntu';
    version = '24.04 LTS';
    icon = 'ubuntu';
    desktopEnv = 'XFCE4';
    vncPath = image.includes('accetto') ? '/vnc.html?password=headless' : '/vnc.html?autoplay=true&reconnect=true';
    description = 'Настольный Ubuntu с XFCE и доступом через noVNC (логин/пароль: headless).';
  } else if (image.includes('debian') || lowerName.includes('debian')) {
    type = 'debian';
    displayName = 'Debian 12 Bookworm XFCE';
    distro = 'Debian';
    version = '12';
    icon = 'debian';
    desktopEnv = 'XFCE4';
    vncPath = '/';
    description = 'Надежная операционная система Debian Linux';
  } else if (image.includes('kali') || lowerName.includes('kali')) {
    type = 'kali';
    displayName = 'Kali Linux GUI Workstation';
    distro = 'Kali';
    version = 'Rolling';
    icon = 'kali';
    desktopEnv = 'XFCE4';
    if (image.includes('kasmweb')) vncPath = '/vnc.html?autoconnect=1&resize=scale&password=vncpasswd';
    description = 'Специализированная ОС для аудита и информационной безопасности';
  } else if (image.includes('alpine') || lowerName.includes('alpine')) {
    type = 'alpine';
    displayName = 'Alpine Linux Light Desktop';
    distro = 'Alpine';
    version = '3.19';
    icon = 'alpine';
    desktopEnv = 'Openbox / KDE';
    vncPath = '/';
    description = 'Минималистичный дистрибутив с низким потреблением RAM';
  }

  let noVncPort: number | null = null;
  const ports = container.Ports || [];
  const rdpPort = Array.isArray(ports)
    ? ports.find((port: any) => port.PrivatePort === 3389 && port.PublicPort)?.PublicPort || null
    : null;

  if (Array.isArray(ports)) {
    const candidates = [80, 6080, 6081, 6082, 3000, 3001, 3002, 3003, 6901, 8006, 8007, 8080];
    for (const cand of candidates) {
      const p = ports.find((pt: any) => pt.PublicPort === cand || pt.PrivatePort === cand);
      if (p && p.PublicPort) {
        noVncPort = p.PublicPort;
        break;
      }
    }
    if (!noVncPort) {
      const anyPort = ports.find((pt: any) => pt.PublicPort && pt.PublicPort !== 5900 && pt.PublicPort !== 22);
      if (anyPort) {
        noVncPort = anyPort.PublicPort;
      }
    }
  }

  const host = appConfig.hostIp || 'localhost';
  const vncUrl = noVncPort ? `http://${host}:${noVncPort}${vncPath}` : null;

  return {
    type,
    displayName,
    distro,
    version,
    icon,
    desktopEnv,
    noVncPort,
    rdpPort,
    vncPath,
    vncUrl,
    resolution,
    description,
  };
}

// ==================== Container Port Placeholder ====================
// Stopped containers keep their published port "occupied". A tiny placeholder
// HTTP server answers on that port with a "container temporarily stopped" page,
// so a direct visit to http://host:PORT never shows a dead connection.
interface PortRegistryEntry { name: string; port: number; restart: string; managed: boolean }

const portRegistry = new Map<string, PortRegistryEntry>();
let portRegistryLoaded = false;

function loadPortRegistry() {
  if (portRegistryLoaded) return;
  portRegistryLoaded = true;
  try {
    const file = path.join(dataDir, 'ports.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        for (const [id, entry] of Object.entries(parsed)) {
          const e = entry as any;
          if (e && e.port) {
            portRegistry.set(id, { name: String(e.name || id), port: Number(e.port), restart: String(e.restart || 'no'), managed: true });
          }
        }
      }
    }
  } catch { /* corrupt registry — reset */ }
}

function getRegistryByContainerId(id: string): { id: string; entry: PortRegistryEntry } | null {
  if (portRegistry.has(id)) return { id, entry: portRegistry.get(id)! };
  for (const [rid, entry] of portRegistry) {
    if (rid.startsWith(id) || id.startsWith(rid)) return { id: rid, entry };
  }
  return null;
}

function getRegistryByContainerName(name: string): PortRegistryEntry | null {
  for (const entry of portRegistry.values()) {
    if (entry.name === name) return entry;
  }
  return null;
}

function windowsVersionFromContainerName(name: string): string | null {
  const m = /^windows-(xp|7u|8e|10|11)(?:[._-]|$)/.exec(name || '');
  return m ? m[1] : null;
}

function kernelAtLeast(major: number, minor: number): boolean {
  const m = /^(\d+)\.(\d+)/.exec(os.release() || '');
  if (!m) return false;
  const M = Number(m[1]);
  const m2 = Number(m[2]);
  return M > major || (M === major && m2 >= minor);
}

// NVIDIA vs AMD/Intel DRI. NVIDIA must go through the container runtime
// (--gpus all / NVIDIA Container Toolkit), /dev/dri devices are not enough.
function hostGpuType(): 'nvidia' | 'dri' | null {
  try {
    const dir = '/dev/dri';
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!/^renderD\d{3}$/.test(f)) continue;
        try {
          const vendor = String(fs.readFileSync(`/sys/class/drm/${f}/device/vendor`, 'utf8')).trim().toLowerCase();
          if (vendor === '0x10de') return 'nvidia';
          if (vendor === '0x8086' || vendor === '0x1002') return 'dri';
        } catch { /* no sysfs entry for this node */ }
      }
    }
  } catch { /* no /dev/dri at all */ }
  if (fs.existsSync('/dev/nvidia0') || fs.existsSync('/usr/bin/nvidia-smi')) return 'nvidia';
  return null;
}

// A hard guarantee for GPU-enabled Windows deploys: refuse to start unless the
// host actually can drive hardware rendering (usable GPU present, Linux 6.13+
// for VirtIO host blobs/Venus, and a dockur image that is not the broken v6.05).
async function assertGpuSupported(image: string, gpuType: 'nvidia' | 'dri' | null): Promise<string | null> {
  if (!gpuType) {
    return 'GPU-ускорение запрошено, но на хосте не найдена видеокарта (нет /dev/dri и нет NVIDIA-устройств). Добавьте GPU или выключите GPU.';
  }
  if (!kernelAtLeast(6, 13)) {
    return `GPU-ускорение требует Linux ядро 6.13+ (VirtIO host blobs / Venus). Текущее ядро: ${os.release()}`;
  }
  if (gpuType === 'nvidia') {
    if (!fs.existsSync('/usr/bin/nvidia-smi') && !fs.existsSync('/proc/driver/nvidia/version')) {
      return 'NVIDIA GPU найдена, но на хосте нет драйвера NVIDIA (nvidia-smi / /proc/driver/nvidia отсутствуют). Установите драйвер NVIDIA и NVIDIA Container Toolkit.';
    }
  }
  try {
    const enc = encodeURIComponent(image);
    const { statusCode, data } = await queryDockerSocket(`/images/${enc}/json`, 'GET');
    if (statusCode === 200 && data?.Config?.Labels) {
      const ver = String(data.Config.Labels['org.opencontainers.image.version'] || '').trim();
      if (ver === '6.05') {
        return 'Образ dockurr/windows (v6.05) не поддерживает GPU-ускорение (битый путь «-device std»). Обновите образ dockur или выключите GPU.';
      }
    }
  } catch { /* image not pulled yet — allow, will be checked by the image itself */ }
  return null;
}

// dockur downloads the ISO into /storage (named *.iso). On container removal we
// keep that ISO in a per-version cache, so reinstalling the same Windows never
// re-downloads it — and the rest of the storage disk (64 GB overlay) is freed.
function seedWindowsIsoCache(storageDir: string, version: string) {
  try {
    const cache = path.join(dataDir, 'win-cache', version);
    if (!fs.existsSync(cache)) return;
    fs.mkdirSync(storageDir, { recursive: true });
    for (const f of fs.readdirSync(cache)) {
      if (!f.toLowerCase().endsWith('.iso')) continue;
      const dst = path.join(storageDir, f);
      if (!fs.existsSync(dst)) fs.copyFileSync(path.join(cache, f), dst);
    }
  } catch { /* best effort */ }
}

function cacheAndRemoveWindowsStorage(storageDir: string, version: string | null) {
  try {
    if (!fs.existsSync(storageDir)) return;
    if (version) {
      const cache = path.join(dataDir, 'win-cache', version);
      fs.mkdirSync(cache, { recursive: true });
      for (const f of fs.readdirSync(storageDir)) {
        if (!f.toLowerCase().endsWith('.iso')) continue;
        const dst = path.join(cache, f);
        if (!fs.existsSync(dst)) fs.renameSync(path.join(storageDir, f), dst);
      }
    }
    fs.rmSync(storageDir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

function removeWindowsStorageByName(name: string) {
  if (!name) return;
  cacheAndRemoveWindowsStorage(
    path.join(dataDir, 'win-storage', name),
    windowsVersionFromContainerName(name)
  );
}

// Deletes leftover win-storage folders whose container is gone. Requires Docker
// to be reachable (otherwise it does nothing) and skips anything younger than
// 24h to never touch an in-progress deploy or a freshly renamed container.
async function sweepOrphanedWindowsStorage() {
  const root = path.join(dataDir, 'win-storage');
  if (!fs.existsSync(root)) return;
  let liveNames: string[] = [];
  try {
    const { statusCode, data } = await queryDockerSocket('/containers/json?all=1', 'GET');
    if (statusCode !== 200 || !Array.isArray(data)) return;
    liveNames = data.flatMap((c: any) => (c.Names || []).map((n: string) => n.replace(/^\//, '')));
  } catch {
    return;
  }
  const nameSet = new Set(liveNames);
  const now = Date.now();
  for (const dirName of fs.readdirSync(root)) {
    const dir = path.join(root, dirName);
    let st;
    try {
      st = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (nameSet.has(dirName)) continue;
    if (getRegistryByContainerName(dirName)) continue;
    if (now - st.mtimeMs < 24 * 60 * 60 * 1000) continue;
    cacheAndRemoveWindowsStorage(dir, windowsVersionFromContainerName(dirName));
  }
}

// Nightly-ish garbage collector for orphaned Windows storage folders.
setInterval(sweepOrphanedWindowsStorage, 60 * 60 * 1000).unref();

function savePortRegistry() {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const obj: Record<string, any> = {};
    for (const [id, e] of portRegistry) obj[id] = { name: e.name, port: e.port, restart: e.restart };
    savePrivateJson(path.join(dataDir, 'ports.json'), obj);
  } catch { /* ignore */ }
}

const placeholders = new Map<number, { server: http.Server; containerId: string; name: string }>();
const inspectPortCache = new Map<string, PortRegistryEntry | null>();

function placeholderPage(name: string, port: number, panelUrl: string): string {
  const safeName = name.replace(/[<>&"']/g, '');
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="refresh" content="5">
<title>${safeName} — Контейнер остановлен</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:'Segoe UI',system-ui,sans-serif; background:radial-gradient(circle at 20% 10%, #1b2a4a 0%, #0b1220 55%, #060a14 100%); min-height:100vh; display:flex; align-items:center; justify-content:center; color:#e2e8f0; padding:20px; }
  .card { background:rgba(15,23,42,0.85); border:1px solid rgba(148,163,184,0.15); border-radius:20px; padding:40px; max-width:440px; width:100%; text-align:center; box-shadow:0 25px 60px rgba(0,0,0,0.5); backdrop-filter:blur(8px); }
  .moon { width:64px; height:64px; margin:0 auto 20px; border-radius:50%; background:linear-gradient(135deg,#f59e0b,#d97706); animation:float 3s ease-in-out infinite; box-shadow:0 0 40px rgba(245,158,11,0.35); }
  @keyframes float { 0%,100%{ transform:translateY(0);} 50%{ transform:translateY(-8px);} }
  h1 { font-size:20px; font-weight:800; margin-bottom:8px; letter-spacing:-0.3px; }
  .name { color:#f59e0b; }
  h2 { font-size:15px; font-weight:600; color:#94a3b8; margin-bottom:16px; }
  p { font-size:13px; color:#94a3b8; line-height:1.6; }
  code { background:#0f172a; border:1px solid #1e293b; color:#7dd3fc; padding:2px 8px; border-radius:8px; font-size:12px; }
  .status { display:inline-flex; align-items:center; gap:8px; margin:18px 0; padding:8px 14px; border-radius:999px; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.3); color:#fcd34d; font-size:12px; font-weight:700; }
  .dot { width:8px; height:8px; border-radius:50%; background:#f59e0b; animation:pulse 1.2s infinite; }
  @keyframes pulse { 0%,100%{ opacity:1;} 50%{ opacity:0.3;} }
  a.btn { display:inline-block; margin-top:8px; padding:11px 22px; border-radius:12px; background:#2563eb; color:#fff; text-decoration:none; font-weight:700; font-size:13px; transition:background .2s; }
  a.btn:hover { background:#1d4ed8; }
  .hint { font-size:11px; color:#64748b; margin-top:16px; }
</style>
</head>
<body>
  <div class="card">
    <div class="moon"></div>
    <h1>Контейнер <span class="name">«${safeName}»</span></h1>
    <h2>временно остановлен</h2>
    <span class="status"><span class="dot"></span> Состояние: STOPPED</span>
    <p>Система выключена и занимает порт <code>:${port}</code>.<br>Обновите страницу через несколько секунд или</p>
    <a class="btn" href="${panelUrl}">Открыть Fixcat OS Manager</a>
    <p class="hint">Страница обновляется автоматически каждые 5 секунд и откроет ОС, как только контейнер будет запущен.</p>
  </div>
</body>
</html>`;
}

function bindPlaceholder(port: number, containerId: string, name: string): void {
  if (placeholders.has(port)) {
    const existing = placeholders.get(port)!;
    if (existing.containerId === containerId && existing.name === name) return;
    unbindPlaceholder(port);
  }
  try {
    const server = http.createServer((req, res) => {
      let hostname = 'localhost';
      try {
        hostname = new URL(`http://${req.headers.host}`).hostname;
      } catch { /* fallback to localhost */ }
      const panelUrl = `http://${hostname}:${PORT}`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(placeholderPage(name, port, panelUrl));
    });
    server.on('error', () => {
      placeholders.delete(port);
    });
    server.listen(port, '0.0.0.0', () => {
      placeholders.set(port, { server, containerId, name });
    });
  } catch { /* binding failed — ignore */ }
}

function unbindPlaceholder(port: number): void {
  const p = placeholders.get(port);
  if (p) {
    placeholders.delete(port);
    try { p.server.close(); } catch { /* ignore */ }
  }
}

function unbindPlaceholderForContainer(id: string): void {
  for (const [port, p] of [...placeholders]) {
    if (p.containerId === id || p.containerId.startsWith(id) || id.startsWith(p.containerId)) unbindPlaceholder(port);
  }
}

function cleanupContainerArtifacts(id: string, fallbackName = ''): void {
  unbindPlaceholderForContainer(id);
  const registry = getRegistryByContainerId(id);
  if (registry) {
    portRegistry.delete(registry.id);
    savePortRegistry();
  }
  for (const cacheId of inspectPortCache.keys()) {
    if (cacheId === id || cacheId.startsWith(id) || id.startsWith(cacheId)) inspectPortCache.delete(cacheId);
  }
  removeWindowsStorageByName(fallbackName || registry?.entry.name || '');
  if (deleteRdpCredential(id)) {
    try { saveRdpCredentials(); } catch { /* endpoint verifies the container still exists before returning credentials */ }
  }
}

async function resolveContainerPort(c: any): Promise<{ port: number; restart: string } | null> {
  // 1. reported runtime ports (running containers)
  if (Array.isArray(c.Ports) && c.Ports.length) {
    const candidates = [80, 6080, 6081, 6082, 3000, 3001, 3002, 3003, 6901, 8006, 8007, 8080];
    for (const cand of candidates) {
      const p = c.Ports.find((pt: any) => pt.PublicPort === cand || pt.PrivatePort === cand);
      if (p && p.PublicPort) return { port: p.PublicPort, restart: 'no' };
    }
    const anyP = c.Ports.find((pt: any) => pt.PublicPort && pt.PublicPort !== 5900 && pt.PublicPort !== 5901 && pt.PublicPort !== 22);
    if (anyP?.PublicPort) return { port: anyP.PublicPort, restart: 'no' };
    return null;
  }
  // 2. registry
  const reg = getRegistryByContainerId(c.Id);
  if (reg) return { port: reg.entry.port, restart: reg.entry.restart };
  // 3. lazy inspect (cached)
  if (inspectPortCache.has(c.Id)) {
    const cached = inspectPortCache.get(c.Id)!;
    return cached ? { port: cached.port, restart: cached.restart } : null;
  }
  try {
    const { statusCode, data } = await queryDockerSocket(`/containers/${c.Id}/json`);
    if (statusCode === 200 && data) {
      const bindings: Record<string, any> = data.HostConfig?.PortBindings || {};
      const restart = String(data.HostConfig?.RestartPolicy?.Name || 'no');
      const candidates = [80, 6080, 6081, 6082, 3000, 3001, 3002, 3003, 6901, 8006, 8007, 8080];
      let hostPort: number | null = null;
      for (const cand of candidates) {
        const hp = Number(bindings[`${cand}/tcp`]?.[0]?.HostPort);
        if (hp) { hostPort = hp; break; }
      }
      if (!hostPort) {
        for (const [containerPort, arr] of Object.entries(bindings)) {
          if (containerPort.includes('5900') || containerPort.includes('5901') || containerPort.includes('22')) continue;
          const hp = Number((arr as any)[0]?.HostPort);
          if (hp) { hostPort = hp; break; }
        }
      }
      const name = (c.Names?.[0] || '').replace(/^\//, '') || c.Id.slice(0, 12);
      const entry: PortRegistryEntry = { name, port: hostPort || 0, restart, managed: false };
      inspectPortCache.set(c.Id, hostPort ? entry : null);
      if (hostPort) {
        portRegistry.set(c.Id, entry);
        savePortRegistry();
        return { port: hostPort, restart };
      }
    }
  } catch { /* inspect failed */ }
  return null;
}

async function reconcilePlaceholders(rawContainers: any[]): Promise<void> {
  if (!Array.isArray(rawContainers)) return;
  const liveIds = new Set<string>();
  for (const c of rawContainers) {
    if (!c.Id) continue;
    liveIds.add(c.Id);
    const state = c.State || '';
    const running = ['running', 'paused', 'restarting'].includes(state);
    const resolved = await resolveContainerPort(c);
    if (!resolved || !resolved.port) continue;
    const name = (c.Names?.[0] || '').replace(/^\//, '') || c.Id.slice(0, 12);
    if (running) {
      unbindPlaceholder(resolved.port);
    } else if (state === 'exited' || state === 'dead' || state === 'created') {
      if (resolved.restart === 'no') {
        bindPlaceholder(resolved.port, c.Id, name);
      } else {
        unbindPlaceholder(resolved.port);
      }
    } else {
      unbindPlaceholder(resolved.port);
    }
  }
  for (const [port, p] of [...placeholders]) {
    if (!liveIds.has(p.containerId)) unbindPlaceholder(port);
  }
}

async function fetchAndReconcile(): Promise<void> {
  try {
    const { statusCode, data } = await queryDockerSocket('/containers/json?all=1');
    if (statusCode === 200 && Array.isArray(data)) await reconcilePlaceholders(data);
  } catch { /* docker unreachable */ }
}

setInterval(() => { fetchAndReconcile().catch(() => {}); }, 10000);

// Background metric recorder for REAL system stats
let metricsRecording = false;
setInterval(async () => {
  if (!appConfig.statsEnabled || metricsRecording) return;
  metricsRecording = true;
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const hostRamPercent = Number(((usedMem / totalMem) * 100).toFixed(1));

    const hostCpu = getHostCpuPercent();

    const now = new Date();
    const timeStr = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`;

    const containerStats: Record<string, { cpu: number; ramMb: number }> = {};
    let gpuUsages: (number | null)[] = [];
    if (appConfig.enableGpuTelemetry) {
      const gpus = await getGpuStats();
      gpuUsages = gpus.map((g) => g.usagePercent);
    }

    telemetryHistory.push({
      timestamp: now.toISOString(),
      time: timeStr,
      hostCpu,
      hostRam: hostRamPercent,
      gpuUsage: gpuUsages,
      containers: containerStats,
    });

    if (telemetryHistory.length > (appConfig.maxHistoryPoints || MAX_HISTORY)) {
      telemetryHistory.shift();
    }
  } finally {
    metricsRecording = false;
  }
}, 2000);

// --- AUTH & USER MANAGEMENT ENDPOINTS ---
app.get('/api/auth/status', (req, res) => {
  const users = getUsers();
  const username = currentUserFromReq(req);
  const user = username ? users.find((u) => u.username === username) : undefined;
  const isAuthenticated = Boolean(user && (user.status || 'active') === 'active');
  if (username && !isAuthenticated) revokeUserSessions(username);

  res.json({
    isRegistered: users.length > 0,
    isAuthenticated,
    username: isAuthenticated ? username : null,
    role: user ? (user.role || 'admin') : null,
  });
});

app.post('/api/auth/register', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = req.body?.password;
  const setupToken = req.body?.setupToken;
  if (!username || !password) {
    return res.status(400).json({ error: 'Имя пользователя и пароль обязательны' });
  }
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'Логин: 3-32 символа, только буквы, цифры, точка, дефис и подчёркивание' });
  }
  if (!validPassword(password)) {
    return res.status(400).json({ error: 'Пароль должен содержать от 8 до 256 символов' });
  }

  const users = getUsers();
  if (users.length > 0) {
    return res.status(400).json({ error: 'Администратор уже зарегистрирован' });
  }
  let expectedToken = '';
  try { expectedToken = fs.readFileSync(setupTokenFile, 'utf-8').trim(); } catch { /* missing setup token */ }
  const providedToken = typeof setupToken === 'string' ? Buffer.from(setupToken) : Buffer.alloc(0);
  const expectedTokenBytes = Buffer.from(expectedToken);
  if (!expectedToken || providedToken.length !== expectedTokenBytes.length ||
      !crypto.timingSafeEqual(providedToken, expectedTokenBytes)) {
    return res.status(403).json({ error: 'Нужен одноразовый код первичной настройки из логов сервера или файла data/setup-token.' });
  }

  const newUser: UserRecord = {
    username,
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString(),
    role: 'admin',
    status: 'active',
    lastLoginAt: new Date().toISOString(),
  };

  saveUsers([newUser]);
  try { fs.unlinkSync(setupTokenFile); } catch { /* token will no longer be accepted once an admin exists */ }
  const token = crypto.randomUUID();
  createSession(token, username);

  res.json({
    success: true,
    token,
    username,
    role: 'admin',
    message: 'Администратор Fixcat OS Manager успешно создан!',
  });
});

app.post('/api/auth/login', (req, res) => {
  const username = String(req.body?.username || '');
  const password = String(req.body?.password || '');
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const attempts = loginAttempts.get(ip);
  if (attempts && attempts.resetAt > now && attempts.count >= MAX_LOGIN_ATTEMPTS) {
    return res.status(429).json({ error: 'Слишком много неудачных попыток. Повторите вход через 15 минут.' });
  }
  if (attempts && attempts.resetAt <= now) loginAttempts.delete(ip);
  const users = getUsers();

  const user = users.find((u) => u.username === username);
  const passwordCheck = password.length <= 256
    ? verifyPassword(password, user?.passwordHash || DUMMY_PASSWORD_HASH)
    : { valid: false, needsUpgrade: false };
  if (!user || !passwordCheck.valid) {
    const current = loginAttempts.get(ip);
    loginAttempts.set(ip, {
      count: current && current.resetAt > now ? current.count + 1 : 1,
      resetAt: current && current.resetAt > now ? current.resetAt : now + LOGIN_WINDOW_MS,
    });
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  if ((user.status || 'active') === 'disabled') {
    return res.status(403).json({ error: 'Учётная запись отключена администратором' });
  }

  loginAttempts.delete(ip);
  user.lastLoginAt = new Date().toISOString();
  if (passwordCheck.needsUpgrade) user.passwordHash = hashPassword(password);
  saveUsers(users);

  const token = crypto.randomUUID();
  createSession(token, username);

  res.json({
    success: true,
    token,
    username,
    role: user.role || 'admin',
    message: 'Успешный вход в систему!',
  });
});

app.post('/api/auth/logout', (req, res) => {
  const tokenHeader = bearerTokenFromReq(req);
  if (tokenHeader) deleteSession(tokenHeader);
  res.json({ success: true });
});

// List all users (admin only)
app.get('/api/users', requireAdmin, (req, res) => {
  const users = getUsers().map(({ passwordHash: _ph, ...u }) => ({ ...u }));
  res.json({ users });
});

// Create user (admin only)
app.post('/api/users', requireAdmin, (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = req.body?.password;
  const { role } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Имя пользователя и пароль обязательны' });
  }
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'Логин: 3-32 символа, только буквы, цифры, точка, дефис, подчёркивание' });
  }
  if (!validPassword(password)) {
    return res.status(400).json({ error: 'Пароль должен содержать от 8 до 256 символов' });
  }

  const users = getUsers();
  if (users.some((u) => u.username === username)) {
    return res.status(409).json({ error: 'Пользователь с таким логином уже существует' });
  }

  const newUser: UserRecord = {
    username,
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString(),
    role: role === 'admin' ? 'admin' : 'user',
    status: 'active',
  };
  saveUsers([...users, newUser]);
  recordEvent('user', `Создан пользователь «${newUser.username}» (${role === 'admin' ? 'админ' : 'пользователь'})`);
  res.json({ success: true, user: { ...newUser, passwordHash: undefined } });
});

// Update user (admin only) — rename, password, role, status
app.put('/api/users/:username', requireAdmin, (req, res) => {
  const { username: current } = req.params;
  const { username: newName, password, role, status } = req.body;
  const me = (req as any).username as string;
  const users = getUsers();
  const idx = users.findIndex((u) => u.username === current);

  if (idx === -1) {
    return res.status(404).json({ error: 'Пользователь не найден' });
  }
  if (newName !== undefined && typeof newName !== 'string') {
    return res.status(400).json({ error: 'Логин должен быть строкой.' });
  }
  if (password !== undefined && password !== '' && !validPassword(password)) {
    return res.status(400).json({ error: 'Пароль должен содержать от 8 до 256 символов' });
  }

  // Guards
  if (current === me && role && role !== 'admin') {
    return res.status(400).json({ error: 'Нельзя снять себе права администратора' });
  }
  if (current === me && status === 'disabled') {
    return res.status(400).json({ error: 'Нельзя отключить собственную учётную запись' });
  }
  const wasAdmin = (users[idx].role || 'admin') === 'admin';
  if (wasAdmin && role !== 'admin' && users.filter((u) => (u.role || 'admin') === 'admin').length <= 1) {
    return res.status(400).json({ error: 'Нельзя удалить последнего администратора' });
  }

  if (newName && newName !== current) {
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(newName)) {
      return res.status(400).json({ error: 'Логин: 3-32 символа, только буквы, цифры, точка, дефис, подчёркивание' });
    }
    if (users.some((u) => u.username === newName)) {
      return res.status(409).json({ error: 'Пользователь с таким логином уже существует' });
    }
    users[idx].username = newName;
    // re-bind live session
    for (const [token, uname] of sessions.entries()) {
      if (uname === current) sessions.set(token, newName);
    }
  }

  if (password) {
    users[idx].passwordHash = hashPassword(password);
    revokeUserSessions(users[idx].username, current === me ? bearerTokenFromReq(req) || undefined : undefined);
  }
  if (role === 'admin' || role === 'user') users[idx].role = role;
  if (status === 'active' || status === 'disabled') users[idx].status = status;
  if (status === 'disabled') {
    revokeUserSessions(users[idx].username);
  }

  saveUsers(users);
  recordEvent('user', `Обновлён пользователь «${users[idx].username}»`);
  res.json({ success: true, user: { ...users[idx], passwordHash: undefined } });
});

// Delete user (admin only) — cannot delete self or last admin
app.delete('/api/users/:username', requireAdmin, (req, res) => {
  const { username } = req.params;
  const me = (req as any).username as string;
  const users = getUsers();
  const idx = users.findIndex((u) => u.username === username);

  if (idx === -1) {
    return res.status(404).json({ error: 'Пользователь не найден' });
  }
  if (username === me) {
    return res.status(400).json({ error: 'Нельзя удалить собственную учётную запись' });
  }
  if ((users[idx].role || 'admin') === 'admin' && users.filter((u) => (u.role || 'admin') === 'admin').length <= 1) {
    return res.status(400).json({ error: 'Нельзя удалить последнего администратора' });
  }

  const [removed] = users.splice(idx, 1);
  revokeUserSessions(removed.username);
  saveUsers(users);
  recordEvent('user', `Удалён пользователь «${removed.username}»`);
  res.json({ success: true, deleted: removed.username });
});

// Change own password (any authenticated user)
app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const me = (req as any).username as string;
  const users = getUsers();
  const idx = users.findIndex((u) => u.username === me);

  if (idx === -1) return res.status(404).json({ error: 'Пользователь не найден' });
  if (!verifyPassword(String(currentPassword || ''), users[idx].passwordHash).valid) {
    return res.status(400).json({ error: 'Текущий пароль неверен' });
  }
  if (!validPassword(newPassword)) {
    return res.status(400).json({ error: 'Новый пароль должен содержать от 8 до 256 символов' });
  }

  users[idx].passwordHash = hashPassword(String(newPassword));
  revokeUserSessions(me, bearerTokenFromReq(req) || undefined);
  saveUsers(users);
  res.json({ success: true, message: 'Пароль успешно изменён' });
});

// Backup users database (admin only)
app.get('/api/users/backup', requireAdmin, (req, res) => {
  const users = getUsers();
  const backup = {
    app: 'Fixcat OS Manager',
    version: appVersion,
    exportedAt: new Date().toISOString(),
    count: users.length,
    users: users.map(({ passwordHash: _ph, ...u }) => ({ ...u })),
  };
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="fixcat-users-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.send(JSON.stringify(backup, null, 2));
});

// --- INSTALLER & EXPORT KIT ENDPOINTS ---
app.get('/api/installer/check-requirements', requireAdmin, async (req, res) => {
  const gpus = await getGpuStats();
  const socketExists = fs.existsSync(appConfig.dockerSocketPath);
  const totalMemGb = Number((os.totalmem() / (1024 * 1024 * 1024)).toFixed(1));
  const freeMemGb = Number((os.freemem() / (1024 * 1024 * 1024)).toFixed(1));
  const port3000Available = await isPortAvailable(3000);

  const totalVramMb = gpus.reduce((acc, g) => acc + (g.vramTotalMb || 0), 0);

  res.json({
    os: `${os.type()} ${os.platform()} ${os.arch()}`,
    kernel: os.release(),
    nodeVersion: process.version,
    dockerActive: socketExists,
    dockerSocketPath: appConfig.dockerSocketPath,
    gpuDetected: gpus.length > 0,
    gpuCount: gpus.length,
    gpuModels: gpus.map((g) => g.name),
    vramTotalGb: Number((totalVramMb / 1024).toFixed(1)),
    memoryTotalGb: totalMemGb,
    memoryFreeGb: freeMemGb,
    port3000Free: port3000Available,
    readyForInstallation: true,
  });
});

app.get('/api/installer/export-kit', requireAdmin, async (req, res) => {
  const gpus = await getGpuStats();

  res.json({
    app: {
      name: 'Fixcat OS Manager',
      version: appVersion,
      description: 'Автономная веб-панель управления операционными системами Docker, noVNC и контейнерами',
    },
    system: {
      nodeVersion: process.version,
      platform: os.platform(),
      arch: os.arch(),
      gpusCount: gpus.length,
    },
    installerScripts: {
      bash: '/api/installer/script',
      dockerCompose: '/docker-compose.yml',
      manifest: '/installer-manifest.json',
    },
  });
});

app.get('/api/installer/script', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="fixcat-install.sh"`);
  res.send(getInstallerScript());
});


// --- API ENDPOINTS ---

// 1. Real System specs, host status & GPU info
// Aggregate real disk usage for the root filesystem
function getDiskUsage() {
  try {
    const s = fs.statfsSync('/');
    const total = s.bsize * s.blocks;
    const free = s.bsize * s.bavail;
    const used = total - free;
    return {
      total,
      used,
      free,
      percent: total > 0 ? Number(((used / total) * 100).toFixed(1)) : 0,
    };
  } catch {
    return null;
  }
}

// Aggregate real network RX/TX totals from /proc/net/dev
function getNetworkTotals(): { rx: number; tx: number } | null {
  let rx = 0;
  let tx = 0;
  let foundInterface = false;
  try {
    const content = fs.readFileSync('/proc/net/dev', 'utf-8');
    for (const line of content.split('\n').slice(2)) {
      const separator = line.indexOf(':');
      if (separator < 0) continue;
      const iface = line.slice(0, separator).trim();
      if (iface === 'lo' || iface === 'docker0' || iface?.startsWith('veth') || iface?.startsWith('br-')) continue;
      const counters = line.slice(separator + 1).trim().split(/\s+/).map(Number);
      if (counters.length < 16 || !Number.isFinite(counters[0]) || !Number.isFinite(counters[8])) continue;
      rx += counters[0];
      tx += counters[8];
      foundInterface = true;
    }
  } catch {
    return null;
  }
  return foundInterface ? { rx, tx } : null;
}

app.get('/api/system', requireAuth, async (req, res) => {
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const socketExists = fs.existsSync(appConfig.dockerSocketPath);
  const gpus = appConfig.enableGpuTelemetry ? await getGpuStats() : [];
  const admin = isAdminRequest(req);

  res.json({
    app: { name: appConfig.panelTitle || 'Fixcat OS Manager', version: appVersion },
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    release: os.release(),
    uptime: os.uptime(),
    cpus: {
      count: cpus.length,
      model: cpus[0]?.model || 'Processor',
      speed: cpus[0]?.speed || 0,
    },
    memory: {
      total: totalMem,
      free: freeMem,
      used: usedMem,
      percent: Number(((usedMem / totalMem) * 100).toFixed(1)),
    },
    disk: getDiskUsage(),
    network: appConfig.networkPollingEnabled ? getNetworkTotals() : null,
    gpus,
    loadAvg: os.loadavg(),
    networkInterfaces: admin ? os.networkInterfaces() : undefined,
    processMemory: admin ? process.memoryUsage() : undefined,
    docker: {
      socketPath: admin ? appConfig.dockerSocketPath : null,
      socketAvailable: socketExists,
      tcpHost: admin ? appConfig.dockerTcpHost : null,
      mode: socketExists || appConfig.dockerTcpHost ? 'connected' : 'disconnected',
    },
    config: publicConfig(admin),
    nodes: admin ? nodes.map((n) => ({
      id: n.id,
      name: n.name,
      ip: n.ip,
      port: n.port,
      createdAt: n.createdAt,
      status: nodeStatuses.get(n.id) || { online: false, checkedAt: null },
    })) : [],
  });
});

// 2. Free Port Scanner Endpoint
app.get('/api/ports/next', requireAdmin, async (req, res) => {
  const rawDesired = req.query.desired;
  const desired = rawDesired === undefined ? 6082 : Number(rawDesired);
  if (!Number.isInteger(desired) || desired < 1 || desired > 65335) {
    return res.status(400).json({ error: 'Запрашиваемый порт должен быть в диапазоне 1–65335.' });
  }
  try {
    const freePort = await getAvailablePort(desired, 65335);
    const freeVncPort = await getAvailablePort(freePort + 100, 65435);
    res.json({ requestedPort: desired, freePort, freeVncPort });
  } catch (err: any) {
    res.status(503).json({ error: err.message });
  }
});

// 3. List REAL OS Containers
app.get('/api/containers', requireAuth, async (req, res) => {
  try {
    const { statusCode, data } = await queryDockerSocket('/containers/json?all=1');
    if (statusCode === 200 && Array.isArray(data)) {
      const enriched = await Promise.all(
        data.map(async (c: any) => {
          // For stopped containers Docker reports no runtime ports — restore the
          // configured port from our registry so noVNC links and placeholder
          // occupancy keep working.
          if (c.State !== 'running' && (!Array.isArray(c.Ports) || c.Ports.length === 0)) {
            const resolved = await resolveContainerPort(c);
            if (resolved?.port) {
              c.Ports = [{ PublicPort: resolved.port, PrivatePort: 80, Type: 'tcp' }];
            }
          }

          const osInfo = detectOSAndVnc(c);
          const rdpCredentialId = findRdpCredentialId(c.Id);
          const rdpCredential = rdpCredentialId ? rdpCredentials.get(rdpCredentialId) : undefined;
          if (rdpCredential) osInfo.rdpPort = rdpCredential.port;

          let stats = {
            cpuPercent: 0,
            memoryUsage: 0,
            memoryLimit: 1024 * 1024 * 1024,
            memoryPercent: 0,
            networkRx: 0,
            networkTx: 0,
            blockRead: 0,
            blockWrite: 0,
            blockIoAvailable: false,
            pids: 0,
          };

          if (c.State === 'running') {
            try {
              const statRes = await queryDockerSocket(`/containers/${c.Id}/stats?stream=false`);
              if (statRes.statusCode === 200 && statRes.data) {
                const s = statRes.data;
                const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage || 0) - (s.precpu_stats?.cpu_usage?.total_usage || 0);
                const systemDelta = (s.cpu_stats?.system_cpu_usage || 0) - (s.precpu_stats?.system_cpu_usage || 0);
                const numCpus = s.cpu_stats?.online_cpus || s.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
                let cpuPercent = 0;
                if (systemDelta > 0 && cpuDelta > 0) {
                  cpuPercent = Number(((cpuDelta / systemDelta) * numCpus * 100).toFixed(1));
                }

                const memUsage = s.memory_stats?.usage || 0;
                const memLimit = s.memory_stats?.limit || 1;
                const memPercent = Number(((memUsage / memLimit) * 100).toFixed(1));

                let rx = 0, tx = 0;
                if (s.networks) {
                  Object.values(s.networks).forEach((net: any) => {
                    rx += net.rx_bytes || 0;
                    tx += net.tx_bytes || 0;
                  });
                }
                let blockRead = 0, blockWrite = 0;
                const blockIo = s.blkio_stats?.io_service_bytes_recursive;
                if (Array.isArray(blockIo)) {
                  for (const entry of blockIo) {
                    const operation = String(entry?.op || '').toLowerCase();
                    const value = Number(entry?.value);
                    if (!Number.isFinite(value) || value < 0) continue;
                    if (operation === 'read') blockRead += value;
                    if (operation === 'write') blockWrite += value;
                  }
                }

                stats = {
                  cpuPercent,
                  memoryUsage: memUsage,
                  memoryLimit: memLimit,
                  memoryPercent: memPercent,
                  networkRx: rx,
                  networkTx: tx,
                  blockRead,
                  blockWrite,
                  blockIoAvailable: Array.isArray(blockIo),
                  pids: s.pids_stats?.current || 0,
                };
              }
            } catch {
              // Ignore stats error
            }
          }

          return {
            ...c,
            osInfo,
            stats,
            isRealDocker: true,
          };
        })
      );

      reconcilePlaceholders(data).catch(() => {});

      return res.json({
        source: 'real_docker',
        containers: enriched,
      });
    }
  } catch (err: any) {
    // Docker socket unreachable
  }

  return res.json({
    source: 'docker_disconnected',
    message: `Сокет Docker не найден по пути "${appConfig.dockerSocketPath}".`,
    containers: [],
  });
});

// 4. Container Actions
app.post('/api/containers/batch', requireAdmin, async (req, res) => {
  const { ids, action } = req.body || {};
  const allowedActions = ['start', 'stop', 'restart', 'pause', 'unpause', 'remove'];
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 ||
      ids.some((id: unknown) => typeof id !== 'string' || !isValidContainerSelector(id)) ||
      !allowedActions.includes(action)) {
    return res.status(400).json({ error: 'Укажите до 100 корректных контейнеров и допустимое действие.' });
  }

  const results = await Promise.all([...new Set(ids as string[])].map(async (id) => {
    try {
      if (action === 'start' || action === 'restart') unbindPlaceholderForContainer(id);
      const isRemove = action === 'remove';
      const dockerPath = isRemove
        ? `/containers/${encodeURIComponent(id)}?force=1`
        : `/containers/${encodeURIComponent(id)}/${action}`;
      const result = await queryDockerSocket(dockerPath, isRemove ? 'DELETE' : 'POST');
      if (result.statusCode >= 300) {
        return { id, success: false, error: result.data?.message || 'Docker отклонил действие.' };
      }
      if (isRemove) cleanupContainerArtifacts(id);
      recordEvent('action', `Массовое действие «${action}» выполнено`, id.slice(0, 12), id);
      return { id, success: true };
    } catch (error: any) {
      return { id, success: false, error: error?.message || 'Ошибка Docker API.' };
    }
  }));
  const failed = results.filter((result) => !result.success);
  res.json({
    success: failed.length === 0,
    action,
    total: results.length,
    succeeded: results.length - failed.length,
    failed,
    message: `Выполнено: ${results.length - failed.length}/${results.length}${failed.length ? `; ошибок: ${failed.length}` : ''}.`,
  });
});

app.post('/api/containers/prune', requireAdmin, async (_req, res) => {
  try {
    const { statusCode, data } = await queryDockerSocket('/containers/json?all=1');
    if (statusCode !== 200 || !Array.isArray(data)) {
      return res.status(502).json({ error: 'Не удалось получить список контейнеров Docker.' });
    }
    const stopped = data.filter((container: any) => ['exited', 'dead', 'created'].includes(container.State));
    const results = await Promise.all(stopped.map(async (container: any) => {
      try {
        const result = await queryDockerSocket(`/containers/${encodeURIComponent(container.Id)}?force=1`, 'DELETE');
        if (result.statusCode >= 300) {
          return { id: container.Id, success: false, error: result.data?.message || 'Удаление отклонено Docker.' };
        }
        const name = String(container.Names?.[0] || '').replace(/^\//, '');
        cleanupContainerArtifacts(container.Id, name);
        recordEvent('action', `Остановленный контейнер «${name || container.Id.slice(0, 12)}» очищен`, name, container.Id);
        return { id: container.Id, success: true };
      } catch (error: any) {
        return { id: container.Id, success: false, error: error?.message || 'Ошибка Docker API.' };
      }
    }));
    const failed = results.filter((result) => !result.success);
    res.json({
      success: failed.length === 0,
      removed: results.length - failed.length,
      failed,
      total: stopped.length,
      message: `Удалено остановленных контейнеров: ${results.length - failed.length}/${stopped.length}.`,
    });
  } catch (error: any) {
    res.status(502).json({ error: error?.message || 'Ошибка подключения к Docker.' });
  }
});

app.post('/api/containers/:id/action', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { action } = req.body;
  if (!isValidContainerSelector(id)) return res.status(400).json({ error: 'Некорректный идентификатор контейнера.' });
  if (!['start', 'stop', 'restart', 'pause', 'unpause', 'remove'].includes(action)) {
    return res.status(400).json({ error: 'Недопустимое действие с контейнером.' });
  }

  try {
    // Free the placeholder so Docker can take back the port when starting/restarting.
    unbindPlaceholderForContainer(id);

    let dockerMethod = 'POST';
    let dockerPath = `/containers/${id}/${action}`;

    if (action === 'remove') {
      dockerMethod = 'DELETE';
      dockerPath = `/containers/${id}?force=1`;
    }

    const { statusCode, data } = await queryDockerSocket(dockerPath, dockerMethod);
    if (statusCode < 300) {
      if (action === 'remove') {
        cleanupContainerArtifacts(id);
        try {
          await queryDockerSocket('/images/prune', 'POST', { filters: { dangling: { true: true } } });
        } catch { /* best effort */ }
      }
      recordEvent('action', `Действие «${action}» выполнено`, id.slice(0, 12), id);
      return res.json({ success: true, message: `Действие "${action}" успешно выполнено.` });
    } else {
      return res.status(400).json({ error: data?.message || `Ошибка выполнения "${action}" в Docker.` });
    }
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Ошибка подключения к сокету Docker.' });
  }
});

// 5. Container Logs
app.get('/api/containers/:id/logs', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!isValidContainerSelector(id)) return res.status(400).json({ error: 'Некорректный идентификатор контейнера.' });

  try {
    const { statusCode, data } = await queryDockerSocket(`/containers/${id}/logs?stdout=1&stderr=1&tail=150`);
    if (statusCode === 200) {
      return res.json({ logs: typeof data === 'string' ? data : JSON.stringify(data, null, 2) });
    }
  } catch (err: any) {
    return res.status(400).json({ logs: `Не удалось получить логи: ${err.message}` });
  }

  res.status(404).json({ logs: 'Логи контейнера недоступны.' });
});

// 4b. Rename Container
app.post('/api/containers/:id/rename', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { name } = req.body || {};
  if (!isValidContainerSelector(id)) return res.status(400).json({ error: 'Некорректный идентификатор контейнера.' });
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,63}$/.test(name)) {
    return res.status(400).json({ error: 'Новое имя: 3-64 символа, буквы/цифры/точка/дефис/подчёркивание, первым символом буква или цифра' });
  }
  try {
    const { statusCode, data } = await queryDockerSocket(`/containers/${id}/rename?name=${encodeURIComponent(name)}`, 'POST');
    if (statusCode < 300) {
      recordEvent('rename', `Контейнер переименован в «${name}»`, id.slice(0, 12), id);
      return res.json({ success: true, message: `Контейнер переименован в "${name}".` });
    }
    return res.status(statusCode).json({ error: data?.message || 'Не удалось переименовать контейнер.' });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Ошибка Docker сокета.' });
  }
});

// 4c. Docker Version + Info (dashboard for diagnostics)
app.get('/api/docker/info', requireAdmin, async (req, res) => {
  try {
    const [verRes, infoRes] = await Promise.all([
      queryDockerSocket('/version'),
      queryDockerSocket('/info'),
    ]);
    if (verRes.statusCode === 200 && infoRes.statusCode === 200) {
      const v = verRes.data || {};
      const i = infoRes.data || {};
      return res.json({
        connected: true,
        version: v.Version,
        apiVersion: v.ApiVersion,
        os: `${i.OperatingSystem} (${i.Architecture || i.Arch})`,
        kernel: v.KernelVersion,
        containers: {
          total: i.Containers ?? 0,
          running: i.ContainersRunning ?? 0,
          paused: i.ContainersPaused ?? 0,
          stopped: i.ContainersStopped ?? 0,
        },
        images: i.Images ?? 0,
        dockerRootDir: i.DockerRootDir,
        memoryTotalMb: i.MemTotal ? Math.round(i.MemTotal / 1048576) : null,
        serverTime: i.ServerTime,
      });
    }
    return res.status(400).json({ connected: false, error: 'Docker сокет недоступен' });
  } catch (err: any) {
    return res.status(400).json({ connected: false, error: err.message || 'Ошибка Docker сокета.' });
  }
});

// 4d. API Health check
app.get('/api/health', async (req, res) => {
  const socketExists = fs.existsSync(appConfig.dockerSocketPath);
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    dependencies: { docker: socketExists || Boolean(appConfig.dockerTcpHost) },
  });
});

// 4e. Local Docker images list (for deploy-by-image)
app.get('/api/images', requireAuth, async (req, res) => {
  try {
    const { statusCode, data } = await queryDockerSocket('/images/json?all=0');
    if (statusCode === 200 && Array.isArray(data)) {
      const images = data
        .map((img: any) => {
          const tag = img.RepoTags?.[0] || `${img.Id.slice(0, 12)}:latest`;
          const [repo, tagName] = tag.split(':');
          return {
            id: img.Id,
            repo,
            tag: tagName || 'latest',
            size: img.Size || 0,
            created: img.Created,
          };
        })
        .sort((a: any, b: any) => a.repo.localeCompare(b.repo));
      return res.json({ images });
    }
    return res.status(400).json({ error: 'Docker сокет недоступен', images: [] });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Ошибка Docker сокета.', images: [] });
  }
});

// 4f. Event journal (recent panel activity)
app.get('/api/events', requireAuth, async (req, res) => {
  let dockerEvents: any[] = [];
  try {
    const now = Math.floor(Date.now() / 1000);
    const since = now - 300;
    const { statusCode, data } = await queryDockerSocket(`/events?since=${since}&until=${now}`, 'GET');
    if (statusCode === 200 && Array.isArray(data)) {
      dockerEvents = data
        .filter((e: any) => ['container', 'image'].includes(e.Type))
        .slice(-30)
        .map((e: any) => ({
          timestamp: new Date((e.time || 0) * 1000).toISOString(),
          type: `docker-${e.Action || 'event'}`,
          message: `${e.Type === 'container' ? 'Контейнер' : 'Образ'} ${e.Actor?.Attributes?.name ? `«${e.Actor.Attributes.name}»` : (e.id?.slice?.(0, 12) || '')}: ${e.Action || 'событие'}`,
          container: e.Actor?.Attributes?.name,
          id: e.id,
        }));
    }
  } catch { /* ignore docker event errors — panel journal still works */ }
  res.json({ events: [...dockerEvents, ...eventLog].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 100) });
});

// 4g. Config backup / restore (download JSON, apply JSON)
app.get('/api/config/backup', requireAdmin, (req, res) => {
  res.json({ success: true, config: appConfig, exportedAt: new Date().toISOString(), appVersion });
});

app.post('/api/config/restore', requireAdmin, (req, res) => {
  const cfg = req.body?.config;
  const previous = { ...appConfig };
  const error = applyConfigPatch(cfg, true);
  if (error) return res.status(400).json({ error });
  try {
    saveAppConfig();
  } catch {
    appConfig = previous;
    return res.status(500).json({ error: 'Не удалось записать конфигурацию на диск.' });
  }
  recordEvent('config', 'Конфигурация восстановлена из бэкапа');
  res.json({ success: true, config: appConfig, message: 'Конфигурация успешно применена.' });
});

// 5b. Container Inspect (full Docker metadata)
app.get('/api/containers/:id/inspect', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!isValidContainerSelector(id)) return res.status(400).json({ error: 'Некорректный идентификатор контейнера.' });
  try {
    const { statusCode, data } = await queryDockerSocket(`/containers/${id}/json`);
    if (statusCode === 200) {
      return res.json({ inspect: data });
    }
    return res.status(statusCode).json({ error: data?.message || 'Контейнер не найден' });
  } catch (err: any) {
    return res.status(400).json({ error: `Не удалось получить данные контейнера: ${err.message}` });
  }
});

app.get('/api/containers/:id/rdp-credentials', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!isValidContainerSelector(id)) return res.status(400).json({ error: 'Некорректный идентификатор контейнера.' });
  const credentialId = findRdpCredentialId(id);
  const credential = credentialId ? rdpCredentials.get(credentialId) : undefined;
  if (!credential) return res.status(404).json({ error: 'Для этого контейнера нет сохранённых RDP-учётных данных.' });
  try {
    const result = await queryDockerSocket(`/containers/${encodeURIComponent(credentialId!)}/json`);
    if (result.statusCode !== 200) {
      rdpCredentials.delete(credentialId!);
      try { saveRdpCredentials(); } catch { /* best effort */ }
      return res.status(404).json({ error: 'Контейнер больше не существует.' });
    }
  } catch {
    return res.status(503).json({ error: 'Не удалось проверить состояние контейнера в Docker.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ username: credential.username, password: credential.password, port: credential.port, createdAt: credential.createdAt });
});

// 5c. Autostart (restart policy) management
const RESTART_POLICIES = ['no', 'always', 'unless-stopped', 'on-failure'];

app.get('/api/autostarts', requireAuth, async (req, res) => {
  try {
    const { statusCode, data } = await queryDockerSocket('/containers/json?all=1');
    if (statusCode === 200 && Array.isArray(data)) {
      const entries = await Promise.all(
        data.map(async (c: any) => {
          let policy = 'no';
          let retries = 0;
          try {
            const insp = await queryDockerSocket(`/containers/${c.Id}/json`);
            if (insp.statusCode === 200 && insp.data?.HostConfig?.RestartPolicy) {
              const rp = insp.data.HostConfig.RestartPolicy;
              policy = rp?.Name || 'no';
              retries = rp?.MaximumRetryCount || 0;
            }
          } catch {}
          return {
            id: c.Id,
            name: (c.Names?.[0] || c.Id).replace('/', ''),
            image: c.Image,
            state: c.State,
            status: c.Status,
            policy,
            retries,
          };
        })
      );
      return res.json({ entries });
    }
  } catch (err: any) {
    return res.status(400).json({ error: `Docker недоступен: ${err.message}` });
  }
  return res.status(400).json({ error: 'Docker сокет недоступен', entries: [] });
});

// Bulk apply autostart policy to all (or filtered) containers
app.post('/api/autostarts/bulk', requireAdmin, async (req, res) => {
  const { policy, state } = req.body || {};
  if (!RESTART_POLICIES.includes(policy)) {
    return res.status(400).json({ error: `Недопустимая политика: "${policy}".` });
  }
  try {
    const { statusCode, data } = await queryDockerSocket('/containers/json?all=1');
    if (statusCode !== 200 || !Array.isArray(data)) {
      return res.status(400).json({ error: 'Docker сокет недоступен' });
    }
    let targets = data;
    if (state === 'running') targets = data.filter((c: any) => c.State === 'running');
    if (state === 'stopped') targets = data.filter((c: any) => c.State !== 'running');

    let updated = 0;
    let failed = 0;
    for (const c of targets) {
      try {
        const r = await queryDockerSocket(`/containers/${c.Id}/update`, 'POST', {
          RestartPolicy: { Name: policy, MaximumRetryCount: policy === 'on-failure' ? 5 : 0 },
        });
        if (r.statusCode < 300) updated++;
        else failed++;
      } catch {
        failed++;
      }
    }
    return res.json({
      success: true,
      updated,
      failed,
      total: targets.length,
      policy,
      message: `Политика "${policy}" применена к ${updated} контейнер(ам).${failed ? ` Ошибок: ${failed}.` : ''}`,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Ошибка Docker сокета.' });
  }
});

app.post('/api/autostarts/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!isValidContainerSelector(id)) return res.status(400).json({ error: 'Некорректный идентификатор контейнера.' });
  const { policy } = req.body || {};
  if (!RESTART_POLICIES.includes(policy)) {
    return res.status(400).json({ error: `Недопустимая политика: "${policy}". Допустимо: ${RESTART_POLICIES.join(', ')}` });
  }
  try {
    const { statusCode, data } = await queryDockerSocket(`/containers/${id}/update`, 'POST', {
      RestartPolicy: { Name: policy, MaximumRetryCount: policy === 'on-failure' ? 5 : 0 },
    });
    if (statusCode < 300) {
      recordEvent('autostart', `Политика автозапуска → «${policy}»`, id.slice(0, 12), id);
      return res.json({ success: true, message: `Автозапуск контейнера установлен: "${policy}".` });
    }
    return res.status(statusCode).json({ error: data?.message || 'Не удалось обновить политику перезапуска.' });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Ошибка Docker сокета.' });
  }
});

app.delete('/api/autostarts/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!isValidContainerSelector(id)) return res.status(400).json({ error: 'Некорректный идентификатор контейнера.' });
  try {
    const { statusCode, data } = await queryDockerSocket(`/containers/${id}/update`, 'POST', {
      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    });
    if (statusCode < 300) {
      recordEvent('autostart', 'Автозапуск отключён (no)', id.slice(0, 12), id);
      return res.json({ success: true, message: 'Автозапуск удалён (политика "no").' });
    }
    return res.status(statusCode).json({ error: data?.message || 'Не удалось удалить автозапуск.' });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Ошибка Docker сокета.' });
  }
});

// 6. Historical telemetry metrics
app.get('/api/stats/history', requireAuth, (req, res) => {
  res.json({
    enabled: appConfig.statsEnabled,
    history: appConfig.statsEnabled ? telemetryHistory : [],
  });
});

// 7. Settings and Docker Config
app.get('/api/config', requireAuth, (req, res) => {
  res.json(publicConfig(isAdminRequest(req)));
});

// Regenerate panel API key (used for node integration)
app.get('/api/config/api-key', requireAdmin, (_req, res) => {
  res.json({ apiKey: appConfig.apiKey || null });
});

app.post('/api/config/api-key', requireAdmin, (_req, res) => {
  const previousKey = appConfig.apiKey;
  appConfig.apiKey = crypto.randomBytes(24).toString('hex');
  try {
    saveAppConfig();
  } catch {
    appConfig.apiKey = previousKey;
    return res.status(500).json({ error: 'Не удалось сохранить новый API-ключ.' });
  }
  recordEvent('config', 'API ключ интегрии перегенерирован');
  res.json({ success: true, apiKey: appConfig.apiKey, message: 'API ключ обновлён. Обновите его в подключённых узлах.' });
});

app.post('/api/config', requireAdmin, (req, res) => {
  const body = req.body || {};
  const previous = { ...appConfig };
  const error = applyConfigPatch(body, false);
  if (error) return res.status(400).json({ error });
  try {
    saveAppConfig();
  } catch {
    appConfig = previous;
    return res.status(500).json({ error: 'Не удалось записать настройки на диск.' });
  }
  recordEvent('config', 'Настройки панели обновлены');
  res.json({ success: true, config: appConfig });
});

// 8. FULL AUTOMATED Deploy OS Container with FREE PORT AUTO-DISCOVERY
app.post('/api/containers/create', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const osType = String(body.osType || appConfig.defaultOsTemplate || 'ubuntu');
  const supportedOs = new Set(['ubuntu', 'debian', 'kali', 'alpine', 'custom', 'windows-xp', 'windows-7', 'windows-8', 'windows-10', 'windows-11']);
  if (!supportedOs.has(osType)) return res.status(400).json({ error: 'Неизвестный шаблон ОС.' });

  const parseIntField = (value: unknown, fallback: number) => {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isInteger(n) ? n : NaN;
  };
  const requestedPort = parseIntField(body.vncPort, 6082);
  const ramMbVal = parseIntField(body.ramMb, Number(appConfig.defaultRamMb) || 2048);
  const cpuVal = parseIntField(body.cpuCores, Number(appConfig.defaultCpuCores) || 2);
  const userRdpPort = body.rdpPort === undefined || body.rdpPort === '' ? null : parseIntField(body.rdpPort, NaN);
  if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65335) {
    return res.status(400).json({ error: 'Порт noVNC должен быть числом от 1 до 65335, чтобы оставить место для дополнительных портов.' });
  }
  if (!Number.isInteger(ramMbVal) || ramMbVal < 256 || ramMbVal > 262144) {
    return res.status(400).json({ error: 'RAM должна быть в диапазоне 256–262144 МБ.' });
  }
  if (!Number.isInteger(cpuVal) || cpuVal < 1 || cpuVal > 128) {
    return res.status(400).json({ error: 'Число ядер CPU должно быть в диапазоне 1–128.' });
  }
  if (userRdpPort !== null && (!Number.isInteger(userRdpPort) || userRdpPort < 1 || userRdpPort > 65535)) {
    return res.status(400).json({ error: 'RDP-порт должен быть числом от 1 до 65535.' });
  }
  if (osType === 'alpine' && userRdpPort !== null) {
    return res.status(400).json({ error: 'Встроенный шаблон Alpine не поддерживает RDP.' });
  }

  const restartPolicy = String(body.restartPolicy || appConfig.defaultRestartPolicy || 'no');
  if (!RESTART_POLICIES.includes(restartPolicy)) return res.status(400).json({ error: 'Недопустимая политика автозапуска.' });
  const resolution = String(body.resolution || appConfig.defaultResolution || '1920x1080');
  if (!/^\d{3,5}x\d{3,5}$/.test(resolution)) return res.status(400).json({ error: 'Некорректное разрешение экрана.' });

  const customImageName = body.image ? String(body.image).trim() : '';
  if (osType === 'custom' && !customImageName) return res.status(400).json({ error: 'Для пользовательского шаблона укажите Docker-образ.' });
  if (customImageName && !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/.test(customImageName)) {
    return res.status(400).json({ error: 'Некорректное имя Docker-образа.' });
  }
  const name = String(body.containerName || `${osType}-desktop-${Math.floor(Math.random() * 900 + 100)}`).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name)) {
    return res.status(400).json({ error: 'Имя контейнера: 1–64 символа, буквы, цифры, точка, дефис и подчёркивание.' });
  }

  const windowsVersions: Record<string, string> = { 'windows-xp': 'xp', 'windows-7': '7u', 'windows-8': '8e', 'windows-10': '10', 'windows-11': '11' };
  const windowsVersion = customImageName ? '' : windowsVersions[osType] || '';
  const isWindows = Boolean(windowsVersion);
  let image = customImageName;
  if (!image) {
    if (isWindows) image = 'dockurr/windows:6.04';
    else if (osType === 'ubuntu') image = 'accetto/ubuntu-vnc-xfce-g3';
    else if (osType === 'debian') image = 'ghcr.io/linuxserver/webtop:debian-xfce';
    else if (osType === 'kali') image = 'kasmweb/kali-rolling-desktop:1.16.0';
    else if (osType === 'alpine') image = 'ghcr.io/linuxserver/webtop:alpine-kde';
  }

  const customWebPort = body.webPort === undefined ? null : parseIntField(body.webPort, NaN);
  const customVncPort = body.vncPortInternal === undefined ? null : parseIntField(body.vncPortInternal, NaN);
  if (customImageName && (
    customWebPort === null || customVncPort === null ||
    !Number.isInteger(customWebPort) || customWebPort < 1 || customWebPort > 65535 ||
    !Number.isInteger(customVncPort) || customVncPort < 1 || customVncPort > 65535
  )) {
    return res.status(400).json({ error: 'Для пользовательского образа укажите корректные внутренние web- и VNC-порты.' });
  }

  let actualPort: number;
  let actualVncPort: number;
  try {
    actualPort = await getAvailablePort(requestedPort, 65335);
    actualVncPort = await getAvailablePort(actualPort + 100, 65435);
  } catch (err: any) {
    return res.status(503).json({ error: err.message });
  }
  const imgPorts = customImageName
    ? { web: customWebPort!, vnc: customVncPort! }
    : getImagePorts(image);
  const rdpSupported = ['ubuntu', 'debian', 'kali', ...Object.keys(windowsVersions)].includes(osType) && !customImageName;
  let rdpHostPort: number | null = null;
  try {
    if (userRdpPort !== null) rdpHostPort = await getAvailablePort(userRdpPort);
    else if (isWindows || rdpSupported) rdpHostPort = await getAvailablePort(actualVncPort + 100);
  } catch (err: any) {
    return res.status(503).json({ error: err.message });
  }
  const rdpUsername = rdpHostPort && !isWindows && rdpSupported ? LINUX_RDP_USERS[osType] : undefined;
  const rdpPassword = rdpUsername ? crypto.randomBytes(24).toString('hex') : undefined;

  let gpuEnabled = false;
  let gpuType: 'nvidia' | 'dri' | null = null;
  const devices: string[] = [];
  let storageDir: string | null = null;
  if (isWindows) {
    gpuType = hostGpuType();
    for (const dev of ['/dev/kvm', '/dev/net/tun', ...(gpuType === 'dri' ? ['/dev/dri/card0', '/dev/dri/renderD128'] : [])]) {
      if (fs.existsSync(dev) && !devices.includes(dev)) devices.push(dev);
    }
    gpuEnabled = body.gpu === true;
    if (gpuEnabled) {
      const gpuError = await assertGpuSupported(image, gpuType);
      if (gpuError) return res.status(400).json({ error: gpuError });
    }
    storageDir = path.join(dataDir, 'win-storage', name);
    try {
      fs.mkdirSync(storageDir, { recursive: true });
      seedWindowsIsoCache(storageDir, windowsVersion);
    } catch (err: any) {
      return res.status(500).json({ error: `Не удалось подготовить хранилище Windows: ${err.message}` });
    }
  }

  const env = [
    `RESOLUTION=${resolution}`,
    ...(isWindows ? [
      `VERSION=${windowsVersion}`,
      `RAM_SIZE=${Math.max(1, Math.ceil(ramMbVal / 1024))}G`,
      `CPU_CORES=${cpuVal}`,
      `GPU=${gpuEnabled ? 'Y' : 'N'}`,
      'DRIVERS=https://fedoraproject.org/wiki/Windows_Virtio_Drivers',
      ...(gpuEnabled && gpuType === 'nvidia' ? ['NVIDIA_VISIBLE_DEVICES=all', 'NVIDIA_DRIVER_CAPABILITIES=all'] : []),
    ] : []),
  ];
  const exposedPorts: Record<string, object> = {
    [`${imgPorts.web}/tcp`]: {},
    [`${imgPorts.vnc}/tcp`]: {},
    ...(rdpHostPort ? { '3389/tcp': {} } : {}),
  };
  const restart = { Name: restartPolicy, MaximumRetryCount: restartPolicy === 'on-failure' ? 5 : 0 };
  const createBody = {
    Image: image,
    Env: env,
    Labels: { 'io.fixcat.os': osType },
    ExposedPorts: exposedPorts,
    HostConfig: {
      RestartPolicy: restart,
      PortBindings: {
        [`${imgPorts.web}/tcp`]: [{ HostPort: String(actualPort) }],
        [`${imgPorts.vnc}/tcp`]: [{ HostPort: String(actualVncPort) }],
        ...(rdpHostPort ? { '3389/tcp': [{ HostPort: String(rdpHostPort) }] } : {}),
      },
      Memory: ramMbVal * 1024 * 1024,
      NanoCpus: cpuVal * 1_000_000_000,
      ...(isWindows ? {
        CapAdd: ['NET_ADMIN'],
        StopTimeout: 120,
        ...(storageDir ? { Binds: [`${storageDir}:/storage`] } : {}),
        ...(devices.length ? { Devices: devices.map((d) => ({ PathOnHost: d, PathInContainer: d, CgroupPermissions: 'mrw' })) } : {}),
        ...(gpuEnabled && gpuType === 'nvidia' ? { DeviceRequests: [{ Driver: 'nvidia', Count: -1, Capabilities: [['gpu']] }] } : {}),
      } : {}),
    },
  };
  const dockerCommand = `docker run -d --name ${name} -p ${actualPort}:${imgPorts.web} -p ${actualVncPort}:${imgPorts.vnc}${rdpHostPort ? ` -p ${rdpHostPort}:3389/tcp` : ''} --memory=${ramMbVal}m --cpus=${cpuVal} ${image}`;

  try {
    let created = await queryDockerSocket(`/containers/create?name=${encodeURIComponent(name)}`, 'POST', createBody);
    if (created.statusCode === 404) {
      const pulled = await queryDockerSocket(`/images/create?fromImage=${encodeURIComponent(image)}`, 'POST', undefined, 15 * 60 * 1000);
      if (pulled.statusCode >= 300) {
        return res.status(502).json({ error: pulled.data?.message || `Не удалось загрузить образ ${image}.`, dockerCommand });
      }
      created = await queryDockerSocket(`/containers/create?name=${encodeURIComponent(name)}`, 'POST', createBody);
    }
    if (created.statusCode >= 300 || !created.data?.Id) {
      return res.status(created.statusCode >= 400 && created.statusCode < 600 ? created.statusCode : 502).json({
        error: created.data?.message || `Docker не смог создать контейнер «${name}».`,
        dockerCommand,
      });
    }

    const containerId = created.data.Id;
    if (rdpUsername && rdpPassword) {
      rdpCredentials.set(containerId, { username: rdpUsername, password: rdpPassword, port: rdpHostPort!, createdAt: new Date().toISOString() });
      try {
        saveRdpCredentials();
      } catch {
        rdpCredentials.delete(containerId);
        await queryDockerSocket(`/containers/${encodeURIComponent(containerId)}?force=1`, 'DELETE').catch(() => {});
        return res.status(500).json({ error: 'Не удалось безопасно сохранить RDP-учётные данные; контейнер отменён.', dockerCommand });
      }
    }
    const started = await queryDockerSocket(`/containers/${encodeURIComponent(containerId)}/start`, 'POST');
    if (started.statusCode >= 300) {
      await queryDockerSocket(`/containers/${encodeURIComponent(containerId)}?force=1`, 'DELETE').catch(() => {});
      if (rdpCredentials.delete(containerId)) {
        try { saveRdpCredentials(); } catch { /* best effort */ }
      }
      return res.status(started.statusCode).json({ error: started.data?.message || 'Контейнер создан, но не запустился.', dockerCommand });
    }

    portRegistry.set(containerId, { name, port: actualPort, restart: restartPolicy, managed: true });
    savePortRegistry();
    recordEvent(customImageName ? 'custom-create' : 'create', `Запущен контейнер «${name}» (${image})`, containerId, containerId);
    if (rdpHostPort && !isWindows && rdpSupported && rdpPassword) {
      void bootstrapLinuxRdp(containerId, osType, rdpPassword);
    }
    return res.json({
      success: true,
      containerId,
      containerName: name,
      assignedPort: actualPort,
      assignedRdpPort: rdpHostPort,
      rdpCredentials: rdpUsername && rdpPassword ? { username: rdpUsername, password: rdpPassword } : undefined,
      dockerCommand,
      message: `Операционная система «${name}» создана и запущена на порту :${actualPort}.`,
    });
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Не удалось связаться с Docker API.', dockerCommand });
  }
});

// ==================== Remote Nodes (Узлы) ====================
// Panel-to-panel integration: master panel connects to slave panels via API key
// and can deploy containers, view hardware, and monitor system stats remotely.

interface NodeItem {
  id: string;
  name: string;
  ip: string;
  port: number;
  protocol?: 'http' | 'https';
  apiKey: string;
  createdAt: string;
}

interface NodeStatus {
  online: boolean;
  checkedAt: string;
  system?: any;
  containers?: any[];
  containerCount?: number;
  runningCount?: number;
  version?: string;
  hostname?: string;
}

const nodesFile = path.join(dataDir, 'nodes.json');
let nodes: NodeItem[] = [];
const nodeStatuses = new Map<string, NodeStatus>();

function loadNodes() {
  try {
    if (fs.existsSync(nodesFile)) {
      nodes = JSON.parse(fs.readFileSync(nodesFile, 'utf-8'));
      if (!Array.isArray(nodes)) nodes = [];
    }
  } catch {
    nodes = [];
  }
}

function saveNodes(): boolean {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    savePrivateJson(nodesFile, nodes);
    return true;
  } catch {
    return false;
  }
}

loadNodes();

// Whitelisted remote paths that may be proxied from the frontend
const PROXY_PATH_WHITELIST = [
  '/api/hardware',
  '/api/system',
  '/api/containers',
  '/api/autostarts',
  '/api/events',
  '/api/stats',
  '/api/config',
  '/api/docker',
  '/api/images',
  '/api/ports',
  '/api/update',
  '/api/nodes',
];

// noVNC / web links generated by a remote panel point at its own 'localhost'.
// When proxying containers from another device, rewrite the host to the node IP
// so links open on the actual machine (only safe when the panel reported localhost).
function rewriteContainerHosts(containers: any[], nodeIp: string): any[] {
  if (!Array.isArray(containers)) return containers;
  const localHosts = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);
  return containers.map((c) => {
    if (!c || !c.osInfo) return c;
    const rewrite = (url?: string): string | undefined => {
      if (!url) return url;
      try {
        const u = new URL(String(url));
        if (localHosts.has(u.hostname)) {
          u.hostname = nodeIp;
          return u.href;
        }
      } catch { /* keep original */ }
      return url;
    };
    const osInfo: any = { ...c.osInfo };
    if (osInfo.vncUrl) osInfo.vncUrl = rewrite(osInfo.vncUrl);
    if (osInfo.webUrl) osInfo.webUrl = rewrite(osInfo.webUrl);
    return { ...c, osInfo };
  });
}

function remoteRequest(node: NodeItem, pathStr: string, method = 'GET', body?: any): Promise<{ statusCode: number; data: any }> {
  return new Promise((resolve, reject) => {
    const client = node.protocol === 'https' ? https : http;
    const req = client.request(
      {
        hostname: node.ip,
        port: node.port || 3000,
        path: pathStr,
        method,
        timeout: 10000,
        headers: {
          'Content-Type': 'application/json',
          'X-Fixcat-Api-Key': node.apiKey,
          'User-Agent': 'Fixcat-OS-Manager/' + appVersion,
        },
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          let d: any = b;
          try { d = JSON.parse(b); } catch { /* plain text */ }
          resolve({ statusCode: res.statusCode || 500, data: d });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function refreshNodeStatus(node: NodeItem): Promise<void> {
  try {
    const [sysRes, contRes] = await Promise.all([
      remoteRequest(node, '/api/system'),
      remoteRequest(node, '/api/containers').catch(() => ({ statusCode: 500, data: null })),
    ]);
    const system = sysRes.statusCode === 200 ? sysRes.data : null;
    const containers = contRes.statusCode === 200 && contRes.data ? contRes.data.containers || [] : [];
    nodeStatuses.set(node.id, {
      online: !!system,
      checkedAt: new Date().toISOString(),
      system,
      containers: rewriteContainerHosts(containers, node.ip),
      containerCount: containers.length,
      runningCount: containers.filter((c: any) => c.State === 'running').length,
      version: system?.app?.version || system?.appVersion || null,
      hostname: system?.hostname || null,
    });
  } catch {
    nodeStatuses.set(node.id, {
      online: false,
      checkedAt: new Date().toISOString(),
    });
  }
}

setInterval(() => {
  nodes.forEach((n) => refreshNodeStatus(n));
}, 8000);

// GET /api/nodes — list all nodes with live status
app.get('/api/nodes', requireAdmin, (_req, res) => {
  const result = nodes.map((n) => ({
    ...n,
    apiKey: '••••••••••••',  // Never expose real key
    status: nodeStatuses.get(n.id) || { online: false, checkedAt: null },
  }));
  res.json({ nodes: result });
});

// GET /api/nodes/raw — internal-only helper (needs api key auth)
// Returns real API keys for remote proxying by frontend when deploying.
// Called ONLY by the panel itself, not exposed to UI.
// Access is gated by session auth; the frontend fetches this internally.

// POST /api/nodes — add a new node
app.post('/api/nodes', requireAdmin, async (req, res) => {
  const { name, ip, port, apiKey } = req.body;
  const protocol = req.body?.protocol === undefined ? 'https' : req.body.protocol;
  if (!ip || !apiKey) {
    return res.status(400).json({ error: 'IP и API ключ обязательны.' });
  }
  const nodeHost = typeof ip === 'string' ? ip.trim().replace(/^\[|\]$/g, '') : '';
  const nodePort = port === undefined || port === '' ? 3000 : Number(port);
  const hostIsDomain = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/.test(nodeHost);
  if (!nodeHost || (net.isIP(nodeHost) === 0 && !hostIsDomain)) {
    return res.status(400).json({ error: 'Укажите корректный IP-адрес или имя узла.' });
  }
  if (!Number.isInteger(nodePort) || nodePort < 1 || nodePort > 65535) {
    return res.status(400).json({ error: 'Порт узла должен быть числом от 1 до 65535.' });
  }
  if (protocol !== 'http' && protocol !== 'https') {
    return res.status(400).json({ error: 'Протокол узла должен быть http или https.' });
  }
  if (typeof apiKey !== 'string' || !/^[a-f0-9]{48,256}$/i.test(apiKey.trim())) {
    return res.status(400).json({ error: 'Формат API-ключа узла некорректен.' });
  }
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\0\r\n]/.test(name))) {
    return res.status(400).json({ error: 'Имя узла должно содержать от 1 до 80 символов.' });
  }
  if (nodes.length >= 32) return res.status(400).json({ error: 'Достигнут лимит подключённых узлов (32).' });
  if (nodes.some((node) => node.ip === nodeHost && node.port === nodePort)) {
    return res.status(409).json({ error: 'Этот узел уже добавлен.' });
  }
  const testNode: NodeItem = {
    id: '',
    name: (typeof name === 'string' && name.trim()) || `node-${nodeHost}`,
    ip: nodeHost,
    port: nodePort,
    protocol,
    apiKey: apiKey.trim(),
    createdAt: new Date().toISOString(),
  };

  // Test connection
  try {
    const { statusCode, data } = await remoteRequest(testNode, '/api/system');
    if (statusCode !== 200 || !data) {
      return res.status(400).json({ error: `Не удалось подключиться к панели на ${testNode.ip}:${testNode.port} — код ${statusCode}.` });
    }
    // Check it's actually a Fixcat panel (or compatible)
    if (!data.app && !data.hostname) {
      return res.status(400).json({ error: 'Удалённый сервер не является Fixcat OS Manager.' });
    }
    testNode.id = `node-${crypto.randomBytes(6).toString('hex')}`;
    testNode.name = name || data.hostname || testNode.ip;
    nodes.push(testNode);
    if (!saveNodes()) {
      nodes.pop();
      return res.status(500).json({ error: 'Не удалось сохранить узел в базе панели.' });
    }
    recordEvent('node-add', `Добавлен узел «${testNode.name}» (${testNode.ip}:${testNode.port})`);
    await refreshNodeStatus(testNode);
    res.json({
      success: true,
      node: { ...testNode, apiKey: '••••••••••••', status: nodeStatuses.get(testNode.id) },
      message: `Узел «${testNode.name}» успешно добавлен.`,
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Ошибка подключения к удалённой панели.' });
  }
});

// DELETE /api/nodes/:id — remove a node
app.delete('/api/nodes/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  const idx = nodes.findIndex((n) => n.id === id);
  if (idx === -1) return res.status(404).json({ error: 'Узел не найден.' });
  const removed = nodes.splice(idx, 1)[0];
  if (!saveNodes()) {
    nodes.splice(idx, 0, removed);
    return res.status(500).json({ error: 'Не удалось сохранить изменения списка узлов.' });
  }
  nodeStatuses.delete(removed.id);
  recordEvent('node-remove', `Узел «${removed.name}» удалён`);
  res.json({ success: true, message: `Узел «${removed.name}» удалён.` });
});

// POST /api/nodes/:id/test — test connection
app.post('/api/nodes/:id/test', requireAdmin, async (req, res) => {
  const node = nodes.find((n) => n.id === req.params.id);
  if (!node) return res.status(404).json({ error: 'Узел не найден.' });
  try {
    const { statusCode, data } = await remoteRequest(node, '/api/system');
    if (statusCode === 200 && data) {
      await refreshNodeStatus(node);
      return res.json({ success: true, system: data, status: nodeStatuses.get(node.id) });
    }
    res.status(400).json({ error: `Код ответа: ${statusCode}` });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Нет подключения.' });
  }
});

// POST /api/nodes/:id/proxy — proxy arbitrary allowed request to remote node
// Body: { path: string, method?: string, body?: any }
app.post('/api/nodes/:id/proxy', requireAdmin, async (req, res) => {
  const node = nodes.find((n) => n.id === req.params.id);
  if (!node) return res.status(404).json({ error: 'Узел не найден.' });
  const { path: targetPath, method = 'GET', body } = req.body || {};
  if (!targetPath || typeof targetPath !== 'string') {
    return res.status(400).json({ error: 'Укажите path.' });
  }
  const requestMethod = typeof method === 'string' ? method.toUpperCase() : '';
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(requestMethod)) {
    return res.status(400).json({ error: 'Недопустимый HTTP-метод прокси.' });
  }
  if (targetPath.length > 512 || !targetPath.startsWith('/api/') || targetPath.startsWith('//') || /[\0\r\n\\#]/.test(targetPath)) {
    return res.status(403).json({ error: 'Недопустимый путь.' });
  }
  let parsedPath: URL;
  try {
    parsedPath = new URL(targetPath, 'http://fixcat.invalid');
    const segments = parsedPath.pathname.split('/').map((segment) => decodeURIComponent(segment));
    if (parsedPath.origin !== 'http://fixcat.invalid' || segments.some((segment) => segment === '.' || segment === '..')) {
      return res.status(403).json({ error: 'Недопустимый путь.' });
    }
  } catch {
    return res.status(400).json({ error: 'Некорректный путь прокси.' });
  }
  const allowed = PROXY_PATH_WHITELIST.some((prefix) =>
    parsedPath.pathname === prefix || parsedPath.pathname.startsWith(`${prefix}/`)
  );
  if (!allowed) {
    return res.status(403).json({ error: `Путь "${targetPath}" не разрешён для проксирования.` });
  }
  try {
    const result = await remoteRequest(node, targetPath, requestMethod, body);
    if (result.data && targetPath.startsWith('/api/containers') && Array.isArray(result.data.containers)) {
      result.data.containers = rewriteContainerHosts(result.data.containers, node.ip);
    }
    res.status(result.statusCode).json(result.data);
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Узел недоступен.' });
  }
});

// --- INSTALLER & MODULES ROUTES (Fixcat installer engine) ---
registerInstallerRoutes(app, { requireAuth, requireAdmin });
registerHardwareRoutes(app, { requireAuth, requireAdmin, recordEvent });

// --- Panel & Component Update ---
const updateLog: string[] = [];
let updateRunning = false;

function appendUpdateLog(line: string) {
  updateLog.push(`[${new Date().toLocaleTimeString()}] ${line}`);
  if (updateLog.length > 500) updateLog.length = 500;
}

app.get('/api/update/status', requireAdmin, async (_req, res) => {
  try {
    const execOpts: any = { timeout: 5000, encoding: 'utf-8' };
    const commit = execSyncSafe('git rev-parse --short HEAD', execOpts).trim();
    const branch = execSyncSafe('git branch --show-current', execOpts).trim();
    let remoteUrl = '';
    try { remoteUrl = execSyncSafe('git remote get-url origin', execOpts).trim(); } catch { /* ignore */ }
    const behind = appConfig.enableAutoUpdateCheck
      ? await getBehindCount(branch)
      : null;
    res.json({
      running: updateRunning,
      commit,
      branch,
      remoteUrl,
      appVersion,
      updateChannel: appConfig.updateChannel || 'main',
      behind,
      lastLog: updateLog.slice(-30),
    });
  } catch (err: any) {
    res.json({ running: updateRunning, appVersion, commit: null, branch: null, error: err?.message, lastLog: updateLog.slice(-30) });
  }
});

async function getBehindCount(branch: string): Promise<number> {
  try {
    execSyncSafe('git fetch --quiet origin 2>/dev/null || true', { timeout: 15000, encoding: 'utf-8' });
    const out = execSyncSafe(`git rev-list --count HEAD..origin/${branch} 2>/dev/null || echo 0`, { timeout: 8000, encoding: 'utf-8' });
    return Number(out.trim()) || 0;
  } catch {
    return 0;
  }
}

function execSyncSafe(cmd: string, opts: any = {}): string {
  return execSync(cmd, { timeout: 120000, encoding: 'utf-8', ...opts });
}

app.post('/api/update/panel', requireAdmin, async (_req, res) => {
  if (updateRunning) return res.status(409).json({ error: 'Обновление уже запущено' });
  updateRunning = true;
  updateLog.length = 0;
  appendUpdateLog('Обновление панели запускается...');
  recordEvent('config', 'Запущено обновление панели');

  const channel = (appConfig.updateChannel || 'main').replace(/[^a-zA-Z0-9._-]/g, '');
  const projectRoot = __dirname;
  const script = `
  cd "${projectRoot}" && echo "--- git pull origin/${channel} ---" && \
  git fetch origin ${channel} && \
  git merge --ff-only FETCH_HEAD && \
echo "--- npm install ---" && \
npm install --no-audit --no-fund && \
echo "--- vite build ---" && \
npm run build && \
echo "--- update complete ---"`;

  const child = spawn('/bin/bash', ['-lc', script], { cwd: projectRoot });
  child.stdout?.on('data', (d: Buffer) => { appendUpdateLog(d.toString().trimEnd()); });
  child.stderr?.on('data', (d: Buffer) => { appendUpdateLog(d.toString().trimEnd()); });
  child.on('close', (code) => {
    appendUpdateLog(`Процесс завершён с кодом ${code}`);
    updateRunning = false;
    recordEvent('config', `Обновление панели завершено (exit ${code})`);
  });
  child.on('error', (err) => {
    appendUpdateLog(`Ошибка: ${err.message}`);
    updateRunning = false;
  });

  res.json({ success: true, message: 'Обновление запущено', channel });
});

app.post('/api/update/os-images', requireAdmin, async (_req, res) => {
  if (updateRunning) return res.status(409).json({ error: 'Обновление уже запущено' });
  updateRunning = true;
  updateLog.length = 0;
  appendUpdateLog('Обновление Docker-образов...');
  recordEvent('config', 'Запущено обновление Docker-образов');

  const images = getModuleImages();
  const script = images.map((img) => `docker pull ${img} && echo "OK: ${img}" || echo "FAIL: ${img}"`).join(' && ');
  const child = spawn('/bin/bash', ['-lc', script]);
  child.stdout?.on('data', (d: Buffer) => { appendUpdateLog(d.toString().trimEnd()); });
  child.stderr?.on('data', (d: Buffer) => { appendUpdateLog(d.toString().trimEnd()); });
  child.on('close', (code) => {
    appendUpdateLog(`Обновление образов завершено (exit ${code})`);
    updateRunning = false;
    recordEvent('config', `Обновление образов завершено (exit ${code})`);
  });
  child.on('error', (err) => {
    appendUpdateLog(`Ошибка: ${err.message}`);
    updateRunning = false;
  });

  res.json({ success: true, images, message: 'Обновление образов запущено' });
});

app.post('/api/update/restart', requireAdmin, async (_req, res) => {
  appendUpdateLog('Попытка перезапуска панели...');
  try {
    const hasSystemctl = execSyncSafe('command -v systemctl 2>/dev/null || echo no').trim();
    if (hasSystemctl === 'systemctl') {
      const out = execSyncSafe('systemctl restart fixcat.service 2>&1 || echo systemctl-restart-sent');
      res.json({ success: true, method: 'systemctl', message: 'Панель перезапущена', output: out });
      process.exit(0);
      return;
    }
    const hasPm2 = execSyncSafe('command -v pm2 2>/dev/null || echo no').trim();
    if (hasPm2 === 'pm2') {
      const out = execSyncSafe('pm2 restart all 2>&1');
      res.json({ success: true, method: 'pm2', message: 'Панель перезапущена через pm2', output: out });
      process.exit(0);
      return;
    }
    const cmd = `sleep 2 && cd "${__dirname}" && node dist/server.js &`;
    spawn('/bin/bash', ['-lc', cmd], { detached: true, stdio: 'ignore' }).unref();
    res.json({ success: true, method: 'detached', message: 'Панель перезапускается в фоне' });
    setTimeout(() => process.exit(0), 1500);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Не удалось перезапустить панель' });
  }
});

// ---------------------------------------------------------------------------
// AI Agent API — управление панелью внешним интеллектом (нейронкой)
// Любой агент с API-ключом может получить описание инструментов и выполнить их.
// Каждый инструмент соответствует конкретной кнопке/пункту панели и имеет свою
// метку доступа (read/write). Исполнение — через внутренний HTTP на API-ключе,
// поэтому логика совпадает с обычными эндпоинтами панели 1-в-1.
// ---------------------------------------------------------------------------

interface AiToolParam {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object';
  required?: boolean;
  description: string;
  enum?: string[];
}

interface AiTool {
  name: string;
  description: string;
  permission: 'read' | 'write';
  method: 'GET' | 'POST';
  path: string;
  params: AiToolParam[];
  fixedBody?: Record<string, any>;
}

const AI_TOOLS: AiTool[] = [
  // --- Контейнеры (вкладка «Контейнеры») ---
  { name: 'list_containers', description: 'Список всех контейнеров (ВМ/ОС) со статусом, портами и метриками', permission: 'read', method: 'GET', path: '/api/containers', params: [] },
  { name: 'container_inspect', description: 'Подробная информация о контейнере', permission: 'read', method: 'GET', path: '/api/containers/:id/inspect', params: [{ name: 'id', type: 'string', required: true, description: 'ID или имя контейнера' }] },
  { name: 'container_logs', description: 'Последние 150 строк логов контейнера', permission: 'read', method: 'GET', path: '/api/containers/:id/logs', params: [{ name: 'id', type: 'string', required: true, description: 'ID или имя контейнера' }] },
  { name: 'container_start', description: 'Запустить контейнер', permission: 'write', method: 'POST', path: '/api/containers/:id/action', fixedBody: { action: 'start' }, params: [{ name: 'id', type: 'string', required: true, description: 'ID или имя контейнера' }] },
  { name: 'container_stop', description: 'Остановить контейнер', permission: 'write', method: 'POST', path: '/api/containers/:id/action', fixedBody: { action: 'stop' }, params: [{ name: 'id', type: 'string', required: true, description: 'ID или имя контейнера' }] },
  { name: 'container_restart', description: 'Перезапустить контейнер', permission: 'write', method: 'POST', path: '/api/containers/:id/action', fixedBody: { action: 'restart' }, params: [{ name: 'id', type: 'string', required: true, description: 'ID или имя контейнера' }] },
  { name: 'container_remove', description: 'УДАЛИТЬ контейнер навсегда (деструктивно: удаляется ВМ и её Windows-хранилище, затем подчищаются одноразовые образы)', permission: 'write', method: 'POST', path: '/api/containers/:id/action', fixedBody: { action: 'remove' }, params: [{ name: 'id', type: 'string', required: true, description: 'ID или имя контейнера' }] },
  { name: 'container_rename', description: 'Переименовать контейнер', permission: 'write', method: 'POST', path: '/api/containers/:id/rename', params: [{ name: 'id', type: 'string', required: true, description: 'ID или имя контейнера' }, { name: 'name', type: 'string', required: true, description: 'Новое имя: 3-64 символа, буквы/цифры/точка/дефис/подчёркивание' }] },
  { name: 'deploy_container', description: 'Развернуть новую ОС/контейнер (кнопка «Развернуть ОС»): Ubuntu, Windows XP/7/8/10/11, Debian, Kali, Alpine или кастомный образ', permission: 'write', method: 'POST', path: '/api/containers/create', params: [
    { name: 'osType', type: 'string', description: 'ОС для развёртывания', enum: ['ubuntu', 'windows-xp', 'windows-7', 'windows-8', 'windows-10', 'windows-11', 'debian', 'kali', 'alpine'] },
    { name: 'containerName', type: 'string', description: 'Имя контейнера (по умолчанию сгенерируется автоматически)' },
    { name: 'vncPort', type: 'number', description: 'Свободный HTTP-порт web-интерфейса (по умолчанию 6082 или авто-подбор)' },
    { name: 'ramMb', type: 'number', description: 'RAM в МБ (по умолчанию из настроек панели)' },
    { name: 'cpuCores', type: 'number', description: 'Число ядер CPU (по умолчанию из настроек панели)' },
    { name: 'resolution', type: 'string', description: 'Разрешение рабочего стола, например 1920x1080' },
    { name: 'restartPolicy', type: 'string', enum: ['no', 'always', 'unless-stopped', 'on-failure'], description: 'Политика автозапуска при перезагрузке ПК' },
    { name: 'image', type: 'string', description: 'Кастомный Docker-образ вместо шаблона ОС, например kasmweb/kali-rolling-desktop:1.16.0' },
    { name: 'webPort', type: 'number', description: 'Внутренний web-порт кастомного образа' },
    { name: 'vncPortInternal', type: 'number', description: 'Внутренний VNC-порт кастомного образа' },
    { name: 'gpu', type: 'boolean', description: 'Выделить GPU (для Windows; автоопределяется NVIDIA/AMD/Intel)' },
    { name: 'rdpPort', type: 'number', description: 'Внешний RDP-порт (3389); Windows — сразу, Linux (ubuntu/debian/kali) — xrdp установится автоматически в контейнер; пусто — авто-подбор' },
  ] },
  { name: 'list_images', description: 'Список локальных Docker-образов', permission: 'read', method: 'GET', path: '/api/images', params: [] },

  // --- Дашборд / мониторинг ---
  { name: 'system_info', description: 'Информация о хосте: CPU, RAM, GPU, диск, сеть и версия панели', permission: 'read', method: 'GET', path: '/api/system', params: [] },
  { name: 'docker_info', description: 'Параметры Docker Engine: версия, ядро, число контейнеров', permission: 'read', method: 'GET', path: '/api/docker/info', params: [] },
  { name: 'stats_history', description: 'История метрик (CPU/RAM/GPU/диск)', permission: 'read', method: 'GET', path: '/api/stats/history', params: [] },
  { name: 'events', description: 'Журнал событий панели и Docker за последнее время', permission: 'read', method: 'GET', path: '/api/events', params: [] },

  // --- Связанные ПК (Узлы) ---
  { name: 'list_nodes', description: 'Список подключённых ПК (узлов) со статусом и последними данными', permission: 'read', method: 'GET', path: '/api/nodes', params: [] },
  { name: 'node_proxy', description: 'Выполнить разрешённый запрос к удалённой панели-узлу через прокси (контейнеры, автозапуск, события, статистика, настройки, обновление, оборудование, образы, порты, Docker-info)', permission: 'write', method: 'POST', path: '/api/nodes/:id/proxy', params: [
    { name: 'id', type: 'string', required: true, description: 'ID узла (см. list_nodes)' },
    { name: 'path', type: 'string', required: true, description: 'Путь на удалённой панели, например /api/containers или /api/containers/abc/logs' },
    { name: 'method', type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'], description: 'Метод запроса (по умолчанию GET)' },
    { name: 'body', type: 'object', description: 'Тело запроса для POST/PUT' },
  ] },

  // --- Автозапуск ---
  { name: 'list_autostarts', description: 'Список политик автозапуска контейнеров', permission: 'read', method: 'GET', path: '/api/autostarts', params: [] },
  { name: 'set_autostart', description: 'Установить политику автозапуска для контейнера', permission: 'write', method: 'POST', path: '/api/autostarts/:id', params: [{ name: 'id', type: 'string', required: true, description: 'ID контейнера' }, { name: 'policy', type: 'string', required: true, enum: ['no', 'always', 'unless-stopped', 'on-failure'], description: 'Политика автозапуска' }] },
  { name: 'autostarts_bulk', description: 'Применить политику автозапуска сразу ко всем контейнерам', permission: 'write', method: 'POST', path: '/api/autostarts/bulk', params: [{ name: 'policy', type: 'string', required: true, enum: ['no', 'always', 'unless-stopped', 'on-failure'], description: 'Политика' }, { name: 'state', type: 'boolean', description: 'true — применить ко всем' }] },

  // --- Оборудование (вкладка «Железо») ---
  { name: 'hardware_cpu', description: 'Текущая частота/нагрузка CPU и доступные губернаторы', permission: 'read', method: 'GET', path: '/api/hardware/cpu', params: [] },
  { name: 'hardware_fans', description: 'Скорость вентиляторов и допустимые уровни PWM', permission: 'read', method: 'GET', path: '/api/hardware/fans', params: [] },
  { name: 'hardware_swap', description: 'Состояние swap-файла', permission: 'read', method: 'GET', path: '/api/hardware/swap', params: [] },

  // --- Настройки / пользователи / обновление ---
  { name: 'list_users', description: 'Список пользователей панели с ролями', permission: 'read', method: 'GET', path: '/api/users', params: [] },
  { name: 'config_get', description: 'Конфигурация панели (порты, политики по умолчанию, коллекции)', permission: 'read', method: 'GET', path: '/api/config', params: [] },
  { name: 'ports_next', description: 'Следующий свободный порт для развёртывания', permission: 'read', method: 'GET', path: '/api/ports/next', params: [] },
  { name: 'update_panel', description: 'Обновить панель из GitLab/GitHub (долгий процесс, панель перезапустится)', permission: 'write', method: 'POST', path: '/api/update/panel', params: [] },
  { name: 'restart_panel', description: 'Перезапустить сервис панели', permission: 'write', method: 'POST', path: '/api/update/restart', params: [] },
];

const AI_TOOL_BY_NAME = new Map(AI_TOOLS.map((t) => [t.name, t] as const));

function buildToolUrl(tool: AiTool, params: Record<string, any>): { url: string; body: Record<string, any> } {
  let url = tool.path;
  const body: Record<string, any> = {};
  const query: string[] = [];
  for (const p of tool.params) {
    const value = params[p.name];
    if (p.required && value === undefined) {
      throw new Error(`Не хватает параметра "${p.name}": ${p.description}`);
    }
    if (value === undefined) continue;
    if (p.enum && !p.enum.includes(String(value))) {
      throw new Error(`Параметр "${p.name}" может принимать только: ${p.enum.join(', ')} (передано: ${value})`);
    }
    if (url.includes(`:${p.name}`)) {
      url = url.replace(`:${p.name}`, encodeURIComponent(String(value)));
    } else if (tool.method === 'GET') {
      query.push(`${encodeURIComponent(p.name)}=${encodeURIComponent(String(value))}`);
    } else {
      body[p.name] = value;
    }
  }
  if (query.length) url += '?' + query.join('&');
  return { url, body: { ...(tool.fixedBody || {}), ...body } };
}

// Внутренний вызов собственных эндпоинтов: 1-в-1 логика с обычным REST API панели
function aiSelfRequest(path: string, method: string, body: any): Promise<{ statusCode: number; data: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path,
        method,
        timeout: 180000,
        headers: {
          'Content-Type': 'application/json',
          'X-Fixcat-Api-Key': appConfig.apiKey || '',
          'User-Agent': 'Fixcat-OS-Manager-Agent/' + appVersion,
        },
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          let d: any = b;
          try { d = JSON.parse(b); } catch { /* plain text */ }
          resolve({ statusCode: res.statusCode || 500, data: d });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Превышен таймаут (180 с).')); });
    if (body && Object.keys(body).length) req.write(JSON.stringify(body));
    req.end();
  });
}

function abridgeAiData(data: any): any {
  try {
    const s = JSON.stringify(data);
    if (s.length <= 200000) return data;
    return { truncated: true, bytes: s.length, note: 'Ответ слишком большой, показано начало', preview: s.slice(0, 120000) + '…' };
  } catch {
    return data;
  }
}

// GET /api/ai/tools — манифест инструментов для нейронки (что умеет панель)
app.get('/api/ai/tools', requireAuth, (_req, res) => {
  res.json({
    ok: true,
    agent: 'Fixcat OS Manager Agent',
    version: appVersion,
    basePath: '/api',
    authHeader: 'X-Fixcat-Api-Key',
    tools: AI_TOOLS,
  });
});

// POST /api/ai/run — выполнить инструмент нейронкой
// Тело: { "tool": "container_logs", "params": { "id": "..." } }
app.post('/api/ai/run', requireAdmin, async (req, res) => {
  const { tool: toolName, params } = req.body || {};
  const tool = AI_TOOL_BY_NAME.get(String(toolName || ''));
  if (!tool) {
    return res.status(404).json({
      ok: false,
      error: `Инструмент "${toolName}" не найден. Доступно: ${AI_TOOLS.map((t) => t.name).join(', ')}`,
    });
  }
  const p: Record<string, any> = params && typeof params === 'object' ? params : {};
  let built: { url: string; body: Record<string, any> };
  try {
    built = buildToolUrl(tool, p);
  } catch (e: any) {
    return res.status(400).json({ ok: false, tool: tool.name, error: e.message });
  }
  try {
    const { statusCode, data: raw } = await aiSelfRequest(built.url, tool.method, built.body);
    const data = abridgeAiData(raw);
    return res.status(statusCode).json({ ok: statusCode < 400, status: statusCode, tool: tool.name, data });
  } catch (e: any) {
    return res.status(502).json({ ok: false, tool: tool.name, error: e?.message || 'Внутренний вызов API не удался' });
  }
});

// Start Express + Vite
async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    // dist/ is written next to dist/server.js, so resolve it relative to __dirname
    const distDir =
      fs.existsSync(path.join(__dirname, 'dist', 'index.html'))
        ? path.join(__dirname, 'dist')
        : fs.existsSync(path.join(__dirname, 'index.html'))
        ? __dirname
        : path.join(__dirname, 'dist');

    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, BIND_HOST, () => {
    console.log(`[Fixcat OS Manager] Server running on http://${BIND_HOST}:${PORT}`);
    if (process.env.NODE_ENV === 'production' && BIND_HOST !== '127.0.0.1' && BIND_HOST !== '::1') {
      console.warn('[Fixcat OS Manager] HTTP is unencrypted. Use HTTPS termination or bind to loopback behind a trusted reverse proxy.');
    }
    loadPortRegistry();
    fetchAndReconcile().catch(() => {});
  });
}

startServer();
