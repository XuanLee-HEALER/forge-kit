import type { Subprocess } from "bun";
import { type Job, fromFailure, unavailable, validReply } from "./protocol";

type Lane = "probe" | "light" | "heavy" | "registry";
type Work = {
  job: Job;
  group: string;
  lane: Lane;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  promise: Promise<unknown>;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Slot = {
  lane: Lane;
  process?: Subprocess;
  work?: Work;
  timer?: ReturnType<typeof setTimeout>;
  affinity?: string;
};

/** Fixed-size IPC lanes. Heavy jobs rotate between instances and never use the probe slots. */
export class Scheduler {
  private readonly slots: Slot[] = ["probe", "probe", "light", "light", "heavy", "heavy", "registry"].map(
    (lane) => ({
      lane: lane as Lane,
    }),
  );
  private readonly queue: Work[] = [];
  private readonly pending = new Map<string, Work>();
  private readonly probeGroups = new Map<string, Slot>();
  private readonly lastGroup = new Map<Lane, string>();
  private sequence = 0;
  private closed = false;

  constructor(private readonly entry: string) {}

  request(job: Omit<Job, "id">, lane: Lane, group: string): Promise<unknown> {
    if (this.closed) return Promise.reject(unavailable());
    const previous = this.pending.get(job.key);
    if (previous) return previous.promise;
    if (this.pending.size >= 256) return Promise.reject(unavailable());
    if (lane === "probe" && !this.probeGroups.has(group)) {
      const probeSlots = this.slots.filter((slot) => slot.lane === "probe");
      const selected =
        probeSlots.find((slot) => !slot.work && ![...this.probeGroups.values()].includes(slot)) ??
        probeSlots.sort((left, right) => this.probeLoad(left) - this.probeLoad(right))[0];
      this.probeGroups.set(group, selected);
      if (this.probeGroups.size > 256) {
        const idle = [...this.probeGroups.keys()].find(
          (key) => key !== group && ![...this.pending.values()].some((work) => work.group === key),
        );
        if (idle) this.probeGroups.delete(idle);
      }
    }
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const work: Work = {
      job: { ...job, id: ++this.sequence },
      lane,
      group,
      promise,
      resolve,
      reject,
      deadline: Date.now() + 120_000,
    };
    this.pending.set(job.key, work);
    this.queue.push(work);
    work.timer = setTimeout(() => {
      const index = this.queue.indexOf(work);
      if (index < 0) return;
      this.queue.splice(index, 1);
      this.pending.delete(work.job.key);
      work.reject(unavailable());
      this.dispatch();
    }, 120_000);
    this.dispatch();
    return promise;
  }

  private probeLoad(slot: Slot): number {
    return (
      [...this.probeGroups.values()].filter((candidate) => candidate === slot).length + Number(!!slot.work)
    );
  }

  private dispatch(): void {
    if (this.closed) return;
    for (const slot of this.slots) {
      if (slot.work) continue;
      const available = this.queue.filter(
        (work) =>
          work.lane === slot.lane &&
          (slot.lane !== "probe" || this.probeGroups.get(work.group) === slot) &&
          (slot.lane !== "heavy" ||
            !this.slots.some((other) => other.lane === "heavy" && other.work?.group === work.group)),
      );
      let first = available.find((work) => work.group !== this.lastGroup.get(slot.lane)) ?? available[0];
      if (!first) continue;
      const affinity = this.slots.find(
        (other) =>
          other !== slot && other.lane === slot.lane && !other.work && other.affinity === first.group,
      );
      if (
        affinity &&
        slot.affinity !== first.group &&
        this.slots.indexOf(affinity) > this.slots.indexOf(slot)
      ) {
        const next = available.find((work) => work.group !== first.group);
        if (!next) continue;
        first = next;
      }
      this.queue.splice(this.queue.indexOf(first), 1);
      clearTimeout(first.timer);
      this.lastGroup.set(slot.lane, first.group);
      slot.work = first;
      slot.affinity = first.group;
      try {
        if (!slot.process) this.spawn(slot);
        slot.timer = setTimeout(() => this.failed(slot), Math.max(0, first.deadline - Date.now()));
        slot.process!.send(first.job);
      } catch {
        this.failed(slot);
      }
    }
  }

  private spawn(slot: Slot): void {
    const child = Bun.spawn([process.execPath, this.entry], {
      detached: true,
      env: { ...process.env },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ipc: (message, child) => {
        if (slot.process !== child) return;
        const work = slot.work;
        if (
          !work ||
          !validReply(message) ||
          message.id !== work.job.id ||
          message.generation !== work.job.generation ||
          message.resource !== work.job.resource
        ) {
          this.failed(slot);
          return;
        }
        this.release(slot);
        if (message.ok) work.resolve(message.value);
        else work.reject(fromFailure(message.failure));
        this.dispatch();
      },
      onDisconnect: () => {
        if (slot.process === child) this.failed(slot);
      },
      onExit: (child) => {
        if (slot.process === child) this.failed(slot);
      },
    });
    slot.process = child;
  }

  private release(slot: Slot): Work | undefined {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = undefined;
    const work = slot.work;
    if (work && this.pending.get(work.job.key) === work) this.pending.delete(work.job.key);
    slot.work = undefined;
    return work;
  }

  private failed(slot: Slot): void {
    this.release(slot)?.reject(unavailable());
    const child = slot.process;
    slot.process = undefined;
    slot.affinity = undefined;
    this.terminate(child);
    this.dispatch();
  }

  private terminate(child: Subprocess | undefined): void {
    if (!child) return;
    try {
      // Kill the isolated child process group, including any synchronous Git subprocess.
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
    }
  }

  /** Stop bound work and its process-local caches. Registry work has an independent lifetime. */
  invalidate(group?: string): void {
    if (group === undefined) this.probeGroups.clear();
    else this.probeGroups.delete(group);
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const work = this.queue[index];
      if ((work.lane === "registry" && !this.closed) || (group !== undefined && work.group !== group))
        continue;
      clearTimeout(work.timer);
      this.queue.splice(index, 1);
      this.pending.delete(work.job.key);
      work.reject(unavailable());
    }
    for (const slot of this.slots) {
      if (
        (slot.lane === "registry" && !this.closed) ||
        (group !== undefined && (slot.work?.group ?? slot.affinity) !== group)
      )
        continue;
      this.release(slot)?.reject(unavailable());
      const child = slot.process;
      slot.process = undefined;
      slot.affinity = undefined;
      this.terminate(child);
    }
    this.dispatch();
  }

  close(): void {
    this.closed = true;
    this.invalidate();
  }
}
