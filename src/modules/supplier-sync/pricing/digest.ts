import { createHash } from 'node:crypto';
import type { CreatePlanDigestFn, ModelPricePlan } from './pricing.types';

// The digest of a REPRICE plan (PHASE3-DESIGN section 7.5): sha256 over the
// rule set version and, per model in the order the plans are fed (the run
// feeds them in key order), the model code, the planned base_price and each
// item code with its target and state. An apply recomputes it and must get
// the digest the owner confirmed.
//
// Only sale prices and state words go in: nothing private. The variants of a
// model are sorted here, so the order a reader returns them in does not
// matter.

const DIGEST_FORMAT = 'reprice-plan-v1';

function modelLine(plan: ModelPricePlan): string {
  const variants = plan.variants
    .map((v): [string, string | null, string] => [
      v.supplier_sku,
      v.target,
      v.state,
    ])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([plan.supplier_code, plan.base_price, variants]);
}

export const createPlanDigest: CreatePlanDigestFn = (ruleSetVersion) => {
  const hash = createHash('sha256');
  hash.update(`${JSON.stringify([DIGEST_FORMAT, ruleSetVersion])}\n`, 'utf8');
  let hex: string | null = null;
  return {
    add(plan) {
      if (hex !== null) {
        throw new Error('createPlanDigest: the digest is already closed');
      }
      hash.update(`${modelLine(plan)}\n`, 'utf8');
    },
    hex() {
      hex ??= hash.digest('hex');
      return hex;
    },
  };
};
