import { ReactElement, useEffect, useMemo, useState } from 'react';
import { Navigate, Routes, Route } from 'react-router-dom';
import { DemoBanner } from '../DemoBanner';
import { useIdleTracker } from '../../hooks/useIdleTracker';
import { useNavigationTracker } from '../../hooks/useNavigationTracker';
import { useCliPanel } from '../../hooks/useCliPanel';
import { useValkeyAutoLink } from '../../hooks/useValkeyAutoLink';
import { UpdateBanner } from '../UpdateBanner';
import { NoConnectionsGuard } from '../NoConnectionsGuard';
import { OPEN_ADD_CONNECTION_EVENT } from '../../lib/addConnectionIntent';
import { LiveConnectionGuard } from '../LiveConnectionGuard';
import { VectorSearchGuard } from '../VectorSearchGuard';
import { KvCacheGuard } from '../KvCacheGuard';
import { KvCache } from '../../pages/KvCache';
import { CliPanel } from '../CliPanel';
import { Dashboard } from '../../pages/Dashboard';
import { Fleet } from '../../pages/Fleet';
import { SlowLog } from '../../pages/SlowLog';
import { Latency } from '../../pages/Latency';
import { Clients } from '../../pages/Clients';
import { AuditTrail } from '../../pages/AuditTrail';
import { ClientAnalytics } from '../../pages/ClientAnalytics';
import { ClientAnalyticsDeepDive } from '../../pages/ClientAnalyticsDeepDive';
import { AiAssistant } from '../../pages/AiAssistant';
import { AnomalyDashboard } from '../../pages/AnomalyDashboard';
import { AiCacheMemory } from '../../pages/AiCacheMemory';
import { AiTraces } from '../../pages/AiTraces';
import { KeyAnalytics } from '../../pages/KeyAnalytics';
import { BulkDelete } from '../../pages/BulkDelete';
import { ClusterDashboard } from '../../pages/ClusterDashboard';
import { Settings } from '../../pages/Settings';
import { Webhooks } from '../../pages/Webhooks';
import { MigrationPage } from '../../pages/MigrationPage';
import { MigrationPlanProvider } from '../migration/MigrationPlanProvider';
import { VectorSearch } from '../../pages/VectorSearch';
import { VectorAi } from '../../pages/VectorAi';
import { InferenceLatency } from '../../pages/InferenceLatency';
import { MetricForecasting } from '../../pages/MetricForecasting';
import { ScalingReadiness } from '../../pages/ScalingReadiness';
import { SessionExplorer } from '../../pages/SessionExplorer';
import { CacheSimulator } from '../../pages/CacheSimulator';
import { CacheSimulatorGuard } from '../CacheSimulatorGuard';
import { CacheProposals } from '../../pages/CacheProposals';
import { Actions } from '../../pages/Actions';
import { Outcomes } from '../../pages/Outcomes';
import { Monitor } from '../../pages/Monitor';
import { MonitorSession } from '../../pages/MonitorSession';
import { IncidentByEvent } from '../../pages/IncidentByEvent';
import { IncidentDetail } from '../../pages/IncidentDetail';
import { Security } from '../../pages/Security';

import { useAuth } from '../../contexts/AuthContext';
import { AppSidebar } from './AppSidebar.tsx';
import { FeedbackModal } from './FeedbackModal';
import { RestrictedRoute } from './RestrictedRoute';
import { ShortcutsOverlay } from '@/components/layout/ShortcutsOverlay';
import { useAppKeybindings } from '@/keybindings/useAppKeybindings';
import { ConnectionSwitcherOpenContext } from '@/components/connection-selector/switcher-open-context';
import { useSidebar } from '@/components/ui/sidebar';
import { SidebarProvider } from '@/components/ui/sidebar.tsx';

export function AppLayout(): ReactElement {
  return (
    <SidebarProvider>
      <AppLayoutInner />
    </SidebarProvider>
  );
}

/**
 * Split out so the keybindings can reach `useSidebar`, which only exists
 * inside `SidebarProvider`.
 */
function AppLayoutInner(): ReactElement {
  const { user, isCloud, mode } = useAuth();
  const cloudUser = isCloud ? user : null;
  const showAccountSections = isCloud === true || mode === 'self-hosted';
  const [showFeedback, setShowFeedback] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const cliPanel = useCliPanel();
  const { toggleSidebar, isMobile, setOpen, setOpenMobile } = useSidebar();

  const switcherState = useMemo(() => {
    return { open: switcherOpen, setOpen: setSwitcherOpen };
  }, [switcherOpen]);

  useAppKeybindings(
    {
      toggleCli: cliPanel.toggle,
      toggleSidebar,
      openConnectionSwitcher: () => {
        // The switcher is inside the sidebar, so reveal that first — on mobile
        // it is a Sheet whose contents do not exist while closed.
        if (isMobile) {
          setOpenMobile(true);
        } else {
          setOpen(true);
        }
        setSwitcherOpen(true);
      },
      showShortcuts: () => setShowShortcuts(true),
    },
    { isCloud: cloudUser !== null, shortcutsOpen: showShortcuts },
  );
  useIdleTracker();
  useNavigationTracker();
  // The Add Connection dialog lives inside the sidebar, which on mobile is a
  // Sheet whose contents are unmounted while closed — so a request from the
  // empty-state buttons would reach no listener. Reveal the sidebar first (the
  // same thing the connection switcher does above), which mounts the dialog;
  // it then consumes the stashed request.
  useEffect(() => {
    const reveal = () => {
      if (isMobile) {
        setOpenMobile(true);
      } else {
        setOpen(true);
      }
    };
    window.addEventListener(OPEN_ADD_CONNECTION_EVENT, reveal);
    return () => window.removeEventListener(OPEN_ADD_CONNECTION_EVENT, reveal);
  }, [isMobile, setOpen, setOpenMobile]);
  // Mirror ready managed Valkey instances into the connection list app-wide, so
  // linking doesn't depend on the Add Connection dialog staying open.
  useValkeyAutoLink(cloudUser);

  return (
    <ConnectionSwitcherOpenContext.Provider value={switcherState}>
      <div className="min-h-screen bg-background w-full">
        <AppSidebar
          cloudUser={cloudUser}
          onFeedbackClick={() => setShowFeedback(true)}
          onShortcutsClick={() => setShowShortcuts(true)}
        />

        {showFeedback && <FeedbackModal onClose={() => setShowFeedback(false)} />}
        {showShortcuts && <ShortcutsOverlay onClose={() => setShowShortcuts(false)} />}

        <main className="min-h-screen  flex flex-col pl-0 transition-[padding] duration-200 ease-linear md:peer-data-[state=expanded]:pl-64">
          <DemoBanner cloudUser={cloudUser} />
          {!cloudUser && <UpdateBanner />}
          <div className="p-8 pb-17 flex-1 flex flex-col">
            <Routes>
              <Route
                path="/"
                element={
                  <NoConnectionsGuard>
                    <Dashboard />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/fleet"
                element={
                  <NoConnectionsGuard>
                    <Fleet />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/slowlog"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <SlowLog />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/latency"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <Latency />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/clients"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <Clients />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/client-analytics"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <ClientAnalytics />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/client-analytics/deep-dive"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <ClientAnalyticsDeepDive />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/anomalies"
                element={
                  <NoConnectionsGuard>
                    <AnomalyDashboard />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/anomalies/incidents/by-event/:anomalyId"
                element={
                  <NoConnectionsGuard>
                    <IncidentByEvent />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/anomalies/incidents/:incidentId"
                element={
                  <NoConnectionsGuard>
                    <IncidentDetail />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/key-analytics"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <KeyAnalytics />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/bulk-delete"
                element={
                  <RestrictedRoute>
                    <NoConnectionsGuard>
                      <LiveConnectionGuard>
                        <BulkDelete />
                      </LiveConnectionGuard>
                    </NoConnectionsGuard>
                  </RestrictedRoute>
                }
              />
              <Route
                path="/vector-search"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <VectorSearch />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/vector-ai"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <VectorAi />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/ai-cache-memory"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <AiCacheMemory />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/ai-traces"
                element={
                  <NoConnectionsGuard>
                    <AiTraces />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/inference-latency"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <VectorSearchGuard
                        featureName="Inference Latency"
                        description={
                          <>
                            The Valkey/Redis Search module is not available on this connection, so
                            there is no inference workload to analyse.
                          </>
                        }
                      >
                        <InferenceLatency />
                      </VectorSearchGuard>
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/cluster"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <ClusterDashboard />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/forecasting"
                element={
                  <NoConnectionsGuard>
                    <MetricForecasting />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/scaling-readiness"
                element={
                  <NoConnectionsGuard>
                    <ScalingReadiness />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/kv-cache"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <KvCacheGuard>
                        <KvCache />
                      </KvCacheGuard>
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/session-explorer"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <SessionExplorer />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/cache-simulator"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <CacheSimulatorGuard>
                        <CacheSimulator />
                      </CacheSimulatorGuard>
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/security"
                element={
                  <NoConnectionsGuard>
                    <Security />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/audit"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <AuditTrail />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/helper"
                element={
                  <NoConnectionsGuard>
                    <AiAssistant />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/webhooks"
                element={
                  <RestrictedRoute>
                    <NoConnectionsGuard>
                      <Webhooks />
                    </NoConnectionsGuard>
                  </RestrictedRoute>
                }
              />
              <Route
                path="/migration"
                element={
                  <NoConnectionsGuard>
                    <MigrationPlanProvider>
                      <MigrationPage isCloudMode={!!cloudUser} />
                    </MigrationPlanProvider>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/cache-proposals"
                element={
                  <NoConnectionsGuard>
                    <CacheProposals />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/actions"
                element={
                  <NoConnectionsGuard>
                    <Actions />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/outcomes"
                element={
                  <NoConnectionsGuard>
                    <Outcomes />
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/monitor"
                element={
                  <NoConnectionsGuard>
                    <LiveConnectionGuard>
                      <Monitor />
                    </LiveConnectionGuard>
                  </NoConnectionsGuard>
                }
              />
              <Route
                path="/monitor/sessions/:id"
                element={
                  <NoConnectionsGuard>
                    <MonitorSession />
                  </NoConnectionsGuard>
                }
              />
              {showAccountSections && (
                <Route
                  path="/workspace/members"
                  element={<Navigate to="/settings?section=team" replace />}
                />
              )}
              {showAccountSections && (
                <Route
                  path="/account/mcp-tokens"
                  element={<Navigate to="/settings?section=mcp-tokens" replace />}
                />
              )}
              <Route path="/settings" element={<Settings isCloudMode={!!cloudUser} />} />
            </Routes>
          </div>
        </main>
        <CliPanel isOpen={cliPanel.isOpen} onToggle={cliPanel.toggle} onClose={cliPanel.close} />
        <style>{`
        @media print {
          [data-slot='sidebar'],
          [data-slot='sidebar-gap'],
          [data-slot='sidebar-container'],
          .print\\:hidden,
          nav {
            display: none !important;
          }
          main { padding-left: 0 !important; }
        }
      `}</style>
      </div>
    </ConnectionSwitcherOpenContext.Provider>
  );
}
