/**
 * The files of phases 4 (stock + schedule + failure mail + maintenance +
 * daily call budget + platform hold), 5 (supplier media) and 8 (branch a:
 * translated texts), by path inside the module.
 *
 * The phase 1 isolation spec judges every file outside a phase list as a
 * phase 1 file; these phases have their own isolation specs
 * (supplier-sync.phase4.isolation.spec.ts, supplier-sync.media.isolation.spec.ts),
 * so their files leave the phase 1 checks here. A file that belongs to an
 * earlier phase but was edited by a later one (the runs service, the views,
 * the runner) stays in its phase and its edits are pinned there.
 */

/** Phase 4: stock, schedules, failure mail, maintenance, budget, hold. */
export function isPhase4(pathInModule: string): boolean {
  return (
    /^(stock|schedule|mail|maintenance|budget|admin)\//.test(pathInModule) ||
    /^runs\/(list-stop\.|migration\.(phase4|media)\.)/.test(pathInModule) ||
    /^runner\/(mem-probe(\.spec)?|supplier-runner\.phase4\.spec)\.ts$/.test(
      pathInModule,
    ) ||
    pathInModule === 'dto/schedule.dto.ts' ||
    pathInModule === 'supplier-sync.phase4.isolation.spec.ts'
  );
}

/** Phase 5: supplier media. */
export function isPhase5(pathInModule: string): boolean {
  return (
    /^media\//.test(pathInModule) ||
    /^runs\/media[-.]/.test(pathInModule) ||
    pathInModule === 'runner/runner-storage.ts' ||
    pathInModule === 'dto/media.dto.ts' ||
    pathInModule === 'supplier-sync.media.isolation.spec.ts'
  );
}

/** Phase 8 (branch a): translated texts. */
export function isPhase8(pathInModule: string): boolean {
  return (
    /^translate\//.test(pathInModule) ||
    pathInModule === 'dto/translation.dto.ts' ||
    pathInModule === 'supplier-sync.translate.isolation.spec.ts'
  );
}

export function isPhase458(pathInModule: string): boolean {
  return (
    isPhase4(pathInModule) ||
    isPhase5(pathInModule) ||
    isPhase8(pathInModule) ||
    pathInModule === 'testing/phase458-files.mockspec.ts' ||
    pathInModule === 'testing/static-scan.mockspec.ts'
  );
}
