import { describe, expect, it } from 'vitest';
import { OUTCOME_ACTION_KINDS, OUTCOME_SOURCE_KINDS, OUTCOME_VERDICTS } from '@betterdb/shared';
import {
  formatOutcomeValue,
  OUTCOME_KIND_LABELS,
  OUTCOME_SOURCE_LABELS,
  OUTCOME_VERDICT_DISPLAY,
} from './outcome-display';

describe('outcome display', () => {
  it.each(OUTCOME_VERDICTS)('labels the verdict %s', (verdict) => {
    expect(OUTCOME_VERDICT_DISPLAY[verdict].label).toBeTruthy();
    expect(OUTCOME_VERDICT_DISPLAY[verdict].tone).toBeTruthy();
  });

  it.each(OUTCOME_ACTION_KINDS)('labels the kind %s', (kind) => {
    expect(OUTCOME_KIND_LABELS[kind]).toBeTruthy();
  });

  it('tells shards added from shards removed', () => {
    expect(OUTCOME_KIND_LABELS.scale_out).toBe('Shards added');
    expect(OUTCOME_KIND_LABELS.scale_in).toBe('Shards removed');
  });

  it.each(OUTCOME_SOURCE_KINDS)('labels the source %s', (source) => {
    expect(OUTCOME_SOURCE_LABELS[source]).toBeTruthy();
  });

  it('names the changes the actions inbox makes', () => {
    expect(OUTCOME_KIND_LABELS.config_change).toBe('Config change');
    expect(OUTCOME_KIND_LABELS.migration_cancel).toBe('Migration cancel');
  });

  it('formats ratios, rates and key counts', () => {
    expect(formatOutcomeValue(2.456, 'x median')).toBe('2.46x');
    expect(formatOutcomeValue(0.1234, 'rate')).toBe('12.3%');
    expect(formatOutcomeValue(1234567, 'keys')).toBe('1,234,567');
  });
});
