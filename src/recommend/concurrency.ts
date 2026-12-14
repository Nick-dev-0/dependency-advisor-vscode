export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
        while (nextIndex < items.length) {
            const index = nextIndex++;

            results[index] = await task(items[index], index);
        }
    };

    const workerCount = Math.max(1, Math.min(limit, items.length));

    await Promise.all(Array.from({ length: workerCount }, worker));

    return results;
}

// Lets a caller stop waiting as soon as the signal fires, even when the work underneath cannot be cancelled.
export async function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal, createError: () => Error): Promise<T> {
    if (signal.aborted) {
        work.catch(() => undefined);
        throw createError();
    }

    let onAbort: (() => void) | undefined;

    const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(createError());
        signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
        return await Promise.race([work, aborted]);
    } finally {
        if (onAbort !== undefined) {
            signal.removeEventListener('abort', onAbort);
        }
    }
}
