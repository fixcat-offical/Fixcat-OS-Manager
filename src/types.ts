export interface OSInfo {
  type: string; // 'ubuntu' | 'windows-xp' | 'windows' | 'debian' | 'alpine' | 'arch' | 'kali' | 'fedora' | 'linux';
  displayName: string;
  distro: string;
  version: string;
  icon: string;
  desktopEnv: string;
  noVncPort: number | null;
  rdpPort?: number | null;
  vncPath: string;
  vncUrl: string | null;
  resolution: string;
  description: string;
}

export interface ContainerStats {
  cpuPercent: number;
  memoryUsage: number; // in bytes
  memoryLimit: number; // in bytes
  memoryPercent: number;
  networkRx: number; // in bytes
  networkTx: number; // in bytes
  blockRead: number;
  blockWrite: number;
  blockIoAvailable?: boolean;
  pids: number;
}

export interface PortMapping {
  IP?: string;
  PrivatePort: number;
  PublicPort?: number;
  Type: string;
}

export interface ContainerItem {
  Id: string;
  Names: string[];
  Image: string;
  ImageID: string;
  Command: string;
  Created: number;
  State: 'running' | 'paused' | 'exited' | 'restarting' | 'dead' | string;
  Status: string;
  Ports: PortMapping[];
  Labels: Record<string, string>;
  osInfo: OSInfo;
  stats: ContainerStats;
  isRealDocker?: boolean;
  env?: string[];
  mounts?: any[];
}

export interface GpuInfo {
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

export interface SystemInfo {
  app?: { name: string; version: string };
  hostname: string;
  platform: string;
  arch: string;
  release: string;
  uptime: number;
  cpus: {
    count: number;
    model: string;
    speed: number;
  };
  memory: {
    total: number;
    free: number;
    used: number;
    percent: number;
  };
  disk?: { total: number; used: number; free: number; percent: number };
  network?: { rx: number; tx: number } | null;
  gpus?: GpuInfo[];
  loadAvg: number[];
  docker: {
    socketPath: string;
    socketAvailable: boolean;
    tcpHost: string;
    mode: 'connected' | 'emulated';
  };
  config: {
    hostIp?: string;
    dockerSocketPath?: string | null;
    dockerTcpHost?: string | null;
    panelTitle?: string;
    enableGpuTelemetry?: boolean;
    networkPollingEnabled?: boolean;
    defaultOsTemplate?: string;
    defaultRamMb?: number;
    defaultCpuCores?: number;
    defaultResolution?: string;
    defaultRestartPolicy?: string;
    refreshInterval: number;
    autoDetectNoVnc: boolean;
  };
  nodes?: NodeItem[];
}

export interface MetricHistoryPoint {
  timestamp: string;
  time: string;
  hostCpu: number;
  hostRam: number;
  gpuUsage?: (number | null)[];
  containers: Record<string, { cpu: number; ramMb: number }>;
}

export interface AuthStatus {
  isRegistered: boolean;
  isAuthenticated: boolean;
  username?: string;
  role?: 'admin' | 'user' | null;
}

export interface UserRecord {
  username: string;
  createdAt: string;
  role?: 'admin' | 'user';
  status?: 'active' | 'disabled';
  lastLoginAt?: string;
}

export interface NodeStatus {
  online: boolean;
  checkedAt: string | null;
  system?: SystemInfo;
  containers?: ContainerItem[];
  containerCount?: number;
  runningCount?: number;
  version?: string;
  hostname?: string;
}

export interface NodeItem {
  id: string;
  name: string;
  ip: string;
  port: number;
  protocol?: 'http' | 'https';
  apiKey: string;
  createdAt: string;
  status?: NodeStatus;
}
