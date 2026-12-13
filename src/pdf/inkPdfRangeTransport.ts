import { PDFDataRangeTransport } from 'pdfjs-dist/legacy/build/pdf.mjs';

type FetchRange = (begin: number, endExclusive: number, signal: AbortSignal, priority: RequestPriority) => Promise<Uint8Array>;
type RangeCallbacks = { onChunkLoaded?: (bytes: number) => void; onError?: (error: unknown) => void };

export class InkPdfRangeTransport extends PDFDataRangeTransport {
  private readonly requests = new Set<AbortController>();
  private aborted = false;
  private resolveFailure!: (error: unknown) => void;
  readonly failure = new Promise<unknown>((resolve) => { this.resolveFailure = resolve; });

  constructor(length: number, private readonly fetchRange: FetchRange, private readonly callbacks?: RangeCallbacks,
    private readonly priority: RequestPriority = 'high') {
    super(length, null, true);
  }

  // Forks share the renewable URL reader but own their cancellation and PDF.js listeners.
  fork(priority = this.priority): InkPdfRangeTransport {
    return new InkPdfRangeTransport(this.length, this.fetchRange, this.callbacks, priority);
  }

  requestDataRange(begin: number, end: number): void {
    if (this.aborted) return;
    const controller = new AbortController();
    this.requests.add(controller);
    const endExclusive = Math.min(end, this.length);
    void (async () => {
      try {
        if (begin < 0 || begin >= endExclusive) throw new Error('Invalid PDF byte range');
        const chunk = await this.fetchRange(begin, endExclusive, controller.signal, this.priority);
        if (controller.signal.aborted) return;
        if (chunk.byteLength !== endExclusive - begin) throw new Error('Incomplete PDF byte range');
        const size = chunk.byteLength;
        this.onDataRange(begin, chunk);
        this.callbacks?.onChunkLoaded?.(size);
      } catch (error) {
        if (controller.signal.aborted) return;
        // PDF.js waits for the data and has no range error callback of its own.
        this.resolveFailure(error);
        this.abort();
        this.callbacks?.onError?.(error);
      } finally {
        this.requests.delete(controller);
      }
    })();
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    const reason = new Error('已关闭文档');
    this.resolveFailure(reason);
    for (const request of this.requests) request.abort(reason);
    this.requests.clear();
  }
}
