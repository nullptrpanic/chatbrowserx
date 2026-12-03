/** Detects abort-shaped platform failures without retaining upstream messages. */
export function isAbortFailure(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}

/** Detects timeout-shaped platform failures (`AbortSignal.timeout`) without retaining upstream messages. */
export function isTimeoutFailure(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'TimeoutError'
    : typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        error.name === 'TimeoutError';
}

/** Throws a standard `AbortError` DOMException when `signal` is already aborted. */
export function throwIfAborted(signal: AbortSignal, message = 'Operation was aborted.'): void {
  if (signal.aborted) {
    throw new DOMException(message, 'AbortError');
  }
}
