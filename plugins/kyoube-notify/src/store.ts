import { createHash } from "node:crypto";
import type { ScopeKey } from "@paperclipai/plugin-sdk";
import type { PushTarget } from "./webpush/endpoints.js";
import type { SendOutcome } from "./webpush/send.js";
import { generateVapidKeys, type VapidKeys } from "./webpush/vapid.js";

export interface DeviceRecord {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  createdAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface Prefs {
  failures: boolean;
  comments: boolean;
}

export interface StateLike {
  get(key: ScopeKey): Promise<unknown>;
  set(key: ScopeKey, value: unknown): Promise<void>;
  delete(key: ScopeKey): Promise<void>;
}

export const MAX_DEVICES = 10;
/** Lock key for every step on the device records and their ownership entries, which cross people. */
const DEVICES = "devices";
/** How long a seen question that is no longer open is remembered. */
const SEEN_QUESTION_TTL_MS = 3_600_000;

/** A short, stable id for a device, derived from its endpoint, so the UI never has to send the endpoint back. */
export function deviceIdOf(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
}

/**
 * Everything the plugin keeps, in instance-scoped plugin state (the core's
 * database, so the existing backups cover it). The state API has no user
 * scope, so per-person entries are keyed by user id: `subs:<userId>`,
 * `prefs:<userId>`. Everything lives in the `notify` namespace.
 */
export class NotifyStore {
  /** One queue per lock key: steps on the same key run one at a time, different keys never wait for each other. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly state: StateLike, private readonly now: () => number = Date.now) {}

  private key(stateKey: string): ScopeKey {
    return { scopeKind: "instance", namespace: "notify", stateKey };
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * Runs read-modify-write steps on one lock key one at a time: the worker handles events
   * concurrently. Keys are the state keys a step touches (`DEVICES` covers the device records
   * and their ownership entries together, which cross people), so a slow call on one key never
   * delays another.
   */
  private exclusive<T>(lockKey: string, work: () => Promise<T>): Promise<T> {
    const tail = this.queues.get(lockKey) ?? Promise.resolve();
    const run = tail.then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    this.queues.set(lockKey, settled);
    // Forget the key once nothing is queued behind it, so the map never outgrows what is in flight.
    void settled.then(() => { if (this.queues.get(lockKey) === settled) this.queues.delete(lockKey); });
    return run;
  }

  async vapid(): Promise<VapidKeys> {
    return this.exclusive("vapid", async () => {
      const stored = (await this.state.get(this.key("vapid"))) as Partial<VapidKeys> | null;
      if (stored && typeof stored.publicKey === "string" && typeof stored.privateKey === "string") return { publicKey: stored.publicKey, privateKey: stored.privateKey };
      const keys = generateVapidKeys();
      await this.state.set(this.key("vapid"), keys);
      return keys;
    });
  }

  async devices(userId: string): Promise<DeviceRecord[]> {
    return this._devices(userId);
  }

  private async _devices(userId: string): Promise<DeviceRecord[]> {
    const value = await this.state.get(this.key(`subs:${userId}`));
    return Array.isArray(value) ? (value as DeviceRecord[]) : [];
  }

  private async saveDevices(userId: string, devices: DeviceRecord[]): Promise<void> {
    if (devices.length === 0) await this.state.delete(this.key(`subs:${userId}`));
    else await this.state.set(this.key(`subs:${userId}`), devices);
  }

  async addDevice(userId: string, target: PushTarget, label: string): Promise<DeviceRecord> {
    return this.exclusive(DEVICES, async () => {
      const id = deviceIdOf(target.endpoint);
      const record: DeviceRecord = {
        id,
        endpoint: target.endpoint,
        p256dh: target.p256dh,
        auth: target.auth,
        label: label.trim().slice(0, 60) || "This device",
        createdAt: this.iso(),
        lastSuccessAt: null,
        lastError: null,
        lastErrorAt: null,
      };
      // A browser has one subscription: whoever turns it on last owns it, so a shared computer
      // never sends the previous person's notifications to the next person's screen.
      const ownerKey = this.key(`endpoint-owner:${id}`);
      const previous = await this.state.get(ownerKey);
      if (typeof previous === "string" && previous !== userId) {
        await this.saveDevices(previous, (await this._devices(previous)).filter((device) => device.id !== id));
      }
      await this.state.set(ownerKey, userId);
      const others = (await this._devices(userId)).filter((device) => device.id !== id);
      const all = [...others, record];
      await this.saveDevices(userId, all.slice(-MAX_DEVICES));
      for (const dropped of all.slice(0, -MAX_DEVICES)) await this.releaseOwner(userId, dropped.id);
      return record;
    });
  }

  /** Drops the ownership entry for a device, if it still points at this person. */
  private async releaseOwner(userId: string, deviceId: string): Promise<void> {
    const key = this.key(`endpoint-owner:${deviceId}`);
    if ((await this.state.get(key)) === userId) await this.state.delete(key);
  }

  async removeDevice(userId: string, deviceId: string): Promise<boolean> {
    return this.exclusive(DEVICES, async () => {
      const devices = await this._devices(userId);
      const kept = devices.filter((device) => device.id !== deviceId);
      if (kept.length === devices.length) return false;
      await this.saveDevices(userId, kept);
      await this.releaseOwner(userId, deviceId);
      return true;
    });
  }

  /** Applies one send's outcomes for one person in a single write: gone devices are removed, the rest get their last result. */
  async applyOutcomes(userId: string, outcomes: Map<string, SendOutcome>): Promise<void> {
    return this.exclusive(DEVICES, async () => {
      const at = this.iso();
      const next = (await this._devices(userId)).flatMap((device): DeviceRecord[] => {
        const outcome = outcomes.get(device.id);
        if (!outcome) return [device];
        if (outcome.result === "gone") return [];
        if (outcome.result === "delivered") return [{ ...device, lastSuccessAt: at, lastError: null, lastErrorAt: null }];
        return [{ ...device, lastError: outcome.error, lastErrorAt: at }];
      });
      await this.saveDevices(userId, next);
      for (const [deviceId, outcome] of outcomes) if (outcome.result === "gone") await this.releaseOwner(userId, deviceId);
    });
  }

  async prefs(userId: string): Promise<Prefs> {
    return this._prefs(userId);
  }

  private async _prefs(userId: string): Promise<Prefs> {
    const value = (await this.state.get(this.key(`prefs:${userId}`))) as Partial<Prefs> | null;
    return { failures: value?.failures === true, comments: value?.comments === true };
  }

  async setPrefs(userId: string, patch: Partial<Prefs>): Promise<Prefs> {
    return this.exclusive(`prefs:${userId}`, async () => {
      const current = await this._prefs(userId);
      const next: Prefs = {
        failures: typeof patch.failures === "boolean" ? patch.failures : current.failures,
        comments: typeof patch.comments === "boolean" ? patch.comments : current.comments,
      };
      await this.state.set(this.key(`prefs:${userId}`), next);
      return next;
    });
  }

  /**
   * Stores the task's status and returns the one stored before (null if none), atomically. Every
   * status is kept: the core does not always say what a task came from, and this stored value is
   * then the only record of it.
   */
  async swapStatus(issueId: string, status: string): Promise<string | null> {
    const key = this.key(`issue-status:${issueId}`);
    return this.exclusive(key.stateKey, async () => {
      const value = await this.state.get(key);
      if (value !== status) await this.state.set(key, status);
      return typeof value === "string" ? value : null;
    });
  }

  /** The seen questions of a task, `{ questionId: seenAtMs }`; the earlier array of ids reads as seen now. */
  private async seenQuestions(key: ScopeKey): Promise<{ stored: unknown; seen: Record<string, number> }> {
    const stored = await this.state.get(key);
    const seen: Record<string, number> = {};
    if (Array.isArray(stored)) {
      for (const id of stored) if (typeof id === "string") seen[id] = this.now();
    } else if (typeof stored === "object" && stored !== null) {
      for (const [id, at] of Object.entries(stored)) if (typeof at === "number") seen[id] = at;
    }
    return { stored, seen };
  }

  /**
   * True the first time it is called for a question of a task; false after. Call it just before
   * delivering that question. A question 1.18.2 already announced, recorded under its own
   * `seen-interaction:<questionId>` key, counts as seen: it moves into the task's map and the old
   * key is dropped.
   */
  async claimQuestion(issueId: string, questionId: string): Promise<boolean> {
    const key = this.key(`seen-questions:${issueId}`);
    return this.exclusive(key.stateKey, async () => {
      const { seen } = await this.seenQuestions(key);
      if (questionId in seen) return false;
      const legacy = this.key(`seen-interaction:${questionId}`);
      const announced = Boolean(await this.state.get(legacy));
      seen[questionId] = this.now();
      await this.state.set(key, seen);
      if (announced) await this.state.delete(legacy);
      return !announced;
    });
  }

  /**
   * Forgets the task's seen questions that are not in `openIds` and were seen more than an hour ago,
   * so answered questions do not pile up under the one `seen-questions:<issueId>` key. The hour keeps a
   * check that listed the questions before another one claimed a new question from dropping it, which
   * would announce it twice. Drops the key when nothing is left.
   */
  async pruneQuestions(issueId: string, openIds: string[]): Promise<void> {
    const key = this.key(`seen-questions:${issueId}`);
    await this.exclusive(key.stateKey, async () => {
      const { stored, seen } = await this.seenQuestions(key);
      if (stored === undefined || stored === null) return;
      const open = new Set(openIds);
      const cutoff = this.now() - SEEN_QUESTION_TTL_MS;
      const kept = Object.entries(seen).filter(([id, at]) => open.has(id) || at > cutoff);
      if (kept.length === Object.keys(seen).length) {
        // An array of the earlier shape gets its seen times written now, so it can age out later.
        if (Array.isArray(stored)) await this.state.set(key, seen);
        return;
      }
      if (kept.length === 0) await this.state.delete(key);
      else await this.state.set(key, Object.fromEntries(kept));
    });
  }

  /** True when no failure push went out for this agent within `windowMs`; records now when it returns true. */
  async claimFailure(agentId: string, windowMs: number): Promise<boolean> {
    const key = this.key(`throttle:${agentId}`);
    return this.exclusive(key.stateKey, async () => {
      const now = this.now();
      const last = await this.state.get(key);
      if (typeof last === "number" && last <= now && now - last < windowMs) return false;
      await this.state.set(key, now);
      return true;
    });
  }
}
