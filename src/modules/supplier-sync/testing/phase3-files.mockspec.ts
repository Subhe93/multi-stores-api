/*
 * Which files of the module belong to the sale prices and the REPRICE run
 * (plans/namez-business/PHASE3-DESIGN.md, section 18). The static isolation
 * specs share it, so a file of the module is judged by exactly one of them:
 * supplier-sync.isolation.spec.ts (phase 1),
 * supplier-sync.apply.isolation.spec.ts (phase 2) or
 * pricing/supplier-sync.prices.isolation.spec.ts (phase 3).
 *
 * Files of phase 1 and 2 that phase 3 edited (the two modules, the runner,
 * the run service, the constants, the run DTO) stay files of their phase and
 * are still judged there, against what they hold now.
 */

/** `pathInModule` is relative to src/modules/supplier-sync, with `/`. */
export function isPhase3(pathInModule: string): boolean {
  return (
    /^pricing\//.test(pathInModule) ||
    /^runs\/(reprice[-.]|migration\.prices\.)/.test(pathInModule) ||
    pathInModule === 'runner/supplier-runner.reprice.spec.ts' ||
    pathInModule === 'dto/prices.dto.ts' ||
    /^testing\/(price-|phase3-files\.)/.test(pathInModule) ||
    pathInModule === 'supplier-sync.prices.contracts.spec.ts'
  );
}
