/**
 * A-04 / C-20 / C-26 / C-32 honest first-race classifier.
 *
 * Separately evaluates:
 *   1. mutexStatus: whether mutual exclusion rejection was observed
 *   2. liveLockIntegrityStatus: whether live-lock ownership, integrity, and release attribution were proven
 *   3. lockLeftoverStatus: whether any lock file remained after exit
 *   4. contradictions: explicit list of mutually inconsistent observations
 *
 * CRITICAL INVARIANTS (C-26 / C-32):
 *  - Deterministic FAIL (confirmed overlapping owners, confirmed rival/live deletion, leftover lock)
 *    ALWAYS takes highest precedence — NEVER shadowed by firstRaceConflictObserved.
 *  - Contradictory evidence (e.g. both processes blocked, multiple owners alongside a block claim,
 *    or a process claiming blocked yet appearing in seenLockOwners) ALWAYS takes precedence over
 *    firstRaceConflictObserved and NEVER returns PASS.
 *  - Exit-time proximity (e.g. selfReleaseToExitMs <= 250ms) NEVER proves deleter identity by itself:
 *    whenever rawDisappearedWhileKill0True is true, releaseAttribution MUST be explicitly proven
 *    ('VERIFIED_OWNER_SELF_RELEASE'); otherwise the result MUST be INCONCLUSIVE (or FAIL if rival
 *    deletion is confirmed).
 *  - ANY key safety fact being UNKNOWN (seenLockOwners.length === 0, liveLockDeletedDuringRace === 'UNKNOWN',
 *    releaseAttribution === 'UNKNOWN' when disappearance occurred while kill(0)=true) NEVER yields PASS.
 *  - Deterministic lock-hold follow-up checks MUST NEVER overwrite an INCONCLUSIVE/FAIL first race.
 */
export function classifyFirstRaceObservation({
  r1Blocked = false,
  r2Blocked = false,
  r1Pid = null,
  r2Pid = null,
  r1WindowMs = null,
  r2WindowMs = null,
  seenLockOwners = [],
  overlappingOwnersDetected = false,
  lockObservedDisappearWhileAlive = false,
  rawDisappearedWhileKill0True = false,
  releaseAttribution = null, // 'VERIFIED_OWNER_SELF_RELEASE' | 'CONFIRMED_RIVAL_DELETE' | 'UNKNOWN' | 'NOT_APPLICABLE' | null
  releaseAttributionEvidence = null,
  lockObservedReleaseCleanly = false,
  sequentialNonOverlappingOwners = false,
  lockFileLeftover = false,
} = {}) {
  const owners = Array.isArray(seenLockOwners) ? seenLockOwners : [];
  const firstRaceConflictObserved = Boolean(r1Blocked || r2Blocked);
  const processOverlapMs =
    Array.isArray(r1WindowMs) && Array.isArray(r2WindowMs) &&
    Number.isFinite(r1WindowMs[0]) && Number.isFinite(r1WindowMs[1]) &&
    Number.isFinite(r2WindowMs[0]) && Number.isFinite(r2WindowMs[1])
      ? Math.max(0, Math.min(r1WindowMs[1], r2WindowMs[1]) - Math.max(r1WindowMs[0], r2WindowMs[0]))
      : null;

  const ownerPids = new Set();
  for (const key of owners) {
    const parts = String(key || '').split(':');
    const pid = Number(parts[1]);
    if (Number.isInteger(pid) && pid > 0) ownerPids.add(pid);
  }

  // Detect mutually contradictory inputs
  const contradictions = [];
  if (r1Blocked && r2Blocked) {
    contradictions.push('BOTH_PROCESSES_CLAIMED_BLOCKED');
  }
  if (r1Blocked && Number.isInteger(Number(r1Pid)) && ownerPids.has(Number(r1Pid))) {
    contradictions.push('R1_CLAIMED_BLOCKED_BUT_APPEARED_AS_LOCK_OWNER');
  }
  if (r2Blocked && Number.isInteger(Number(r2Pid)) && ownerPids.has(Number(r2Pid))) {
    contradictions.push('R2_CLAIMED_BLOCKED_BUT_APPEARED_AS_LOCK_OWNER');
  }
  if (firstRaceConflictObserved && owners.length > 1) {
    contradictions.push('MULTIPLE_OWNERS_OBSERVED_DESPITE_BLOCK_CLAIM');
  }

  // Normalize release attribution
  const rawDisappeared = Boolean(rawDisappearedWhileKill0True || lockObservedDisappearWhileAlive);
  let normalizedAttribution;
  if (releaseAttribution === 'CONFIRMED_RIVAL_DELETE') {
    normalizedAttribution = 'CONFIRMED_RIVAL_DELETE';
  } else if (releaseAttribution === 'VERIFIED_OWNER_SELF_RELEASE') {
    normalizedAttribution = 'VERIFIED_OWNER_SELF_RELEASE';
  } else if (releaseAttribution === 'UNKNOWN') {
    normalizedAttribution = 'UNKNOWN';
  } else if (rawDisappeared) {
    // Disappeared while kill(0)===true without verified attribution -> strictly UNKNOWN unless rival delete confirmed
    normalizedAttribution = lockObservedDisappearWhileAlive ? 'CONFIRMED_RIVAL_DELETE' : 'UNKNOWN';
  } else {
    normalizedAttribution = owners.length > 0 ? 'NOT_APPLICABLE' : 'UNKNOWN';
  }

  const confirmedLiveDelete = Boolean(
    lockObservedDisappearWhileAlive || normalizedAttribution === 'CONFIRMED_RIVAL_DELETE'
  );
  const unattributedDisappearance = Boolean(
    !confirmedLiveDelete && rawDisappeared && normalizedAttribution !== 'VERIFIED_OWNER_SELF_RELEASE'
  );

  const mutexStatus = overlappingOwnersDetected
    ? 'FAIL_OVERLAPPING_OWNERS'
    : (contradictions.length > 0
      ? 'CONTRADICTORY_OBSERVATIONS'
      : (firstRaceConflictObserved
        ? 'MUTEX_OBSERVED'
        : (owners.length > 1
          ? (sequentialNonOverlappingOwners ? 'SEQUENTIAL_NON_OVERLAPPING_NO_BLOCK' : 'MULTIPLE_OWNERS_NO_BLOCK')
          : 'UNCONFIRMED')));

  const lockLeftoverStatus = lockFileLeftover ? 'LEFTOVER_PRESENT' : 'CLEAN';

  let liveLockDeletedDuringRace;
  let liveLockIntegrityStatus;
  if (confirmedLiveDelete) {
    liveLockDeletedDuringRace = true;
    liveLockIntegrityStatus = 'FAIL_DELETED_WHILE_ALIVE';
  } else if (owners.length === 0) {
    liveLockDeletedDuringRace = 'UNKNOWN';
    liveLockIntegrityStatus = 'UNKNOWN_NO_LOCK_OWNER_CAPTURED';
  } else if (unattributedDisappearance) {
    liveLockDeletedDuringRace = 'UNKNOWN';
    liveLockIntegrityStatus = 'UNKNOWN_DISAPPEARED_WHILE_ALIVE_UNATTRIBUTED';
  } else if (lockFileLeftover) {
    liveLockDeletedDuringRace = false;
    liveLockIntegrityStatus = 'FAIL_LOCK_NOT_RELEASED';
  } else if (normalizedAttribution === 'VERIFIED_OWNER_SELF_RELEASE') {
    liveLockDeletedDuringRace = false;
    liveLockIntegrityStatus = 'PASS_OWNER_SELF_RELEASE_VERIFIED';
  } else if (lockObservedReleaseCleanly) {
    liveLockDeletedDuringRace = false;
    liveLockIntegrityStatus = 'PASS_OWNER_TRACKED_AND_RELEASED_CLEANLY';
  } else {
    liveLockDeletedDuringRace = false;
    liveLockIntegrityStatus = 'PASS_OWNER_TRACKED_NO_LIVE_DELETE';
  }

  const subChecks = {
    mutexStatus,
    liveLockIntegrityStatus,
    lockLeftoverStatus,
    lockObservedReleaseCleanly: Boolean(lockObservedReleaseCleanly && !confirmedLiveDelete && !unattributedDisappearance),
    rawDisappearedWhileKill0True: rawDisappeared,
    releaseAttribution: normalizedAttribution,
    releaseAttributionEvidence: releaseAttributionEvidence || null,
    contradictions,
  };

  // ── Priority 1: Deterministic FAIL (NEVER shadowed by firstRaceConflictObserved) ──
  if (overlappingOwnersDetected) {
    return {
      status: 'FAIL',
      ok: false,
      observationStatus: 'OVERLAPPING_WRITER_LOCK_OWNERS',
      processOverlapMs,
      dualWriterDuringOverlap: true,
      liveLockDeletedDuringRace,
      lockFileLeftover: Boolean(lockFileLeftover),
      ...subChecks,
    };
  }

  if (confirmedLiveDelete) {
    return {
      status: 'FAIL',
      ok: false,
      observationStatus: 'LIVE_LOCK_DELETED_DURING_RACE',
      processOverlapMs,
      dualWriterDuringOverlap: owners.length > 1 ? 'POSSIBLE_OVERLAP_SEE_OWNERS' : 'UNKNOWN',
      liveLockDeletedDuringRace: true,
      lockFileLeftover: Boolean(lockFileLeftover),
      ...subChecks,
    };
  }

  if (lockFileLeftover) {
    return {
      status: 'FAIL',
      ok: false,
      observationStatus: 'LOCK_LEFTOVER_AFTER_RACE',
      processOverlapMs,
      dualWriterDuringOverlap: firstRaceConflictObserved && contradictions.length === 0 ? false : 'UNKNOWN',
      liveLockDeletedDuringRace,
      lockFileLeftover: true,
      ...subChecks,
    };
  }

  // ── Priority 2: Contradictory observations & multiple owners (BEFORE firstRaceConflictObserved!) ──
  if (contradictions.length > 0) {
    const primary = contradictions.includes('BOTH_PROCESSES_CLAIMED_BLOCKED')
      ? 'CONTRADICTORY_BOTH_PROCESSES_BLOCKED'
      : contradictions.includes('MULTIPLE_OWNERS_OBSERVED_DESPITE_BLOCK_CLAIM')
        ? 'CONTRADICTORY_MULTIPLE_OWNERS_WITH_BLOCK'
        : 'CONTRADICTORY_BLOCKED_PROCESS_OWNED_LOCK';
    return {
      status: 'INCONCLUSIVE',
      ok: false,
      observationStatus: primary,
      inconclusiveReason: contradictions.join(';'),
      processOverlapMs,
      dualWriterDuringOverlap: owners.length > 1 && !sequentialNonOverlappingOwners ? 'UNKNOWN_REQUIRES_WRITER_SECTION_PROOF' : 'UNKNOWN',
      liveLockDeletedDuringRace,
      lockFileLeftover: false,
      ...subChecks,
    };
  }

  if (owners.length > 1) {
    if (sequentialNonOverlappingOwners) {
      return {
        status: 'INCONCLUSIVE',
        ok: false,
        observationStatus: 'SEQUENTIAL_NON_OVERLAPPING_LOCK_SECTIONS',
        inconclusiveReason: 'SEQUENTIAL_NON_OVERLAPPING_NO_MUTEX_BLOCK',
        processOverlapMs,
        dualWriterDuringOverlap: false,
        liveLockDeletedDuringRace,
        lockFileLeftover: false,
        ...subChecks,
      };
    }
    return {
      status: 'INCONCLUSIVE',
      ok: false,
      observationStatus: 'MULTIPLE_LOCK_OWNERS_WITHOUT_BLOCK_OBSERVED',
      inconclusiveReason: 'MULTIPLE_OWNERS_WITHOUT_MUTEX_PROOF',
      processOverlapMs,
      dualWriterDuringOverlap: 'UNKNOWN_REQUIRES_WRITER_SECTION_PROOF',
      liveLockDeletedDuringRace,
      lockFileLeftover: false,
      ...subChecks,
    };
  }

  // ── Priority 3: Key safety fact UNKNOWN MUST NEVER yield PASS ──
  if (unattributedDisappearance) {
    return {
      status: 'INCONCLUSIVE',
      ok: false,
      observationStatus: firstRaceConflictObserved ? 'MUTEX_OBSERVED_RELEASE_UNATTRIBUTED' : 'RELEASE_ATTRIBUTION_UNKNOWN',
      inconclusiveReason: 'DISAPPEARED_WHILE_KILL0_TRUE_WITHOUT_DELETER_PROOF',
      processOverlapMs,
      dualWriterDuringOverlap: firstRaceConflictObserved ? false : 'UNKNOWN',
      liveLockDeletedDuringRace: 'UNKNOWN',
      lockFileLeftover: false,
      ...subChecks,
    };
  }

  if (firstRaceConflictObserved) {
    if (liveLockDeletedDuringRace === 'UNKNOWN' || owners.length === 0) {
      return {
        status: 'INCONCLUSIVE',
        ok: false,
        observationStatus: 'MUTEX_OBSERVED',
        inconclusiveReason: 'LIVE_LOCK_INTEGRITY_UNKNOWN_NO_LOCK_OWNER_CAPTURED',
        processOverlapMs,
        dualWriterDuringOverlap: false,
        liveLockDeletedDuringRace: 'UNKNOWN',
        lockFileLeftover: false,
        ...subChecks,
      };
    }
    return {
      status: 'PASS',
      ok: true,
      observationStatus: 'MUTEX_OBSERVED',
      processOverlapMs,
      dualWriterDuringOverlap: false,
      liveLockDeletedDuringRace: false,
      lockFileLeftover: false,
      ...subChecks,
    };
  }

  // Zero locks observed at all -> strictly unobservable / INCONCLUSIVE
  if (owners.length === 0) {
    return {
      status: 'INCONCLUSIVE',
      ok: false,
      observationStatus: 'UNOBSERVABLE_NO_LOCK_CAPTURED',
      inconclusiveReason: 'NO_LOCK_OWNER_OBSERVED',
      processOverlapMs,
      dualWriterDuringOverlap: 'UNKNOWN',
      liveLockDeletedDuringRace: 'UNKNOWN',
      lockFileLeftover: false,
      ...subChecks,
    };
  }

  // Single lock owner seen, no conflict observed
  return {
    status: 'INCONCLUSIVE',
    ok: false,
    observationStatus: processOverlapMs && processOverlapMs > 0
      ? 'PROCESS_OVERLAP_WRITER_SECTION_UNCONFIRMED'
      : 'NON_OVERLAPPING_WRITER_UNCONFIRMED',
    inconclusiveReason: 'NO_MUTEX_REJECTION_OBSERVED',
    processOverlapMs,
    dualWriterDuringOverlap: 'UNKNOWN',
    liveLockDeletedDuringRace,
    lockFileLeftover: false,
    ...subChecks,
  };
}
