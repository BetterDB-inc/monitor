import { useState, useRef, useEffect } from 'react';
import type { MigrationAnalysisResult, MigrationExecutionResult, ExecutionMode, RedisShakeOptions } from '@betterdb/shared';
import { Feature } from '@betterdb/shared';
import { fetchApi } from '../api/client';
import { useLicense } from '../hooks/useLicense';
import { AnalysisForm } from '../components/migration/AnalysisForm';
import { Button } from '../components/ui/button';
import { StepRail } from '../components/migration/StepRail';
import { HowItWorks } from '../components/migration/analysis-form/HowItWorks';
import { AnalysisProgressBar } from '../components/migration/AnalysisProgressBar';
import { MigrationReport } from '../components/migration/MigrationReport';
import { ExportBar } from '../components/migration/ExportBar';
import {
  FORCE_REASON_MAX_LENGTH,
  blockingCountForMode,
  blockingIssuesForMode,
  buildStartExecutionBody,
  isForceReasonValid,
} from '../components/migration/blocking-mode';
import { ExecutionPanel } from '../components/migration/ExecutionPanel';
import { ValidationPanel } from '../components/migration/ValidationPanel';

type Phase = 'idle' | 'analyzing' | 'analyzed' | 'executing' | 'executed' | 'validating' | 'validated';

// ── Helpers ──

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function stepIndex(phase: Phase): number {
  if (phase === 'idle') {
    return 0;
  }
  if (phase === 'analyzing' || phase === 'analyzed') {
    return 1;
  }
  if (phase === 'executing' || phase === 'executed') {
    return 2;
  }
  return 3;
}

// ── Small shared components ──

function LockIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
      <path fillRule="evenodd" d="M10 1a4.5 4.5 0 00-4.5 4.5V9H5a2 2 0 00-2 2v6a2 2 0 002 2h10a2 2 0 002-2v-6a2 2 0 00-2-2h-.5V5.5A4.5 4.5 0 0010 1zm3 8V5.5a3 3 0 10-6 0V9h6z" clipRule="evenodd" />
    </svg>
  );
}

// ── Main page ──

export function MigrationPage({ isCloudMode }: { isCloudMode: boolean }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [analysisId, setAnalysisId] = useState<string | null>(null);
  const [executionId, setExecutionId] = useState<string | null>(null);
  const [validationId, setValidationId] = useState<string | null>(null);
  const [job, setJob] = useState<MigrationAnalysisResult | null>(null);
  const [executionResult, setExecutionResult] = useState<MigrationExecutionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { hasFeature } = useLicense();

  const canExecute = hasFeature(Feature.MIGRATION_EXECUTION);
<<<<<<< HEAD
=======
  const blockingCount = job?.blockingCount ?? 0;
  const isReadinessCheck = job !== null && job.targetConnectionId === undefined;
>>>>>>> origin/master
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('command');
  // Blockers for the selected mode, by the same rule as the API safety gate.
  const blockingCount = job ? blockingCountForMode(job, executionMode) : 0;
  const blockers = job ? blockingIssuesForMode(job.incompatibilities, executionMode) : [];
  // Recorded with the migration when the user overrides blockers for the selected mode.
  const [forceReason, setForceReason] = useState('');
  const [preferReplica, setPreferReplica] = useState<boolean>(false);
  const [tryDiskless, setTryDiskless] = useState<boolean>(false);
  const [emptyDbBeforeSync, setEmptyDbBeforeSync] = useState<boolean>(false);

  // Issue 1 + 4: confirmation dialog state
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [migrationStarting, setMigrationStarting] = useState(false);

  // Scroll target for validation section
  const validationRef = useRef<HTMLDivElement>(null);

  // Issue 15: history
  const [history, setHistory] = useState<MigrationAnalysisResult[]>([]);
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);

  // When validation starts, scroll the validation panel into view with the minimum
  // movement needed ('nearest'), keeping its top — header and controls — anchored.
  // 'end' aligned the panel's bottom to the viewport bottom, which pushed the header
  // above the fold for any panel taller than the viewport (and, since the effect
  // never re-runs, everything rendered afterwards grew off-screen below it).
  useEffect(() => {
    if (phase === 'validating') {
      validationRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [phase]);

  // General cleanup: centralized reset
  const resetToIdle = (saveToHistory = true) => {
    if (saveToHistory && job) {
      setHistory(prev => [job, ...prev].slice(0, 5));
    }
    setPhase('idle');
    setJob(null);
    setAnalysisId(null);
    setExecutionId(null);
    setValidationId(null);
    setExecutionResult(null);
    setPreferReplica(false);
    setTryDiskless(false);
    setEmptyDbBeforeSync(false);
    setForceReason('');
  };

  // Issue 1: open dialog instead of window.confirm
  const handleStartMigration = () => {
    if (!job?.sourceConnectionId || !job?.targetConnectionId) return;
    setShowConfirmDialog(true);
  };

  // Start (or re-start) execution. `forceEmptyDb` forces a target flush regardless of
  // the checkbox — used by the BUSYKEY "Flush target & retry" affordance.
  const startMigrationExecution = async (forceEmptyDb: boolean) => {
    if (!job?.sourceConnectionId || !job?.targetConnectionId) return;
    setMigrationStarting(true);
    try {
      const rsOptions: RedisShakeOptions = {};
      if (tryDiskless) rsOptions.tryDiskless = true;
      if (emptyDbBeforeSync || forceEmptyDb) rsOptions.emptyDbBeforeSync = true;
      const hasRsOptions = Object.keys(rsOptions).length > 0;

      const result = await fetchApi<{ id: string }>('/migration/execution', {
        method: 'POST',
        body: JSON.stringify(buildStartExecutionBody({
          sourceConnectionId: job.sourceConnectionId,
          targetConnectionId: job.targetConnectionId,
          mode: executionMode,
          blockers,
          forceReason,
          extra: {
            ...(executionMode === 'redis_shake_sync' && {
              syncReaderOptions: { preferReplica },
            }),
            ...(hasRsOptions && { redisShakeOptions: rsOptions }),
          },
        })),
      });
      setShowConfirmDialog(false);
      setExecutionResult(null);
      setExecutionId(result.id);
      setPhase('executing');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setShowConfirmDialog(false);
    } finally {
      setMigrationStarting(false);
    }
  };

  // Issue 4: actual API call after user confirms
  const handleConfirmMigration = () => startMigrationExecution(false);
  // Re-run after a BUSYKEY failure, flushing the target first.
  const handleRetryWithFlush = () => startMigrationExecution(true);

  const handleStartValidation = async () => {
    if (!job?.sourceConnectionId || !job?.targetConnectionId) return;

    try {
      const result = await fetchApi<{ id: string }>('/migration/validation', {
        method: 'POST',
        body: JSON.stringify({
          sourceConnectionId: job.sourceConnectionId,
          targetConnectionId: job.targetConnectionId,
          analysisId: analysisId ?? undefined,
          migrationStartedAt: executionResult?.startedAt,
        }),
      });
      setValidationId(result.id);
      setPhase('validating');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
    }
  };

  return (
    <div className="space-y-6 pb-24">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Migration</h1>
          <p className="text-muted-foreground mt-1">
            Analyze your source instance to assess migration readiness.
          </p>
        </div>
        {phase !== 'idle' && phase !== 'analyzing' && (
          <Button variant="outline" size="sm" onClick={() => resetToIdle()}>
            ← Change configuration
          </Button>
        )}
      </div>

      {/* The rail and the step cards describe the same steps, so only one shows at
          a time: the cards carry the illustrations that earn their space on the
          opening screen, the rail carries progress once past it. */}
      {stepIndex(phase) > 0 && <StepRail currentStep={stepIndex(phase)} />}

      {error && (
        <div className="bg-destructive/10 border border-destructive/20 text-destructive rounded-lg p-4">
          {error}
          <button onClick={() => setError(null)} className="ml-2 underline">Dismiss</button>
        </div>
      )}

      {phase === 'idle' && (
        <AnalysisForm
          isCloudMode={isCloudMode}
          onStart={(id) => {
            setAnalysisId(id);
            setPhase('analyzing');
            setError(null);
          }}
        />
      )}

      {phase === 'analyzing' && analysisId && (
        <AnalysisProgressBar
          analysisId={analysisId}
          onComplete={(result) => {
            setJob(result);
            setPhase('analyzed');
          }}
          onError={(msg) => {
            setError(msg);
            setPhase('idle');
          }}
          onCancel={() => {
            setPhase('idle');
          }}
        />
      )}

      {phase === 'analyzed' && job && (
        <>
          <MigrationReport job={job} />

          {isReadinessCheck && (
            <div className="py-4 border-t space-y-3 mb-4">
              <p className="text-sm text-muted-foreground">
                This was a readiness check against ElastiCache Serverless. Pick a target connection to plan a migration.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <ExportBar job={job} phase={phase} />
                <button
                  onClick={() => resetToIdle()}
                  className="px-4 py-2 text-sm border rounded-lg hover:bg-muted"
                >
                  Run another analysis
                </button>
              </div>
            </div>
          )}

          {/* Mode selector + Start Migration button */}
          {!isReadinessCheck && (
          <div className="py-4 border-t space-y-3 mb-4">
            {canExecute && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-medium">Migration mode:</label>
                <select
                  value={executionMode}
                  onChange={(e) => { setExecutionMode(e.target.value as ExecutionMode); setForceReason(''); }}
                  className="text-sm border rounded-md px-2 py-1 bg-background"
                >
                  <option value="command">Command-based (cross-version compatible)</option>
                  <option value="redis_shake">DUMP/RESTORE (RedisShake)</option>
                  <option value="redis_shake_sync">Online sync (RedisShake PSYNC, minimal downtime)</option>
                </select>
              </div>
            )}

            {executionMode === 'redis_shake_sync' && canExecute && (
              <div className="space-y-3">
                <div className="bg-amber-50 border border-amber-200 text-amber-800 rounded-lg p-3 text-sm">
                  <p className="font-medium">Online sync runs continuously</p>
                  <p className="mt-1">
                    After the initial sync completes, the migration keeps replicating new writes from source to target.
                    When you're ready to cut over, pause writes on the source and click Complete cutover in the
                    execution panel. Plan a brief read-only window on the source during cutover.
                  </p>
                </div>

                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={preferReplica}
                    onChange={(e) => setPreferReplica(e.target.checked)}
                    className="rounded"
                  />
                  <span>Read from replica (recommended for production: avoids extra PSYNC load on the primary)</span>
                </label>
              </div>
            )}

            {(executionMode === 'redis_shake' || executionMode === 'redis_shake_sync') && canExecute && (
              <div className="space-y-2 pt-1">
                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">RedisShake options</p>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={tryDiskless}
                    onChange={(e) => setTryDiskless(e.target.checked)}
                    className="rounded"
                  />
                  <span>Diskless RDB transfer <span className="text-muted-foreground">(source streams RDB over TCP, no disk write — recommended for large datasets)</span></span>
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={emptyDbBeforeSync}
                    onChange={(e) => setEmptyDbBeforeSync(e.target.checked)}
                    className="rounded"
                  />
                  <span>Flush target before migration <span className="text-muted-foreground">(prevents BUSYKEY errors if the target already has data)</span></span>
                </label>
              </div>
            )}

            {/* Issue 8: prominent blocking warning */}
            {blockingCount > 0 && (
              <div className="bg-destructive/10 border border-destructive/20 text-destructive rounded-lg p-4 flex items-start gap-3">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5 mt-0.5 flex-shrink-0">
                  <path fillRule="evenodd" d="M9.401 3.003c1.155-2 4.043-2 5.197 0l7.355 12.748c1.154 2-.29 4.499-2.599 4.499H4.645c-2.309 0-3.752-2.5-2.598-4.5L9.4 3.004zM12 8.25a.75.75 0 01.75.75v3.75a.75.75 0 01-1.5 0V9a.75.75 0 01.75-.75zm0 8.25a.75.75 0 100-1.5.75.75 0 000 1.5z" clipRule="evenodd" />
                </svg>
                <div>
                  <p className="font-medium">{blockingCount} blocking issue{blockingCount !== 1 ? 's' : ''} detected</p>
                  <p className="text-sm mt-1">Proceeding may cause data loss or incompatibility on the target instance.</p>
                </div>
              </div>
            )}

            {!canExecute && (
              <p className="text-sm text-muted-foreground">
                Migration execution requires a Pro license. Upgrade at betterdb.com/pricing
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {!canExecute ? (
                <button
                  disabled
                  className="px-4 py-2 text-sm rounded-lg bg-muted text-muted-foreground cursor-not-allowed inline-flex items-center gap-2"
                >
                  <LockIcon />
                  Start Migration
                </button>
              ) : (
                <button
                  onClick={handleStartMigration}
                  className={blockingCount > 0
                    ? 'px-4 py-2 text-sm rounded-lg border border-amber-400 bg-amber-50 text-amber-800 hover:bg-amber-100'
                    : 'px-4 py-2 text-sm rounded-lg bg-primary text-primary-foreground hover:bg-primary/90'
                  }
                >
                  Start Migration &rarr;
                </button>
              )}
              <ExportBar job={job} phase={phase} />
              <button
                onClick={() => resetToIdle()}
                className="px-4 py-2 text-sm border rounded-lg hover:bg-muted"
              >
                Run another analysis
              </button>
            </div>
          </div>
          )}
        </>
      )}

      {phase === 'executing' && job && executionId && (
        <>
          <MigrationReport job={job} />
          <ExecutionPanel
            executionId={executionId}
            onRetryFlush={handleRetryWithFlush}
            retryPending={migrationStarting}
            onStopped={async () => {
              try {
                const result = await fetchApi<MigrationExecutionResult>(`/migration/execution/${executionId}`);
                setExecutionResult(result);
              } catch { /* ignore */ }
              setPhase('executed');
            }}
          />
        </>
      )}

      {phase === 'executed' && job && executionId && (
        <>
          <MigrationReport job={job} />
          <ExecutionPanel
            executionId={executionId}
            onRetryFlush={handleRetryWithFlush}
            retryPending={migrationStarting}
            onStopped={() => {/* already stopped */ }}
          />

          {/* Run Validation + actions */}
          <div className="py-4 border-t space-y-3 mb-4">
            {!canExecute && (
              <p className="text-sm text-muted-foreground">
                Post-migration validation requires a Pro license. Upgrade at betterdb.com/pricing
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {!canExecute ? (
                <button
                  disabled
                  className="px-4 py-2 text-sm rounded-lg bg-muted text-muted-foreground cursor-not-allowed inline-flex items-center gap-2"
                >
                  <LockIcon />
                  Run Validation
                </button>
              ) : (
                <button
                  onClick={handleStartValidation}
                  className="px-4 py-2 text-sm rounded-lg bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  Run Validation &rarr;
                </button>
              )}
              <ExportBar job={job} phase={phase} />
              <button
                onClick={() => resetToIdle()}
                className="px-4 py-2 text-sm border rounded-lg hover:bg-muted"
              >
                Run another analysis
              </button>
            </div>
          </div>
        </>
      )}

      {phase === 'validating' && job && validationId && (
        <>
          <MigrationReport job={job} />
          {executionId && (
            <ExecutionPanel
              executionId={executionId}
              onStopped={() => {/* already stopped */ }}
            />
          )}
          <div ref={validationRef}>
            <ValidationPanel
              validationId={validationId}
              onComplete={() => setPhase('validated')}
            />
          </div>
        </>
      )}

      {phase === 'validated' && job && validationId && (
        <>
          <MigrationReport job={job} />
          {executionId && (
            <ExecutionPanel
              executionId={executionId}
              onStopped={() => {/* already stopped */ }}
            />
          )}
          <div ref={validationRef}>
            <ValidationPanel
              validationId={validationId}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <ExportBar job={job} phase={phase} />
            <button
              onClick={() => resetToIdle()}
              className="px-4 py-2 text-sm border rounded-lg hover:bg-muted"
            >
              Run another analysis
            </button>
          </div>
        </>
      )}

      {/* Issue 4: Confirmation dialog */}
      {showConfirmDialog && job && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => { if (!migrationStarting) { setShowConfirmDialog(false); setForceReason(''); } }}
        >
          <div
            className="bg-card border rounded-xl shadow-lg p-6 max-w-md w-full mx-4 space-y-4"
            onClick={e => e.stopPropagation()}
          >
            <h2 className="text-lg font-semibold">Confirm Migration</h2>
            <dl className="text-sm space-y-2">
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Source</dt>
                <dd className="font-medium">{job.sourceConnectionName ?? 'Unknown'}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Target</dt>
                <dd className="font-medium">{job.targetConnectionName ?? 'Unknown'}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Total keys</dt>
                <dd className="font-medium">{(job.totalKeys ?? 0).toLocaleString()}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Estimated memory</dt>
                <dd className="font-medium">{formatBytes(job.estimatedTotalMemoryBytes ?? job.totalMemoryBytes ?? 0)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Mode</dt>
                <dd className="font-medium">
                  {executionMode === 'command'
                    ? 'Command-based'
                    : executionMode === 'redis_shake_sync'
                      ? 'Online sync (RedisShake PSYNC)'
                      : 'DUMP/RESTORE (RedisShake)'}
                </dd>
              </div>
            </dl>

            {blockingCount > 0 && (
              <div className="bg-destructive/10 border border-destructive/20 text-destructive rounded-lg p-3 text-sm">
                <strong>Warning:</strong> {blockingCount} blocking issue{blockingCount !== 1 ? 's' : ''} detected.
                Proceeding may cause data loss or incompatibility.
              </div>
            )}

            {blockers.length > 0 && (
              <div className="space-y-2">
                <ul className="list-disc pl-5 text-sm text-destructive">
                  {blockers.map((b, idx) => <li key={idx}>{b.title}</li>)}
                </ul>
                <label className="block text-sm font-medium" htmlFor="force-reason">
                  Reason for overriding (recorded with the migration)
                </label>
                <textarea
                  id="force-reason"
                  value={forceReason}
                  onChange={(e) => setForceReason(e.target.value)}
                  maxLength={FORCE_REASON_MAX_LENGTH}
                  rows={3}
                  className="w-full text-sm border rounded-md px-2 py-1 bg-background"
                />
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <button
                onClick={() => { setShowConfirmDialog(false); setForceReason(''); }}
                disabled={migrationStarting}
                className="px-4 py-2 text-sm border rounded-lg hover:bg-muted disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmMigration}
                disabled={migrationStarting || (blockers.length > 0 && !isForceReasonValid(forceReason))}
                className={`px-4 py-2 text-sm rounded-lg inline-flex items-center gap-2 disabled:opacity-70 ${blockingCount > 0
                  ? 'border border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/20'
                  : 'bg-primary text-primary-foreground hover:bg-primary/90'
                  }`}
              >
                {migrationStarting && (
                  <span className="h-3 w-3 border-2 border-current border-t-transparent rounded-full animate-spin" />
                )}
                {blockers.length > 0 ? 'Override and start migration' : 'Yes, start migration'}
              </button>
            </div>
          </div>
        </div>
      )}

      {stepIndex(phase) === 0 && <HowItWorks />}

      {/* Issue 15: Past analyses history */}
      {history.length > 0 && (
        <div className="border-t pt-6 space-y-3">
          <h2 className="text-lg font-semibold">Past Analyses</h2>
          <div className="space-y-2">
            {history.map(entry => (
              <div key={entry.id} className="border rounded-lg">
                <button
                  onClick={() => setExpandedHistoryId(prev => prev === entry.id ? null : entry.id)}
                  className="w-full text-left px-4 py-3 text-sm flex items-center justify-between hover:bg-muted/50 rounded-lg"
                >
                  <span>
                    {entry.sourceConnectionName ?? 'Source'} &rarr; {entry.targetConnectionName ?? (entry.targetProfile === 'elasticache_serverless' ? 'ElastiCache Serverless' : 'Target')}
                    <span className="text-muted-foreground ml-2">
                      &middot; {(entry.totalKeys ?? 0).toLocaleString()} keys
                      {(entry.blockingCount ?? 0) > 0 && (
                        <span className="text-destructive ml-1">&middot; {entry.blockingCount} blocking</span>
                      )}
                    </span>
                  </span>
                  <span className="text-muted-foreground">{expandedHistoryId === entry.id ? '\u25B2' : '\u25BC'}</span>
                </button>
                {expandedHistoryId === entry.id && (
                  <div className="px-4 pb-4">
                    <MigrationReport job={entry} />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
