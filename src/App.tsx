import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Sidebar } from './components/Sidebar';
import { Header } from './components/Header';
import { DashboardView } from './components/DashboardView';
import { ContainersView } from './components/ContainersView';
import { ResourceMonitorView } from './components/ResourceMonitorView';
import { NoVncFullView } from './components/NoVncFullView';
import { NoVncModal } from './components/NoVncModal';
import { LogsModal } from './components/LogsModal';
import { DeployModal } from './components/DeployModal';
import { SettingsView } from './components/SettingsView';
import { InstallerExportView } from './components/InstallerExportView';
import { ModulesView } from './components/ModulesView';
import { AutostartView } from './components/AutostartView';
import { UsersView } from './components/UsersView';
import { HardwareView } from './components/HardwareView';
import { NodesView } from './components/NodesView';
import { AuthView } from './components/AuthView';
import { ChangePasswordModal } from './components/ChangePasswordModal';
import { useTheme } from './lib/useTheme';
import { ContainerItem, SystemInfo, MetricHistoryPoint, AuthStatus, NodeItem } from './types';
import { CheckCircle2, AlertCircle, Info } from 'lucide-react';

export default function App() {
  const { theme, setTheme } = useTheme();
  const [currentTab, setCurrentTab] = useState<string>('dashboard');
  const [containers, setContainers] = useState<ContainerItem[]>([]);
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [history, setHistory] = useState<MetricHistoryPoint[]>([]);
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [activeNodeId, setActiveNodeId] = useState<string>(
    () => localStorage.getItem('fixcat_active_node') || 'local'
  );
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  // Live refresh: panel always polls in real-time (no manual interval selection)
  const LIVE_REFRESH_MS = 5000;
  const fetchInFlight = useRef(false);

  // Auth State
  const [authStatus, setAuthStatus] = useState<AuthStatus>({
    isRegistered: true,
    isAuthenticated: false,
  });
  const [authToken, setAuthToken] = useState<string | null>(() => localStorage.getItem('fixcat_auth_token'));

  // Modals state
  const [activeNoVncModal, setActiveNoVncModal] = useState<ContainerItem | null>(null);
  const [activeLogsModal, setActiveLogsModal] = useState<ContainerItem | null>(null);
  const [isDeployModalOpen, setIsDeployModalOpen] = useState<boolean>(false);
  const [deployTemplate, setDeployTemplate] = useState<string | undefined>();
  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState(false);

  // Toast notifications
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'info' } | null>(null);

  const showToast = (message: string, type: 'success' | 'error' | 'info' = 'success', durationMs = 3500) => {
    setToast({ message, type });
    setTimeout(() => {
      setToast((prev) => (prev?.message === message ? null : prev));
    }, durationMs);
  };

  // Device-aware fetch: routes any /api/* call to the active node through the
  // master's proxy when a connected node is selected ("local" = this panel).
  const api = useCallback(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (activeNodeId === 'local') {
        const headers = new Headers(init?.headers);
        if (authToken) headers.set('Authorization', `Bearer ${authToken}`);
        return fetch(input, { ...init, headers });
      }
      const path = typeof input === 'string' ? input : String(input);
      let body: any;
      if (init?.body) {
        try {
          body = JSON.parse(String(init.body));
        } catch {
          body = undefined;
        }
      }
      return fetch(`/api/nodes/${activeNodeId}/proxy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({
          path,
          method: init?.method || 'GET',
          body,
        }),
      });
    },
    [activeNodeId, authToken]
  );

  // Check Auth Status on Mount
  const checkAuthStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/status', {
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
      });
      if (res.ok) {
        const data = await res.json();
        setAuthStatus({
          isRegistered: data.isRegistered,
          isAuthenticated: data.isAuthenticated,
          username: data.username,
          role: data.role,
        });
      }
    } catch {
      // Auth check error
    }
  }, [authToken]);

  useEffect(() => {
    checkAuthStatus();
  }, [checkAuthStatus]);

  useEffect(() => {
    const panelTitle = systemInfo?.config?.panelTitle?.trim();
    document.title = panelTitle || 'Fixcat OS Manager';
  }, [systemInfo?.config?.panelTitle]);

  // Login Handler
  const handleLogin = async (username: string, pass: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: pass }),
      });
      const data = await res.json();
      if (res.ok && data.token) {
        localStorage.setItem('fixcat_auth_token', data.token);
        setAuthToken(data.token);
        setAuthStatus({ isRegistered: true, isAuthenticated: true, username: data.username, role: data.role });
        setCurrentTab('dashboard');
        setActiveNodeId('local');
        localStorage.setItem('fixcat_active_node', 'local');
        showToast('Добро пожаловать в Fixcat OS Manager!', 'success');
        return true;
      }
    } catch {
      // Login error
    }
    return false;
  };

  // Register Handler
  const handleRegister = async (username: string, pass: string, setupToken: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: pass, setupToken }),
      });
      const data = await res.json();
      if (res.ok && data.token) {
        localStorage.setItem('fixcat_auth_token', data.token);
        setAuthToken(data.token);
        setAuthStatus({ isRegistered: true, isAuthenticated: true, username: data.username, role: data.role });
        setCurrentTab('dashboard');
        setActiveNodeId('local');
        localStorage.setItem('fixcat_active_node', 'local');
        showToast('Аккаунт администратора создан!', 'success');
        return true;
      }
    } catch {
      // Register error
    }
    return false;
  };

  // Logout Handler
  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
      });
    } catch {
      // Logout error
    }
    localStorage.removeItem('fixcat_auth_token');
    localStorage.removeItem('fixcat_active_node');
    setAuthToken(null);
    setActiveNodeId('local');
    setAuthStatus((prev) => ({ ...prev, isAuthenticated: false }));
    showToast('Вы вышли из панели управления', 'info');
  };

  const handleChangePassword = async (currentPassword: string, newPassword: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { success: false, error: data.error || 'Не удалось изменить пароль.' };
      showToast(data.message || 'Пароль изменён.', 'success');
      return { success: true };
    } catch {
      return { success: false, error: 'Ошибка сети при смене пароля.' };
    }
  };

  // Fetch data
  const fetchData = useCallback(async () => {
    if (!authStatus.isAuthenticated || fetchInFlight.current) return;
    fetchInFlight.current = true;
    setIsRefreshing(true);
    const isRemote = activeNodeId && activeNodeId !== 'local';
    try {
      // Always fetch the master's system info so we always have the live node list.
      // When remote is active, this is the ONLY call that goes directly to this panel;
      // everything else goes through the api() proxy.
      const localSysRes = await fetch(
        '/api/system',
        authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : {}
      );
      let localSystem: any = null;
      if (localSysRes.ok) {
        localSystem = await localSysRes.json();
        setNodes(localSystem.nodes || []);
        if (!isRemote) setSystemInfo(localSystem);
      }

      if (isRemote) {
        const [contRes, sysRes, histRes] = await Promise.all([
          api('/api/containers'),
          api('/api/system'),
          api('/api/stats/history'),
        ]);
        if (contRes.ok) {
          const cData = await contRes.json();
          setContainers(cData.containers || []);
        }
        if (sysRes.ok) {
          const sData = await sysRes.json();
          // Merge master's nodes into the remote system so views still see
          // the full network topology.
          sData.nodes = localSystem?.nodes || [];
          setSystemInfo(sData);
        }
        if (histRes.ok) {
          const hData = await histRes.json();
          setHistory(hData.history || []);
        }
      } else {
        const [contRes, histRes] = await Promise.all([
          api('/api/containers'),
          api('/api/stats/history'),
        ]);
        if (contRes.ok) {
          const cData = await contRes.json();
          setContainers(cData.containers || []);
        }
        if (histRes.ok) {
          const hData = await histRes.json();
          setHistory(hData.history || []);
        }
      }
    } catch (err) {
      console.error('Failed to fetch data:', err);
    } finally {
      fetchInFlight.current = false;
      setIsRefreshing(false);
      setLastUpdated(new Date());
    }
  }, [authStatus.isAuthenticated, api, activeNodeId, authToken]);

  // Switch active device; refetch happens automatically because fetchData
  // depends on activeNodeId through the api() helper.
  const handleChangeNode = useCallback((id: string) => {
    setActiveNodeId(id);
    localStorage.setItem('fixcat_active_node', id);
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Live auto-refresh timer (always on while authenticated)
  useEffect(() => {
    if (!authStatus.isAuthenticated) return;
    const timer = setInterval(() => {
      fetchData();
    }, LIVE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [LIVE_REFRESH_MS, fetchData, authStatus.isAuthenticated]);

  // Action handler (Start/Stop/Restart/Remove/Pause/Unpause)
  const handleContainerAction = async (id: string, action: string) => {
    try {
      const res = await api(`/api/containers/${id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await res.json();
      if (res.ok) {
        showToast(data.message || `Действие ${action} выполнено успешно!`, 'success');
        fetchData();
      } else {
        showToast(data.error || 'Ошибка выполнения действия', 'error');
      }
    } catch {
      showToast('Ошибка сетевого запроса к Docker', 'error');
    }
  };

  // Full Automated Deploy handler (local or remote node)
  const handleDeployContainer = async (config: any) => {
    const { nodeId, ...payload } = config || {};
    try {
      let res: Response;
      if (nodeId && nodeId !== 'local') {
        res = await fetch(`/api/nodes/${nodeId}/proxy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
          body: JSON.stringify({ path: '/api/containers/create', method: 'POST', body: payload }),
        });
      } else {
        res = await fetch('/api/containers/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
          body: JSON.stringify(payload),
        });
      }
      const data = await res.json();
      if (res.ok) {
        const rdpInfo = data.rdpCredentials
          ? ` RDP :${data.assignedRdpPort} — логин ${data.rdpCredentials.username}, пароль ${data.rdpCredentials.password}.`
          : '';
        showToast(`${data.message || 'ОС успешно развернута и запущена!'}${rdpInfo}`, rdpInfo ? 'info' : 'success', rdpInfo ? 15000 : 3500);
        setIsDeployModalOpen(false);
        setDeployTemplate(undefined);
        await fetchData();
        setCurrentTab('novnc');
        return true;
      } else {
        showToast(data.error || 'Ошибка автоматического развертывания', 'error');
        throw new Error(data.error || 'Ошибка развертывания');
      }
    } catch (err: any) {
      showToast(err?.message || 'Ошибка выполнения сетевого запроса', 'error');
      throw err;
    }
  };

  const handleLaunchModule = (templateId: string) => {
    setDeployTemplate(templateId);
    setIsDeployModalOpen(true);
  };

  const handleOpenDeploy = () => {
    setDeployTemplate(undefined);
    setIsDeployModalOpen(true);
  };

  const handleCloseDeploy = () => {
    setDeployTemplate(undefined);
    setIsDeployModalOpen(false);
  };

  // Update Config handler
  const handleUpdateConfig = async (cfg: any) => {
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify(cfg),
      });
      if (res.ok) {
        showToast('Настройки успешно сохранены!', 'success');
        fetchData();
      }
    } catch {
      showToast('Ошибка сохранения конфигурации', 'error');
    }
  };

  // If user is not authenticated -> show Login / Register screen
  if (!authStatus.isAuthenticated) {
    return (
      <AuthView
        isRegistered={authStatus.isRegistered}
        onLogin={handleLogin}
        onRegister={handleRegister}
      />
    );
  }

  const runningCount = containers.filter((c) => c.State === 'running').length;
  const isDockerConnected = systemInfo?.docker?.socketAvailable || systemInfo?.docker?.mode === 'connected';
  const isAdmin = authStatus.role === 'admin';
  const activeNode = activeNodeId && activeNodeId !== 'local' ? nodes.find((n) => n.id === activeNodeId) || null : null;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-paper text-ink-2 font-sans select-none">
      {/* Fixcat OS Manager Sidebar */}
      <Sidebar
        currentTab={currentTab}
        setCurrentTab={setCurrentTab}
        runningCount={runningCount}
        totalCount={containers.length}
        isDockerConnected={Boolean(isDockerConnected)}
        isOpenMobile={mobileMenuOpen}
        isAdmin={isAdmin}
        onCloseMobile={() => setMobileMenuOpen(false)}
        mobileOpen={mobileMenuOpen}
        setMobileOpen={setMobileMenuOpen}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-paper">
        <Header
          currentTab={currentTab}
          systemInfo={systemInfo}
          onOpenDeploy={handleOpenDeploy}
          onRefresh={fetchData}
          isRefreshing={isRefreshing}
          onOpenQuickVnc={() => setCurrentTab('novnc')}
          onToggleMobileMenu={() => setMobileMenuOpen(!mobileMenuOpen)}
          onLogout={handleLogout}
          username={authStatus.username}
          role={authStatus.role || null}
          isAdmin={isAdmin}
          lastUpdated={lastUpdated}
          nodes={nodes}
          activeNodeId={activeNodeId}
          onChangeNode={handleChangeNode}
          theme={theme}
          onThemeChange={setTheme}
          onChangePassword={() => setIsPasswordModalOpen(true)}
        />

        <main className="flex-1 overflow-y-auto p-3 sm:p-6 lg:p-8">
          {currentTab === 'dashboard' && (
            <DashboardView
              containers={containers}
              systemInfo={systemInfo}
              history={history}
              onOpenNoVnc={(c) => setActiveNoVncModal(c)}
              onOpenLogs={(c) => setActiveLogsModal(c)}
              onContainerAction={handleContainerAction}
              onNavigateTab={(tab) => setCurrentTab(tab)}
              onOpenDeploy={handleOpenDeploy}
              api={api}
              nodes={nodes}
              isAdmin={isAdmin}
            />
          )}

          {currentTab === 'containers' && (
            <ContainersView
              containers={containers}
              onOpenNoVnc={(c) => setActiveNoVncModal(c)}
              onOpenLogs={(c) => setActiveLogsModal(c)}
              onContainerAction={handleContainerAction}
              onOpenDeploy={handleOpenDeploy}
              onRefresh={fetchData}
              isRefreshing={isRefreshing}
              api={api}
              remoteIp={activeNode?.ip || null}
              isAdmin={isAdmin}
              showToast={showToast}
            />
          )}

          {currentTab === 'nodes' && (
            <NodesView
              authToken={authToken}
              showToast={showToast}
            />
          )}

          {currentTab === 'resources' && (
            <ResourceMonitorView
              containers={containers}
              systemInfo={systemInfo}
              history={history}
            />
          )}

          {currentTab === 'novnc' && (
            <NoVncFullView
              containers={containers}
              onContainerAction={handleContainerAction}
              isAdmin={isAdmin}
            />
          )}

          {currentTab === 'autostart' && (
            <AutostartView api={api} />
          )}

          {currentTab === 'users' && (
            <UsersView
              authToken={authToken}
              currentUser={authStatus.username || ''}
              currentRole={authStatus.role || 'user'}
              onUsersChanged={fetchData}
              showToast={showToast}
            />
          )}

          {currentTab === 'modules' && (
            <ModulesView authToken={authToken} onLaunch={handleLaunchModule} />
          )}

          {currentTab === 'installer' && (
            <InstallerExportView authToken={authToken} />
          )}

          {currentTab === 'settings' && (
            <SettingsView
              systemInfo={systemInfo}
              authToken={authToken}
              api={api}
              onConfigChanged={fetchData}
            />
          )}

          {currentTab === 'hardware' && (
            <HardwareView
              authToken={authToken}
              showToast={showToast}
              nodes={nodes}
            />
          )}
        </main>
      </div>

      {/* Modals */}
      {activeNoVncModal && (
        <NoVncModal
          container={activeNoVncModal}
          onClose={() => setActiveNoVncModal(null)}
        />
      )}

      {activeLogsModal && (
        <LogsModal
          container={activeLogsModal}
          onClose={() => setActiveLogsModal(null)}
          api={api}
        />
      )}

      {isDeployModalOpen && (
        <DeployModal
          onClose={handleCloseDeploy}
          onDeploy={handleDeployContainer}
          nodes={nodes}
          api={api}
          defaultNode={activeNodeId !== 'local' ? activeNodeId : undefined}
          authToken={authToken}
          initialTemplate={deployTemplate}
          defaultTemplate={systemInfo?.config?.defaultOsTemplate}
          defaultRamMb={systemInfo?.config?.defaultRamMb}
          defaultCpuCores={systemInfo?.config?.defaultCpuCores}
          defaultResolution={systemInfo?.config?.defaultResolution}
          defaultRestartPolicy={systemInfo?.config?.defaultRestartPolicy}
        />
      )}

      {isPasswordModalOpen && (
        <ChangePasswordModal
          onClose={() => setIsPasswordModalOpen(false)}
          onSubmit={handleChangePassword}
        />
      )}

      {/* Floating Toast Banner */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 px-4 py-3 rounded-2xl shadow-2xl border flex items-center space-x-2.5 text-xs font-semibold backdrop-blur-md animate-fade-in max-w-sm ${
            toast.type === 'success'
              ? 'bg-emerald-950/90 text-emerald-200 border-emerald-500/40 shadow-emerald-950/50'
              : toast.type === 'error'
              ? 'bg-rose-950/90 text-rose-200 border-rose-500/40 shadow-rose-950/50'
              : 'bg-blue-950/90 text-blue-200 border-blue-500/40 shadow-blue-950/50'
          }`}
        >
          {toast.type === 'success' && <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />}
          {toast.type === 'error' && <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />}
          {toast.type === 'info' && <Info className="w-4 h-4 text-blue-400 shrink-0" />}
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}
