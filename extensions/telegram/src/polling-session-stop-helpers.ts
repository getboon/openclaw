// Telegram plugin module implements shared graceful-stop helpers for both the classic
// getUpdates polling cycle and the isolated-ingress worker cycle.
export const POLL_STOP_GRACE_MS = 15_000;

export const waitForGracefulStop = async (stop: () => Promise<void>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      stop(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, POLL_STOP_GRACE_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};
