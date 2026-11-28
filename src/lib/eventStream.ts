export interface EventStreamMessage {
  data: string;
}

export function connectEventStream(
  url: string,
  token: string | null | undefined,
  onMessage: (message: EventStreamMessage) => void,
  onConnectionChange?: (connected: boolean) => void,
): () => void {
  const controller = new AbortController();
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const waitToRetry = () => new Promise<void>((resolve) => {
    let timer = 0;
    const finish = () => {
      window.clearTimeout(timer);
      controller.signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = window.setTimeout(finish, 2000);
    controller.signal.addEventListener('abort', finish, { once: true });
  });

  const consume = async () => {
    while (!controller.signal.aborted) {
      try {
        const response = await fetch(url, { headers, signal: controller.signal });
        if (response.status === 401 || response.status === 403) {
          onConnectionChange?.(false);
          return;
        }
        if (!response.ok || !response.body) throw new Error(`Event stream failed (${response.status})`);

        onConnectionChange?.(true);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let separator = buffer.indexOf('\n\n');
          while (separator !== -1) {
            const frame = buffer.slice(0, separator);
            buffer = buffer.slice(separator + 2);
            const data = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (data) onMessage({ data });
            separator = buffer.indexOf('\n\n');
          }
        }
        try { await reader.cancel(); } catch { /* stream already closed */ }
        onConnectionChange?.(false);
      } catch {
        if (controller.signal.aborted) return;
        onConnectionChange?.(false);
      }
      await waitToRetry();
    }
  };

  void consume();
  return () => controller.abort();
}
