import { logServiceAlert } from "./alert-log.js";

export type PollTask = {
  run: (signal?: AbortSignal) => Promise<unknown> | void;
  code: string;
  component: string;
  title: string;
  intervalMs?: number;
};

export class PollRoster {
  private change = new AbortController();
  tasks: PollTask[] = [];

  get changed() { return this.change.signal; }

  update(tasks: PollTask[]) {
    if (this.tasks.length === tasks.length && this.tasks.every((task, index) => task === tasks[index])) return;
    this.tasks = tasks;
    this.change.abort();
    this.change = new AbortController();
  }
}

export async function runChangingPolls(roster: PollRoster, slots: number, signal: AbortSignal) {
  const schedule = new Map<PollTask, number>();
  const busy = new Set<PollTask>();
  async function runSlot() {
    while (!signal.aborted) {
      const current = new Set(roster.tasks);
      for (const task of schedule.keys()) if (!current.has(task)) schedule.delete(task);
      for (const task of current) if (!schedule.has(task) && !busy.has(task)) schedule.set(task, 0);
      const now = performance.now();
      const next = [...schedule.entries()].sort((a, b) => a[1] - b[1])[0];
      if (!next || next[1] > now) {
        const wake = AbortSignal.any([signal, roster.changed]);
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); wake.removeEventListener("abort", done); resolve(); };
          const timer = next ? setTimeout(done, next[1] - now) : undefined;
          wake.addEventListener("abort", done, { once: true });
        });
        continue;
      }
      const [task] = next;
      schedule.delete(task);
      busy.add(task);
      try { await task.run(signal); }
      catch (error) {
        if (!signal.aborted) logServiceAlert({ code: task.code, title: task.title, component: task.component, error });
      } finally {
        busy.delete(task);
        if (roster.tasks.includes(task)) schedule.set(task, performance.now() + (task.intervalMs ?? 5000));
      }
    }
  }
  await Promise.all(Array.from({ length: slots }, runSlot));
}

// Each slot takes the oldest eligible source. A source goes back to the end of
// the queue only after its poll finishes, so two slots cannot poll it together.
export async function runPolls(tasks: PollTask[], slots: number, signal?: AbortSignal): Promise<void> {
  const queue = tasks.map(task => ({ task, nextAt: 0 }));
  async function runSlot() {
    while (!signal?.aborted) {
      const entry = queue.shift();
      if (!entry) return;
      const delay = entry.nextAt - performance.now();
      if (delay > 0) {
        await new Promise<void>(resolve => {
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, delay);
          signal?.addEventListener("abort", done, { once: true });
        });
        if (signal?.aborted) return;
      }
      const { run, intervalMs = 5_000, ...alert } = entry.task;
      try {
        await run(signal);
      } catch (error) {
        if (!signal?.aborted) logServiceAlert({ ...alert, error });
      }
      if (signal) {
        entry.nextAt = performance.now() + intervalMs;
        queue.push(entry);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(slots, tasks.length) }, runSlot));
}
