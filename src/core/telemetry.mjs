import { clearNativeStepMetricsCache } from './native-step-metrics.mjs';
import { clearTimingsCache, recordHookTiming } from './telemetry/timings-store.mjs';
import {
  resolveQuotaGroup,
  syncConversationTelemetry,
  queryCalls,
  resyncAllHistoricalTelemetry as resyncAllHistoricalTelemetryCore,
} from './telemetry/sync-engine.mjs';
import { evaluateAlerts } from './telemetry/alerts.mjs';
import { syncAuditMonitorLog, queryAuditStats } from './telemetry/audit-monitor.mjs';
import {
  calcWeightedAvgTps,
  clearReportCache,
  formatUserMarkdownBanner,
  getTelemetryReport,
  getUsageStats,
  summarizeCallStats,
} from './telemetry/report.mjs';

export function clearTelemetryCache() {
  clearReportCache();
  clearTimingsCache();
  clearNativeStepMetricsCache();
}

export function resyncAllHistoricalTelemetry(options = {}) {
  return resyncAllHistoricalTelemetryCore(options, {
    summarizeStats: summarizeCallStats,
    onAfterResync: clearTelemetryCache,
  });
}

export {
  resolveQuotaGroup,
  recordHookTiming,
  syncConversationTelemetry,
  queryCalls,
  evaluateAlerts,
  getTelemetryReport,
  getUsageStats,
  formatUserMarkdownBanner,
  calcWeightedAvgTps,
  syncAuditMonitorLog,
  queryAuditStats,
};
