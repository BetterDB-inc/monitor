import { fetchApi } from './client';
import type {
  ScaleRecommendation,
  ScaleRecommendationRead,
  ScaleRecommendationSettings,
  ScaleSnoozeDays,
} from '@betterdb/shared';

const headers = (connectionId: string) => ({ 'x-connection-id': connectionId });

export const scaleRecommendationApi = {
  get: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<ScaleRecommendationRead>('/scale-recommendation', {
      signal,
      headers: headers(connectionId),
    }),
  history: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<ScaleRecommendation[]>('/scale-recommendation/history', {
      signal,
      headers: headers(connectionId),
    }),
  saveSettings: (connectionId: string, settings: ScaleRecommendationSettings) =>
    fetchApi<ScaleRecommendationSettings>('/scale-recommendation/settings', {
      method: 'PUT',
      headers: headers(connectionId),
      body: JSON.stringify(settings),
    }),
  snooze: (connectionId: string, days: ScaleSnoozeDays, note: string) =>
    fetchApi<ScaleRecommendation>('/scale-recommendation/snooze', {
      method: 'POST',
      headers: headers(connectionId),
      body: JSON.stringify(note.trim() === '' ? { days } : { days, note }),
    }),
  unsnooze: (connectionId: string) =>
    fetchApi<ScaleRecommendation>('/scale-recommendation/snooze', {
      method: 'DELETE',
      headers: headers(connectionId),
    }),
};
