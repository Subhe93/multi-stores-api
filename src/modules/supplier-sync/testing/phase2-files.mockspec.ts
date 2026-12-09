/*
 * Which files of the module belong to the import writer (plans/
 * namez-business/PHASE2-DESIGN.md, section 19). The two static isolation
 * specs share it, so a file of the module is judged by exactly one of them:
 * supplier-sync.isolation.spec.ts (phase 1) or
 * supplier-sync.apply.isolation.spec.ts (phase 2).
 *
 * Files of phase 1 that phase 2 edited (the controller, the two modules,
 * the runner and its entry file, the run and connection services, the
 * views, the constants, the run and connection DTOs) stay phase 1 files.
 */

/** `pathInModule` is relative to src/modules/supplier-sync, with `/`. */
export function isPhase2(pathInModule: string): boolean {
  return (
    /^(apply|models|categories)\//.test(pathInModule) ||
    /^runs\/(apply[-.]|pilot-contract\.|migration\.apply\.)/.test(
      pathInModule,
    ) ||
    /^runner\/(job-tick\.sink|listing-index\.runner|runner-args|supplier-runner\.(loop|module)\.spec)\.ts$/.test(
      pathInModule,
    ) ||
    /^dto\/(models|categories)\.dto\.ts$/.test(pathInModule) ||
    /^testing\/(pilot-|owner-memory\.|phase2-files\.)/.test(pathInModule) ||
    pathInModule === 'supplier-sync.apply.isolation.spec.ts'
  );
}
