export interface MonitorHealth {
  startedAt: string;
  lastCycleAt: string | null;
  lastPositionsAt: string | null;
  positionFetchFailed: boolean;
  partialPositions: boolean;
  stopping: boolean;
}

const health: MonitorHealth = {
  startedAt: new Date().toISOString(),
  lastCycleAt: null,
  lastPositionsAt: null,
  positionFetchFailed: false,
  partialPositions: false,
  stopping: false,
};

export function getMonitorHealth(): MonitorHealth {
  return { ...health };
}

export function markPositionRefresh(ok: boolean, partial = false): void {
  health.positionFetchFailed = !ok;
  health.partialPositions = partial;
  if (ok) health.lastPositionsAt = new Date().toISOString();
}

export function markMonitorCycle(): void {
  health.lastCycleAt = new Date().toISOString();
}

export function markMonitorStopping(): void {
  health.stopping = true;
}
