import { Link } from 'react-router-dom';
import { ANOMALY_DETECTOR_METRICS, Feature } from '@betterdb/shared';
import { useCanMutate } from '../../hooks/useCanMutate';
import { useLicense } from '../../hooks/useLicense';
import { Button } from '../ui/button';

interface ThresholdsLinkEvent {
  metricType: string;
  baseline: number;
  stdDev: number;
  zScore: number;
}

function isControlPlaneSaturation(event: ThresholdsLinkEvent): boolean {
  return (
    event.metricType === 'cpu_utilization' &&
    event.baseline === 0 &&
    event.stdDev === 0 &&
    event.zScore === 0
  );
}

export function ThresholdsLink({ event }: { event: ThresholdsLinkEvent }) {
  const canMutate = useCanMutate();
  const { hasFeature } = useLicense();
  const { metricType } = event;
  if (
    canMutate === false ||
    !hasFeature(Feature.ANOMALY_DETECTION) ||
    !(ANOMALY_DETECTOR_METRICS as readonly string[]).includes(metricType) ||
    isControlPlaneSaturation(event)
  ) {
    return null;
  }
  return (
    <Button asChild size="sm" variant="ghost">
      <Link
        to={`/settings?section=anomaly&metric=${metricType}`}
        onClick={(e) => e.stopPropagation()}
      >
        Thresholds
      </Link>
    </Button>
  );
}
