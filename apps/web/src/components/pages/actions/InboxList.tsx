import type { ActionKindStatus, ActionView, InboxItem } from '@betterdb/shared';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useActionInbox } from '../../../hooks/useActions';
import { ActionCard, SourceCard } from './ActionCard';
import { errorMessage } from './action-text';

interface InboxListProps {
  connectionId: string;
  kinds: ActionKindStatus[];
  canMutate: boolean;
  highlightId: string | null;
}

export function InboxList({ connectionId, kinds, canMutate, highlightId }: InboxListProps) {
  const { data, error, isPending, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useActionInbox(connectionId);
  if (isPending) return <Skeleton className="h-32 w-full" />;
  if (error) return <p className="text-sm text-destructive">{errorMessage(error)}</p>;
  const items = data?.pages.flatMap((page) => page.items) ?? [];
  if (items.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing is waiting for a decision.</p>;
  }
  return (
    <div className="space-y-4">
      {items.map((item) =>
        item.action ? (
          <ActionCard
            key={item.id}
            item={item as InboxItem & { action: ActionView }}
            connectionId={connectionId}
            kind={kinds.find((each) => each.kind === item.kind)}
            canMutate={canMutate}
            highlighted={item.sourceId === highlightId}
          />
        ) : (
          <SourceCard key={item.id} item={item} />
        ),
      )}
      {hasNextPage && (
        <Button variant="outline" onClick={() => fetchNextPage()} disabled={isFetchingNextPage}>
          Load more
        </Button>
      )}
    </div>
  );
}
