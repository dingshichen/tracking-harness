import crypto from "node:crypto";
import { HttpError } from "../../errors.js";
import {
  SlotConflictError,
  type BrowserSlotDescriptor,
  type BrowserStorageState,
  type ClosedSlotSession,
  type ClosedSlotTakeover,
  type IBrowserPoolManager,
  type OpenedSlotSession,
  type OpenedSlotTakeover
} from "../../services/browser-pool-manager.js";

/**
 * 仅用于控制平面自动化测试的内存浏览器池管理器桩（已从生产代码彻底抽离）。
 * @author ding.shichen
 */
export class MockBrowserPoolManager implements IBrowserPoolManager {
  readonly mode = "local" as const;
  readonly targetImage = "mock-browser-slot";
  readonly slots = new Map<string, BrowserSlotDescriptor>();
  readonly sessionStates = new Map<string, BrowserStorageState>();
  readonly openSessionCalls: Array<{ slotId: string; leaseId: string }> = [];
  readonly closeSessionCalls: Array<{ slotId: string; leaseId: string }> = [];
  private readonly takeoverCookieValue?: string;

  constructor(options?: { takeoverCookieValue?: string }) {
    this.takeoverCookieValue = options?.takeoverCookieValue;
  }

  async listSlots(): Promise<BrowserSlotDescriptor[]> {
    return [...this.slots.values()];
  }

  async allocateSlot(
    maxSlots: number,
    excludedSlotIds?: ReadonlySet<string>
  ): Promise<BrowserSlotDescriptor> {
    for (const slot of this.slots.values()) {
      if (slot.status === "idle" && !slot.activeLeaseId && !excludedSlotIds?.has(slot.slotId)) {
        slot.status = "leased";
        slot.lastUsedAt = new Date().toISOString();
        return slot;
      }
    }
    if (this.slots.size >= maxSlots) {
      throw new HttpError(
        429,
        "BROWSER_POOL_EXHAUSTED",
        `全局浏览器池槽位已达上限（${maxSlots}），请稍后重试。`
      );
    }
    const slotId = `mock_slot_${crypto.randomBytes(4).toString("hex")}`;
    const slot: BrowserSlotDescriptor = {
      slotId,
      containerId: `mock-${slotId}`,
      internalUrl: "http://127.0.0.1:14320",
      token: crypto.randomBytes(16).toString("hex"),
      image: this.targetImage,
      imageId: "mock-img-v1",
      status: "leased",
      activeLeaseId: null,
      sessionsServed: 0,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString()
    };
    this.slots.set(slotId, slot);
    return slot;
  }

  async openSession(
    slot: BrowserSlotDescriptor,
    input: { leaseId: string; storageState?: BrowserStorageState }
  ): Promise<OpenedSlotSession> {
    if (slot.activeLeaseId && slot.activeLeaseId !== input.leaseId) {
      throw new SlotConflictError(`Slot already leased by ${slot.activeLeaseId}`);
    }
    this.openSessionCalls.push({ slotId: slot.slotId, leaseId: input.leaseId });
    if (input.storageState) {
      this.sessionStates.set(input.leaseId, {
        cookies: [...input.storageState.cookies],
        origins: [...input.storageState.origins]
      });
    } else {
      this.sessionStates.set(input.leaseId, { cookies: [], origins: [] });
    }
    slot.status = "leased";
    slot.activeLeaseId = input.leaseId;
    slot.sessionsServed += 1;
    return {
      leaseId: input.leaseId,
      cdpWsUrl: `ws://127.0.0.1:14320/internal/cdp/${encodeURIComponent(input.leaseId)}`,
      status: "leased"
    };
  }

  async openTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<OpenedSlotTakeover> {
    const target = this.slots.get(slot.slotId) ?? slot;
    target.status = "takeover";
    slot.status = "takeover";
    return {
      leaseId,
      vncWsUrl: `ws://127.0.0.1:14320/internal/vnc/${encodeURIComponent(leaseId)}`,
      vncActive: true
    };
  }

  async closeTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<ClosedSlotTakeover> {
    const target = this.slots.get(slot.slotId) ?? slot;
    target.status = "leased";
    slot.status = "leased";
    const existing = this.sessionStates.get(leaseId) ?? { cookies: [], origins: [] };
    const updated: BrowserStorageState = {
      cookies: [
        ...existing.cookies,
        {
          name: "th_takeover_session",
          value: this.takeoverCookieValue ?? `ok_${leaseId}`,
          domain: "example.com",
          path: "/"
        }
      ],
      origins: existing.origins
    };
    this.sessionStates.set(leaseId, updated);
    return {
      leaseId,
      vncActive: false,
      storageState: updated
    };
  }

  async closeSession(slot: BrowserSlotDescriptor, leaseId: string): Promise<ClosedSlotSession> {
    this.closeSessionCalls.push({ slotId: slot.slotId, leaseId });
    const state = this.sessionStates.get(leaseId);
    this.sessionStates.delete(leaseId);
    const target = this.slots.get(slot.slotId) ?? slot;
    target.status = "idle";
    target.activeLeaseId = null;
    slot.status = "idle";
    slot.activeLeaseId = null;
    return {
      leaseId,
      sessionsServed: target.sessionsServed,
      ...(state ? { storageState: state } : {})
    };
  }

  async destroySlot(slotId: string): Promise<boolean> {
    return this.slots.delete(slotId);
  }

  async ensureWarmPool(warmTarget: number, maxSlots: number): Promise<number> {
    let idle = 0;
    for (const s of this.slots.values()) {
      if (s.status === "idle" && !s.activeLeaseId) idle += 1;
    }
    let spawned = 0;
    while (idle < warmTarget && this.slots.size < maxSlots) {
      const slotId = `mock_slot_${crypto.randomBytes(4).toString("hex")}`;
      this.slots.set(slotId, {
        slotId,
        containerId: `mock-${slotId}`,
        internalUrl: "http://127.0.0.1:14320",
        token: crypto.randomBytes(16).toString("hex"),
        image: this.targetImage,
        imageId: "mock-img-v1",
        status: "idle",
        activeLeaseId: null,
        sessionsServed: 0,
        createdAt: new Date().toISOString(),
        lastUsedAt: null
      });
      idle += 1;
      spawned += 1;
    }
    return spawned;
  }

  async close(): Promise<void> {
    this.slots.clear();
    this.sessionStates.clear();
  }
}
