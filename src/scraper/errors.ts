export type ScraperErrorKind = 'BLOCKED' | 'MAINTENANCE' | 'NETWORK' | 'PARSE';

export class ScraperError extends Error {
  readonly kind: ScraperErrorKind;
  readonly screenshotPath: string | null;

  constructor(
    kind: ScraperErrorKind,
    message: string,
    options?: { screenshotPath?: string | null; cause?: unknown },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'ScraperError';
    this.kind = kind;
    this.screenshotPath = options?.screenshotPath ?? null;
  }
}

export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
