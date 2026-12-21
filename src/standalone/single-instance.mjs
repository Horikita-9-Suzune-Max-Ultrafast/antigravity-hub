export {
  STANDALONE_FOCUS_EVENT_PREFIX,
  buildFocusEventName,
  isProcessAlive,
  queryProcessIdentity,
  touchWindowsFocusEvent,
  getRuntimeWindowLockStatus,
  getStandaloneMonitorStatus,
  isStandaloneMonitorRunning,
  activateStandaloneMonitor,
  acquireSingleInstanceLock,
} from '../core/standalone-lock.mjs';
