import { apiRequest } from "@/lib/queryClient";

export type PreLearnJobProgress = { done: number; total: number };

/**
 * True for errors worth retrying on the next poll tick: network-level
 * failures and 5xx responses (including Cloudflare edge errors like 524,
 * whose body is an HTML page rather than our JSON). 4xx responses are real
 * client errors and should abort immediately.
 */
export function isTransientPollError(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  const status = err.message.match(/^(\d+):/);
  if (!status) return true; // fetch TypeError — network blip
  return Number(status[1]) >= 500;
}

type JobStatusResponse<T> = {
  status: "pending" | "running" | "done" | "error";
  progress: PreLearnJobProgress;
  result?: T;
  error?: string;
};

/**
 * Poll a queued Pre-Learn job (created by /api/pre-learn/classify or
 * /api/pre-learn/generate-examples) until it finishes, resolving with its
 * result. Each poll also lets the server re-enqueue a job whose worker died
 * before pickup. Throws if the job errors or makes no progress for
 * `stallTimeoutMs` (the server independently fails jobs whose worker stops
 * heartbeating for 5 minutes).
 *
 * Pass `signal` to stop polling when the caller walks away (e.g. the user
 * closes the dialog): the returned promise rejects with an AbortError-named
 * error. The server-side job keeps running — its work is cached — so a later
 * run picks up where this one left off.
 */
export async function pollPreLearnJob<T>(
  jobId: number,
  userId: number,
  opts?: {
    onProgress?: (p: PreLearnJobProgress) => void;
    pollIntervalMs?: number;
    stallTimeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  const pollIntervalMs = opts?.pollIntervalMs ?? 1500;
  const stallTimeoutMs = opts?.stallTimeoutMs ?? 300_000;
  const signal = opts?.signal;

  const throwIfAborted = () => {
    if (signal?.aborted) {
      const err = new Error("Polling aborted");
      err.name = "AbortError";
      throw err;
    }
  };

  let lastChangeKey = "";
  let lastChangeAt = Date.now();

  while (true) {
    throwIfAborted();
    let data: JobStatusResponse<T>;
    try {
      const res = await apiRequest("GET", `/api/pre-learn/job/${jobId}?userId=${userId}`);
      data = (await res.json()) as JobStatusResponse<T>;
    } catch (e) {
      // A single failed poll (server restart, edge timeout) shouldn't kill a
      // job that's still running — keep polling until the stall timeout.
      if (!isTransientPollError(e)) throw e;
      if (Date.now() - lastChangeAt > stallTimeoutMs) throw e;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    if (data.status === "done") return data.result as T;
    if (data.status === "error") throw new Error(data.error || "Background job failed");

    if (data.progress) opts?.onProgress?.(data.progress);

    const changeKey = `${data.status}:${data.progress?.done ?? 0}`;
    if (changeKey !== lastChangeKey) {
      lastChangeKey = changeKey;
      lastChangeAt = Date.now();
    } else if (Date.now() - lastChangeAt > stallTimeoutMs) {
      throw new Error(
        "Background job stalled: no progress from the server. Please try again.",
      );
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}
