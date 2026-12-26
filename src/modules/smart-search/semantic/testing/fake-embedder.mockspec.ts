import { VECTOR_DIM } from '../embed-model';
import type {
  EmbedderAvailability,
  EmbedderClientService,
} from '../embedder/embedder-client.service';
import { EmbedderError } from '../embedder/embedder-client.service';
import { quantizeVector } from '../embedder/embedder-protocol';

/**
 * Deterministic stand-in of the embedding model for the specs: every word
 * of a text lights two dimensions chosen by a hash of the word, so two
 * texts are close exactly as far as they share words. Same text, same
 * vector, on every run.
 */
export function fakeVector(text: string): Int8Array {
  const vector = new Float32Array(VECTOR_DIM);
  for (const word of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue;
    let h = 2166136261;
    for (let i = 0; i < word.length; i++) {
      h = Math.imul(h ^ word.charCodeAt(i), 16777619) >>> 0;
    }
    vector[h % VECTOR_DIM] += 1;
    vector[(h >>> 9) % VECTOR_DIM] += 0.5;
  }
  return quantizeVector(vector);
}

export type FakeEmbedderMode = 'ok' | 'absent' | 'slow' | 'throw' | 'crash';

/**
 * Stand-in of EmbedderClientService. `mode` decides how a query embed ends:
 *   ok      the vector, at once
 *   absent  null at once (daemon down / starting); the vector is delivered
 *           to the listener when `deliverLate()` is called
 *   slow    the vector after `delayMs` (past any request budget)
 *   throw   the call rejects (the real client never does; the port must
 *           survive it anyway)
 *   crash   passages reject with EMBEDDER_DOWN after `crashAfter` batches
 */
export class FakeEmbedder {
  mode: FakeEmbedderMode = 'ok';
  delayMs = 400;
  crashAfter = 0;
  availabilityValue: EmbedderAvailability = { available: true };
  readonly queryCalls: string[] = [];
  readonly passageCalls: string[][] = [];
  private late: (() => void)[] = [];

  availability(): EmbedderAvailability {
    return this.availabilityValue;
  }

  embedQuery(
    text: string,
    _budgetMs: number,
    onVector?: (vector: Int8Array) => void,
  ): Promise<Int8Array | null> {
    this.queryCalls.push(text);
    const vector = fakeVector(text);
    switch (this.mode) {
      case 'absent':
        this.late.push(() => onVector?.(vector));
        return Promise.resolve(null);
      case 'slow':
        return new Promise((resolve) => {
          setTimeout(() => {
            onVector?.(vector);
            resolve(vector);
          }, this.delayMs);
        });
      case 'throw':
        return Promise.reject(new Error('embedder exploded'));
      default:
        onVector?.(vector);
        return Promise.resolve(vector);
    }
  }

  /** The background warm-up finished: listeners of absent calls get theirs. */
  deliverLate(): void {
    const late = this.late;
    this.late = [];
    for (const deliver of late) deliver();
  }

  embedPassages(texts: string[]): Promise<Int8Array[]> {
    if (this.mode === 'crash' && this.passageCalls.length >= this.crashAfter) {
      return Promise.reject(new EmbedderError('EMBEDDER_DOWN'));
    }
    this.passageCalls.push([...texts]);
    return Promise.resolve(texts.map((t) => fakeVector(t)));
  }

  /** Typed as the service the constructors ask for. */
  asService(): EmbedderClientService {
    return this as unknown as EmbedderClientService;
  }
}
