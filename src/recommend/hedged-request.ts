export interface HedgeOptions {
    // How long the first attempt may run before a second one is started next to it.
    hedgeAfterMs: number;
    maxAttempts?: number;
    signal?: AbortSignal;
    // Decides whether a failed attempt is worth another try. By default every failure is.
    shouldRetry?: (error: unknown) => boolean;
}

export interface HedgedResult<T> {
    value: T;
    attempts: number;
}

const DEFAULT_MAX_ATTEMPTS = 2;

function createCancellation(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('The request was cancelled.');
}

// Maven Central sometimes leaves a request hanging that would normally take a fraction of a second.
// Starting a second attempt after a short wait, and keeping whichever answers first, avoids waiting for the hanging one.
// A failed attempt is retried straight away when it is worth retrying. The losing attempts are cancelled.
export function runHedged<T>(attempt: (signal: AbortSignal) => Promise<T>, options: HedgeOptions): Promise<HedgedResult<T>> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    const shouldRetry = options.shouldRetry ?? (() => true);
    const outerSignal = options.signal;

    if (outerSignal?.aborted) {
        return Promise.reject(createCancellation(outerSignal));
    }

    return new Promise<HedgedResult<T>>((resolve, reject) => {
        const controllers: AbortController[] = [];
        let started = 0;
        let running = 0;
        let settled = false;
        let lastError: unknown;
        let hedgeTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (action: () => void): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(hedgeTimer);
            outerSignal?.removeEventListener('abort', onOuterAbort);
            controllers.forEach((controller) => controller.abort());
            action();
        };

        const onOuterAbort = (): void => {
            finish(() => reject(createCancellation(outerSignal as AbortSignal)));
        };

        const start = (): void => {
            clearTimeout(hedgeTimer);

            if (settled || started >= maxAttempts) {
                return;
            }

            started++;
            running++;

            const controller = new AbortController();
            let work: Promise<T>;

            controllers.push(controller);

            try {
                work = attempt(controller.signal);
            } catch (error) {
                work = Promise.reject(error);
            }

            work.then(
                (value) => finish(() => resolve({ value, attempts: started })),
                (error: unknown) => {
                    running--;
                    lastError = error;

                    if (settled) {
                        return;
                    }

                    if (shouldRetry(error) && started < maxAttempts) {
                        start();
                        return;
                    }

                    if (running === 0) {
                        finish(() => reject(lastError));
                    }
                }
            );

            if (started < maxAttempts) {
                hedgeTimer = setTimeout(start, options.hedgeAfterMs);
            }
        };

        outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
        start();
    });
}
