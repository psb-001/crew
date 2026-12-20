import { randomUUID } from 'node:crypto';
import { API_ROUTES } from '../shared/api-contract';
import type { HostLease, ID } from '../shared/contracts';

export class LeaseLostError extends Error {
  readonly roomId: ID;
  readonly hostId: ID;
  readonly generation: number;

  constructor(roomId: ID, hostId: ID, generation: number, reason: string) {
    super(reason);
    this.name = 'LeaseLostError';
    this.roomId = roomId;
    this.hostId = hostId;
    this.generation = generation;
  }
}

export interface LeaseState {
  roomId: ID;
  hostId: ID;
  generation: number;
  active: boolean;
  expiresAt: number;
}

export interface LeaseClientOptions {
  serviceUrl: string;
  authToken: string;
  roomId: ID;
  hostId?: ID;
  ttlMs?: number;
  renewIntervalMs?: number;
  requestTimeoutMs?: number;
  onLeaseLost?: (reason: string) => void;
  onLeaseRenewed?: (lease: HostLease) => void;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

async function readErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `${res.status} ${res.statusText}`;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      return parsed.error || parsed.message || text.slice(0, 300);
    } catch {
      return text.slice(0, 300);
    }
  } catch {
    return `${res.status} ${res.statusText}`;
  }
}

export class LeaseClient {
  readonly roomId: ID;
  readonly hostId: ID;
  private readonly serviceUrl: string;
  private authToken: string;
  private readonly ttlMs: number;
  private readonly renewIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onLeaseLost?: (reason: string) => void;
  private readonly onLeaseRenewed?: (lease: HostLease) => void;

  private _generation = 0;
  private _active = false;
  private _expiresAt = 0;
  private _lostNotified = false;
  private renewTimer: NodeJS.Timeout | null = null;
  private renewInFlight: Promise<HostLease | null> | null = null;
  private consecutiveRenewErrors = 0;

  constructor(options: LeaseClientOptions) {
    this.serviceUrl = stripTrailingSlash(options.serviceUrl);
    this.authToken = options.authToken;
    this.roomId = options.roomId;
    this.hostId = options.hostId ?? `host-${randomUUID()}`;
    this.ttlMs = Math.max(5_000, options.ttlMs ?? 30_000);
    this.renewIntervalMs = Math.max(
      1_500,
      options.renewIntervalMs ?? Math.floor(this.ttlMs / 3),
    );
    this.requestTimeoutMs = Math.max(2_000, options.requestTimeoutMs ?? 10_000);
    this.onLeaseLost = options.onLeaseLost;
    this.onLeaseRenewed = options.onLeaseRenewed;
  }

  get generation(): number {
    return this._generation;
  }

  get active(): boolean {
    return this._active;
  }

  get expiresAt(): number {
    return this._expiresAt;
  }

  get state(): LeaseState {
    return {
      roomId: this.roomId,
      hostId: this.hostId,
      generation: this._generation,
      active: this._active,
      expiresAt: this._expiresAt,
    };
  }

  updateAuthToken(authToken: string): void {
    this.authToken = authToken;
  }

  assertActive(): number {
    if (!this._active || this._generation <= 0) {
      throw new LeaseLostError(
        this.roomId,
        this.hostId,
        this._generation,
        `Host lease for room ${this.roomId} is not active`,
      );
    }
    return this._generation;
  }

  async acquire(): Promise<HostLease> {
    this.stopRenewTimer();
    const url = `${this.serviceUrl}${API_ROUTES.roomLeaseAcquire(this.roomId)}`;
    const res = await this.fetchWithTimeout(url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({
        hostId: this.hostId,
        ttlMs: this.ttlMs,
      }),
    });

    if (!res.ok) {
      const detail = await readErrorDetail(res);
      throw new Error(`Failed to acquire host lease for room ${this.roomId}: ${detail}`);
    }

    const data = (await res.json()) as { lease?: HostLease };
    const lease = data.lease;
    if (!lease || typeof lease.generation !== 'number' || lease.status !== 'active') {
      throw new Error(`Service returned an inactive or malformed host lease for room ${this.roomId}`);
    }

    this._generation = lease.generation;
    this._expiresAt = lease.expiresAt;
    this._active = true;
    this._lostNotified = false;
    this.consecutiveRenewErrors = 0;
    this.startRenewTimer();
    return lease;
  }

  async renew(): Promise<HostLease | null> {
    if (!this._active || this._generation <= 0) {
      return null;
    }
    if (this.renewInFlight) {
      return this.renewInFlight;
    }

    const promise = this.performRenew().finally(() => {
      if (this.renewInFlight === promise) {
        this.renewInFlight = null;
      }
    });
    this.renewInFlight = promise;
    return promise;
  }

  private async performRenew(): Promise<HostLease | null> {
    if (!this._active || this._generation <= 0) {
      return null;
    }

    const expectedGen = this._generation;
    const url = `${this.serviceUrl}${API_ROUTES.roomLeaseRenew(this.roomId)}`;

    let res: Response;
    try {
      res = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          hostId: this.hostId,
          generation: expectedGen,
          ttlMs: this.ttlMs,
        }),
      });
    } catch (err) {
      this.consecutiveRenewErrors += 1;
      const now = Date.now();
      if (now >= this._expiresAt || this.consecutiveRenewErrors >= 3) {
        const message = err instanceof Error ? err.message : String(err);
        this.handleLeaseLost(`Host lease renewal failed: ${message}`);
      }
      return null;
    }

    if (
      res.status === 409 ||
      res.status === 401 ||
      res.status === 403 ||
      res.status === 404 ||
      res.status === 410
    ) {
      const detail = await readErrorDetail(res);
      this.handleLeaseLost(`Host lease revoked or superseded (${res.status}): ${detail}`);
      return null;
    }

    if (!res.ok) {
      this.consecutiveRenewErrors += 1;
      const detail = await readErrorDetail(res);
      if (Date.now() >= this._expiresAt || this.consecutiveRenewErrors >= 3) {
        this.handleLeaseLost(`Host lease renewal failed (${res.status}): ${detail}`);
      }
      return null;
    }

    let data: { lease?: HostLease; revoked?: boolean; reason?: string };
    try {
      data = (await res.json()) as { lease?: HostLease; revoked?: boolean; reason?: string };
    } catch {
      this.consecutiveRenewErrors += 1;
      if (Date.now() >= this._expiresAt || this.consecutiveRenewErrors >= 3) {
        this.handleLeaseLost('Host lease renewal returned invalid JSON');
      }
      return null;
    }

    const lease = data.lease;
    if (
      data.revoked ||
      !lease ||
      lease.status !== 'active' ||
      lease.hostId !== this.hostId ||
      lease.generation !== expectedGen
    ) {
      this.handleLeaseLost(
        data.reason ||
          `Host lease no longer active (status=${lease?.status ?? 'missing'}, generation=${lease?.generation ?? 'unknown'})`,
      );
      return null;
    }

    if (!this._active || this._generation !== expectedGen) {
      return null;
    }

    this.consecutiveRenewErrors = 0;
    this._expiresAt = lease.expiresAt;
    try {
      this.onLeaseRenewed?.(lease);
    } catch {
      // Listener errors must never corrupt lease tracking.
    }
    return lease;
  }

  async release(): Promise<boolean> {
    this.stopRenewTimer();
    const wasActive = this._active;
    const gen = this._generation;
    this._active = false;
    this._lostNotified = true; // Intentional release is not an unexpected lease loss.

    if (!wasActive || gen <= 0) {
      return false;
    }

    const url = `${this.serviceUrl}${API_ROUTES.roomLeaseRelease(this.roomId)}`;
    try {
      const res = await this.fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify({
            hostId: this.hostId,
            generation: gen,
          }),
        },
        Math.min(this.requestTimeoutMs, 5_000),
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  markLost(reason: string): void {
    this.handleLeaseLost(reason);
  }

  private handleLeaseLost(reason: string): void {
    this.stopRenewTimer();
    this._active = false;
    if (this._lostNotified) {
      return;
    }
    this._lostNotified = true;
    try {
      this.onLeaseLost?.(reason);
    } catch {
      // Never propagate callback errors into timer loop.
    }
  }

  private startRenewTimer(): void {
    this.stopRenewTimer();
    this.renewTimer = setInterval(() => {
      void this.renew();
    }, this.renewIntervalMs);
    this.renewTimer.unref?.();
  }

  private stopRenewTimer(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }

  private buildHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.authToken}`,
    };
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Lease request timed out')), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
