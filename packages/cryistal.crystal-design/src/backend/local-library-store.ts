/**
 * Durable LocalLibraryStore in Aura's Space App Host.
 *
 * Implements the server half of Crystal's `LocalLibraryHost`
 * (`WorkspaceJournal`, `VersionedKeyedValueStore`, and
 * `WorkspaceStorageNamespace` reservations) persisted in `aura.state` so
 * Crystal's Yjs canvas documents survive Aura restarts even though the
 * loopback `CodeModuleRouter` port changes on every launch (ADR 0027).
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { randomUUID } from "node:crypto";
import type { StateCapability } from "./host-types";

const LIBRARY_STATE_KEY = "crystal:local-library:v1";

export type LibraryWriteReceipt = {
  libraryId: string;
  workspaceId: string | null;
  operationId: string;
  sequence: string;
};

export type LibraryReservationState = "reserved" | "populated" | "published";

export type LibraryReservation = {
  libraryId: string;
  workspaceId: string;
  attemptId: string;
  token: string;
};

type PersistedStream = {
  checkpointBase64: string | null;
  updatesBase64: string[];
};

type PersistedReservation = {
  attemptId: string;
  token: string;
  state: LibraryReservationState;
};

type PersistedLibraryState = {
  libraryId: string;
  sequence: number;
  streams: Record<string, PersistedStream>;
  receipts: Record<string, LibraryWriteReceipt>;
  kv: Record<string, { version: string; valueBase64: string }>;
  reservations: Record<string, PersistedReservation>;
};

export class CrystalLocalLibraryStore {
  private data: PersistedLibraryState | null = null;
  private loadPromise: Promise<PersistedLibraryState> | null = null;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly state?: StateCapability,
    private readonly defaultLibraryId = "aura-space-library",
  ) {}

  private async ensureLoaded(): Promise<PersistedLibraryState> {
    if (this.data) return this.data;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        const saved = this.state
          ? await this.state.get<PersistedLibraryState>(LIBRARY_STATE_KEY)
          : null;
        if (saved && typeof saved.libraryId === "string") {
          this.data = saved;
          return saved;
        }
        const initial: PersistedLibraryState = {
          libraryId: this.defaultLibraryId,
          sequence: 0,
          streams: {
            catalog: { checkpointBase64: null, updatesBase64: [] },
          },
          receipts: {},
          kv: {},
          reservations: {},
        };
        this.data = initial;
        await this.persist();
        return initial;
      })().catch((err) => {
        this.loadPromise = null;
        throw err;
      });
    }
    return this.loadPromise;
  }

  private async persist(): Promise<void> {
    if (!this.state || !this.data) return;
    const snapshot = structuredClone(this.data);
    const state = this.state;
    const next = this.persistChain.then(() =>
      state.set(LIBRARY_STATE_KEY, snapshot),
    );
    this.persistChain = next.catch(() => {});
    await next;
  }

  async open(libraryId?: string): Promise<{ libraryId: string }> {
    const db = await this.ensureLoaded();
    if (libraryId && libraryId.trim() && db.libraryId === this.defaultLibraryId) {
      db.libraryId = libraryId.trim();
      await this.persist();
    }
    return { libraryId: db.libraryId };
  }

  async loadStream(streamId: string): Promise<{
    verified: true;
    checkpointBase64: string | null;
    updatesBase64: string[];
    sequence: string;
  }> {
    const db = await this.ensureLoaded();
    let stream = db.streams[streamId];
    if (!stream) {
      stream = { checkpointBase64: null, updatesBase64: [] };
      db.streams[streamId] = stream;
      await this.persist();
    }
    return {
      verified: true,
      checkpointBase64: stream.checkpointBase64,
      updatesBase64: [...stream.updatesBase64],
      sequence: String(db.sequence),
    };
  }

  async appendStream(input: {
    streamId: string;
    operationId: string;
    updateBase64: string;
  }): Promise<LibraryWriteReceipt> {
    const db = await this.ensureLoaded();
    const prior = db.receipts[input.operationId];
    if (prior) return prior;

    let stream = db.streams[input.streamId];
    if (!stream) {
      stream = { checkpointBase64: null, updatesBase64: [] };
      db.streams[input.streamId] = stream;
    }
    stream.updatesBase64.push(input.updateBase64);
    db.sequence += 1;

    const receipt: LibraryWriteReceipt = {
      libraryId: db.libraryId,
      workspaceId: input.streamId === "catalog" ? null : input.streamId,
      operationId: input.operationId,
      sequence: String(db.sequence),
    };
    db.receipts[input.operationId] = receipt;
    await this.persist();
    return receipt;
  }

  async publishMigration(input: {
    streamId: string;
    operationId: string;
    expectedSequence: string;
    updateBase64: string;
  }): Promise<LibraryWriteReceipt> {
    const db = await this.ensureLoaded();
    const prior = db.receipts[input.operationId];
    if (prior) return prior;
    if (input.expectedSequence !== String(db.sequence)) {
      throw new Error("MIGRATION_CONFLICT");
    }
    return this.appendStream(input);
  }

  async checkpointStream(input: {
    streamId: string;
    throughSequence: string;
    snapshotBase64: string;
  }): Promise<void> {
    const db = await this.ensureLoaded();
    db.streams[input.streamId] = {
      checkpointBase64: input.snapshotBase64,
      updatesBase64: [],
    };
    await this.persist();
  }

  async resolveReceipt(operationId: string): Promise<LibraryWriteReceipt | null> {
    const db = await this.ensureLoaded();
    return db.receipts[operationId] ?? null;
  }

  async getManyKv(
    keys: readonly string[],
  ): Promise<Array<{ version: string | null; valueBase64: string | null }>> {
    const db = await this.ensureLoaded();
    return keys.map((key) => {
      const entry = db.kv[key];
      return entry
        ? { version: entry.version, valueBase64: entry.valueBase64 }
        : { version: null, valueBase64: null };
    });
  }

  async compareExchangeKv(input: {
    key: string;
    expectedVersion: string | null;
    valueBase64: string | null;
  }): Promise<{ applied: boolean; version: string | null }> {
    const db = await this.ensureLoaded();
    const current = db.kv[input.key];
    const currentVersion = current?.version ?? null;
    if (currentVersion !== input.expectedVersion) {
      return { applied: false, version: currentVersion };
    }
    db.sequence += 1;
    const nextVersion = String(db.sequence);
    if (input.valueBase64 === null) {
      delete db.kv[input.key];
      await this.persist();
      return { applied: true, version: null };
    }
    db.kv[input.key] = { version: nextVersion, valueBase64: input.valueBase64 };
    await this.persist();
    return { applied: true, version: nextVersion };
  }

  async reserveWorkspace(
    workspaceId: string,
    attemptId: string,
  ): Promise<LibraryReservation> {
    const db = await this.ensureLoaded();
    let entry = db.reservations[workspaceId];
    if (entry && entry.attemptId !== attemptId) {
      throw new Error("Workspace already reserved by another attempt.");
    }
    if (!entry) {
      entry = { attemptId, token: randomUUID(), state: "reserved" };
      db.reservations[workspaceId] = entry;
      if (!db.streams[workspaceId]) {
        db.streams[workspaceId] = { checkpointBase64: null, updatesBase64: [] };
      }
      await this.persist();
    }
    return {
      libraryId: db.libraryId,
      workspaceId,
      attemptId,
      token: entry.token,
    };
  }

  async inspectReservation(
    reservation: LibraryReservation,
  ): Promise<LibraryReservationState> {
    const db = await this.ensureLoaded();
    const entry = db.reservations[reservation.workspaceId];
    if (!entry || entry.token !== reservation.token) {
      throw new Error("Foreign reservation");
    }
    return entry.state;
  }

  async transitionReservation(
    reservation: LibraryReservation,
    action: "restart" | "populated" | "published" | "release",
  ): Promise<void> {
    const db = await this.ensureLoaded();
    const entry = db.reservations[reservation.workspaceId];
    if (!entry || entry.token !== reservation.token) {
      throw new Error("Foreign reservation");
    }
    if (action === "restart") {
      db.streams[reservation.workspaceId] = {
        checkpointBase64: null,
        updatesBase64: [],
      };
      entry.state = "reserved";
    } else if (action === "populated") {
      entry.state = "populated";
    } else if (action === "published") {
      entry.state = "published";
    } else if (action === "release") {
      delete db.reservations[reservation.workspaceId];
      delete db.streams[reservation.workspaceId];
    }
    await this.persist();
  }
}
