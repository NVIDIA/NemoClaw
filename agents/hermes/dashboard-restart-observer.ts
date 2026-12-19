// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

export const RESTART_UNKNOWN =
  "Gateway restart outcome is unknown. Reconnect or reload the dashboard, then check gateway status before trying another restart.";

interface ActionStatus {
  running: boolean;
  exit_code: number | null;
}

/** Observe one accepted restart; this function never submits a restart. */
export function observeRestart<T extends ActionStatus, S>(options: {
  deadlineAt?: number;
  getActionStatus: (signal: AbortSignal, onAuthNavigation: () => void) => Promise<T>;
  getStatus: (signal: AbortSignal) => Promise<S>;
  onStatus: (status: T) => void;
  onComplete: (status: T, metadata: S | null) => void;
  onUnknown: () => void;
}): () => void {
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let metadataTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Set<() => void>();

  const stop = () => {
    stopped = true;
    clearTimeout(deadline);
    clearTimeout(retry);
    clearTimeout(metadataTimer);
    for (const cancel of pending) cancel();
  };
  const unknown = () => {
    if (stopped) return;
    stop();
    options.onUnknown();
  };
  // Independent of the awaited promise: fetchJSON also stays pending during auth navigation.
  const deadlineAt = options.deadlineAt ?? Date.now() + 60_000;
  const deadline = setTimeout(unknown, Math.max(0, deadlineAt - Date.now()));
  if (Date.now() >= deadlineAt) {
    unknown();
    return stop;
  }

  const read = <V>(
    request: (signal: AbortSignal, onAuthNavigation: () => void) => Promise<V>,
  ): Promise<V> =>
    new Promise((resolve, reject) => {
      const controller = new AbortController();
      let attemptTimer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        pending.delete(cancel);
        clearTimeout(attemptTimer);
        controller.abort();
        reject(new Error("Restart observation ended"));
      };
      pending.add(cancel);
      attemptTimer = setTimeout(cancel, 10_000);
      Promise.resolve()
        .then(() => {
          if (stopped) throw new Error("Restart observation ended");
          // Recognized auth navigation retains upstream's pending promise until unload or
          // the overall deadline. Do not retry a request while authentication is navigating.
          return request(controller.signal, () => clearTimeout(attemptTimer));
        })
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(attemptTimer);
          pending.delete(cancel);
        });
    });

  const poll = async () => {
    try {
      const status = await read(options.getActionStatus);
      if (stopped) return;
      if (Date.now() >= deadlineAt) {
        unknown();
        return;
      }
      options.onStatus(status);
      if (!status.running) {
        if (status.exit_code === null) {
          unknown();
          return;
        }
        clearTimeout(deadline);
        let metadata: S | null = null;
        if (status.exit_code === 0) {
          // This read only enriches the completion message; it does not establish readiness.
          metadata = await Promise.race([
            read(options.getStatus).catch(() => null),
            new Promise<null>((resolve) => {
              metadataTimer = setTimeout(() => resolve(null), 3_000);
            }),
          ]);
        }
        if (stopped) return;
        stop();
        options.onComplete(status, metadata);
        return;
      }
    } catch {
      // Preserve upstream retries for rejected status reads within the observation deadline.
    }
    if (!stopped) retry = setTimeout(() => void poll(), 1_500);
  };
  void poll();
  return stop;
}
