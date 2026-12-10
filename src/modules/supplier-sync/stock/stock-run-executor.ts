import type { ApplyExecuteInput } from '../runs/apply.executor';
import type { ExecuteResult } from '../runs/dry-run.executor';

/**
 * The STOCK executor as the runner dispatches it (DRY_RUN and APPLY),
 * PHASE4-DESIGN 13. A runner-only file: it names the executors' types, so
 * nothing the API program loads may import it.
 */
export abstract class StockRunExecutor {
  abstract execute(input: ApplyExecuteInput): Promise<ExecuteResult>;
}
