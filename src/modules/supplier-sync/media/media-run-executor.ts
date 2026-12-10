import type { ApplyExecuteInput } from '../runs/apply.executor';
import type { ExecuteResult } from '../runs/dry-run.executor';

/**
 * The MEDIA executor as the runner dispatches it (DRY_RUN and APPLY),
 * PHASE5-DESIGN 10. A runner-only file: it names the executors' types, so
 * nothing the API program loads may import it.
 */
export abstract class MediaRunExecutor {
  abstract execute(input: ApplyExecuteInput): Promise<ExecuteResult>;
}
