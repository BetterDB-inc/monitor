import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useConnection } from '../hooks/useConnection';
import { Feature } from '@betterdb/shared';
import { useCanMutate } from '../hooks/useCanMutate';
import { useLicense } from '../hooks/useLicense';
import { useActionKinds, useActionView } from '../hooks/useActions';
import { InboxList } from '../components/pages/actions/InboxList';
import { HistoryTable } from '../components/pages/actions/HistoryTable';
import { SettingsPanel } from '../components/pages/actions/SettingsPanel';
import { OperatorDriftPanel } from '../components/pages/actions/OperatorDriftPanel';

type Tab = 'inbox' | 'history' | 'settings';

const TABS: readonly Tab[] = ['inbox', 'history', 'settings'];

const OPEN_STATES = ['proposed', 'approved', 'running'];

export function Actions() {
  const [params, setParams] = useSearchParams();
  const { currentConnection } = useConnection();
  const connectionId = currentConnection?.id;
  const canMutate = useCanMutate();
  const licensed = useLicense().hasFeature(Feature.ANOMALY_DETECTION);
  const requested = params.get('tab');
  const linkedId = params.get('id');
  const { data: kinds = [] } = useActionKinds(connectionId);
  const { data: linked } = useActionView(connectionId, linkedId, { enabled: !!linkedId });
  const linkedTab: Tab | null = linked
    ? OPEN_STATES.includes(linked.state)
      ? 'inbox'
      : 'history'
    : null;
  const tab: Tab = TABS.includes(requested as Tab) ? (requested as Tab) : (linkedTab ?? 'inbox');

  const scrolledTo = useRef<string | null>(null);
  const linkedFound = linked?.id ?? null;
  useEffect(() => {
    if (!linkedFound || scrolledTo.current === linkedFound) return;
    const timer = setTimeout(() => {
      const element = document.getElementById(`action-${linkedFound}`);
      if (!element) return;
      scrolledTo.current = linkedFound;
      element.scrollIntoView?.({ block: 'center' });
    }, 100);
    return () => clearTimeout(timer);
  }, [linkedFound, tab]);

  const setTab = (next: string) => {
    const updated = new URLSearchParams(params);
    updated.set('tab', next);
    setParams(updated, { replace: true });
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Actions</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Changes BetterDB proposes for this connection, from every pipeline, in one place.
        </p>
      </div>
      {!licensed ? (
        <p className="text-sm text-muted-foreground">
          Actions need a Pro licence (the Anomaly Detection feature).
        </p>
      ) : !connectionId ? null : (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="inbox">Inbox</TabsTrigger>
            <TabsTrigger value="history">History</TabsTrigger>
            <TabsTrigger value="settings">Settings</TabsTrigger>
          </TabsList>
          <TabsContent value="inbox" className="mt-6 space-y-6">
            <OperatorDriftPanel connectionId={connectionId} />
            <InboxList
              connectionId={connectionId}
              kinds={kinds}
              canMutate={canMutate}
              highlightId={linkedId}
            />
          </TabsContent>
          <TabsContent value="history" className="mt-6">
            <HistoryTable
              connectionId={connectionId}
              canMutate={canMutate}
              highlightId={linkedId}
            />
          </TabsContent>
          <TabsContent value="settings" className="mt-6">
            <SettingsPanel connectionId={connectionId} kinds={kinds} canMutate={canMutate} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
