import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ScaleRecommendation,
  ScaleRecommendationRead,
  ScaleRecommendationSettings,
  ScaleSnoozeDays,
} from '@betterdb/shared';
import { scaleRecommendationApi } from '../api/scale-recommendation';
import { usePolling } from './usePolling';

// The evaluation runs once a minute; reading it more often shows nothing new.
const POLL_INTERVAL_MS = 30_000;

export const scaleRecommendationQueryKey = (connectionId: string | undefined) => [
  'scale-recommendation',
  connectionId,
];

const historyQueryKey = (connectionId: string | undefined) => [
  'scale-recommendation-history',
  connectionId,
];

export function useScaleRecommendation(connectionId: string | undefined) {
  const queryClient = useQueryClient();
  const { data, error } = usePolling<ScaleRecommendationRead>({
    fetcher: (signal) => scaleRecommendationApi.get(connectionId as string, signal),
    interval: POLL_INTERVAL_MS,
    enabled: !!connectionId,
    queryKey: scaleRecommendationQueryKey(connectionId),
  });
  const pro = data?.tier === 'pro';
  const history = useQuery<ScaleRecommendation[]>({
    queryKey: historyQueryKey(connectionId),
    queryFn: ({ signal }) => scaleRecommendationApi.history(connectionId as string, signal),
    enabled: !!connectionId && pro,
    refetchInterval: POLL_INTERVAL_MS,
  });
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: scaleRecommendationQueryKey(connectionId) }),
      queryClient.invalidateQueries({ queryKey: historyQueryKey(connectionId) }),
    ]);
  };
  const saveSettings = useMutation<ScaleRecommendationSettings, Error, ScaleRecommendationSettings>({
    mutationFn: (settings) => scaleRecommendationApi.saveSettings(connectionId as string, settings),
    onSuccess: refresh,
  });
  const snooze = useMutation<ScaleRecommendation, Error, { days: ScaleSnoozeDays; note: string }>({
    mutationFn: ({ days, note }) => scaleRecommendationApi.snooze(connectionId as string, days, note),
    onSuccess: refresh,
  });
  const unsnooze = useMutation<ScaleRecommendation, Error, void>({
    mutationFn: () => scaleRecommendationApi.unsnooze(connectionId as string),
    onSuccess: refresh,
  });
  return {
    read: data ?? null,
    error,
    history: history.data ?? [],
    saveSettings,
    snooze,
    unsnooze,
  };
}
