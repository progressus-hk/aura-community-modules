/**
 * Full Crystal `ClientHost` adapter for Aura Workspace (used by `build:full`).
 *
 * Reuses Crystal's WebGL2/Skia WASM renderer (`loadRenderCore.web.ts` +
 * off-thread image preparation worker + detached rasterizer) while replacing
 * Crystal's cloud/IndexedDB layer with Aura's durable App Host `/api/library/*`
 * journal and `@aura/app-sdk` sandbox bridge.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type {
  ClientHost,
  LocalLibraryHandle,
  LocalLibraryHost,
  NavigationHost,
  PickedFile,
  PickFilesRequest,
  PickFilesResult,
} from "@repo/product/platform";
import {
  createJournalWorkspaceStorage,
  createVersionedKeyedValueStore,
  type WorkspaceJournal,
} from "@repo/workspace/persistence";
import { createDetachedRenderCoreHost } from "../../../../../upstream/apps/web/src/host/detached-renderer/createDetachedRenderCoreHost.web";
import { downloadBlob } from "../../../../../upstream/apps/web/src/host/downloadBlob";
import { createImagePreparationWorker } from "../../../../../upstream/apps/web/src/host/image-preparation/imagePreparationClient";
import { loadRenderCore } from "../../../../../upstream/apps/web/src/host/loadRenderCore.web";
import type { AuraSdkLike } from "../host/aura-client-host";

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function createHashNavigation(): NavigationHost {
  return {
    currentPath: () => window.location.pathname,
    currentQuery: () => window.location.search,
    currentHash: () => window.location.hash,
    replace: (path) => window.history.replaceState(null, "", path),
    push: (path) => window.history.pushState(null, "", path),
    back: () => window.history.back(),
    forward: () => window.history.forward(),
    subscribe: (listener) => {
      window.addEventListener("popstate", listener);
      return () => window.removeEventListener("popstate", listener);
    },
  };
}

function pickBrowserFiles(request: PickFilesRequest): Promise<PickFilesResult> {
  if (request.kind === "directory" || request.kind === "file-or-directory") {
    return Promise.resolve({
      status: "failed",
      code: "unavailable",
      retryable: false,
    });
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.hidden = true;
    input.multiple = request.selection === "multiple";
    input.accept = (request.filters ?? [])
      .flatMap((f) => [
        ...f.extensions.map((ext) => `.${ext}`),
        ...(f.mediaTypes ?? []),
      ])
      .join(",");

    let settled = false;
    const finish = (res: PickFilesResult) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(res);
    };

    input.addEventListener("change", () => {
      const selected: PickedFile[] = Array.from(input.files ?? []).map(
        (file) => ({
          name: file.name,
          size: file.size,
          mediaType: file.type || undefined,
          toFile: async () => file,
        }),
      );
      const [first, ...rest] = selected;
      if (!first) {
        finish({ status: "cancelled" });
        return;
      }
      finish({ status: "selected", files: [first, ...rest] });
    });
    input.addEventListener("cancel", () => finish({ status: "cancelled" }));
    document.body.append(input);
    input.click();
  });
}

function createAuraLocalLibraryHost(sdk?: AuraSdkLike | null): LocalLibraryHost {
  const fetcher = sdk?.backend?.fetch ?? fetch;
  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetcher(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => ({}))) as T & {
      message?: string;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(json.message || json.error || `Library API ${path} failed`);
    }
    return json;
  };

  return {
    async verifyAccount() {
      // Offline Aura Space principal requires no cloud account verification.
    },
    async open(accountId: string, requestedLibraryId?: string): Promise<LocalLibraryHandle> {
      const { libraryId } = await api<{ libraryId: string }>("/api/library/open", {
        libraryId: requestedLibraryId,
      });

      const journal: WorkspaceJournal = {
        async load(streamId) {
          const data = await api<{
            verified: true;
            checkpointBase64: string | null;
            updatesBase64: string[];
            sequence: string;
          }>(`/api/library/streams/${encodeURIComponent(streamId)}`);
          return {
            verified: true,
            checkpoint: data.checkpointBase64
              ? base64ToUint8(data.checkpointBase64)
              : null,
            updates: data.updatesBase64.map(base64ToUint8),
            sequence: data.sequence,
          };
        },
        async append(input) {
          return api("/api/library/streams/append", {
            streamId: input.streamId,
            operationId: input.operationId,
            updateBase64: uint8ToBase64(input.update),
          });
        },
        async publishMigration(input) {
          return api("/api/library/streams/migration", {
            streamId: input.streamId,
            operationId: input.operationId,
            expectedSequence: input.expectedSequence,
            updateBase64: uint8ToBase64(input.update),
          });
        },
        async checkpoint(streamId, throughSequence, snapshot) {
          await api("/api/library/streams/checkpoint", {
            streamId,
            throughSequence,
            snapshotBase64: uint8ToBase64(snapshot),
          });
        },
        async resolveReceipt(operationId) {
          const res = await api<{ receipt: Awaited<ReturnType<WorkspaceJournal["resolveReceipt"]>> }>(
            `/api/library/receipts/${encodeURIComponent(operationId)}`,
          );
          return res.receipt;
        },
        async flush() {
          // Each App Host call persists synchronously to aura.state.
        },
      };

      const values = createVersionedKeyedValueStore({
        async getMany(keys) {
          const res = await api<{
            entries: Array<{ version: string | null; valueBase64: string | null }>;
          }>("/api/library/kv/get-many", { keys });
          return res.entries.map((entry) => ({
            version: entry.version,
            value:
              entry.valueBase64 === null
                ? undefined
                : base64ToUint8(entry.valueBase64),
          }));
        },
        async compareExchange(key, expectedVersion, value) {
          return api("/api/library/kv/cas", {
            key,
            expectedVersion,
            valueBase64: value === undefined ? null : uint8ToBase64(value),
          });
        },
      });

      const storage = createJournalWorkspaceStorage({
        libraryId,
        journal,
        reserve: (workspaceId, attemptId) =>
          api("/api/library/reservations/reserve", { workspaceId, attemptId }),
        inspect: async (reservation) => {
          const res = await api<{ state: "reserved" | "populated" | "published" }>(
            "/api/library/reservations/inspect",
            { reservation },
          );
          return res.state;
        },
        restartReserved: async (reservation) => {
          await api("/api/library/reservations/transition", {
            reservation,
            action: "restart",
          });
        },
        markPopulated: async (reservation) => {
          await api("/api/library/reservations/transition", {
            reservation,
            action: "populated",
          });
        },
        markPublished: async (reservation) => {
          await api("/api/library/reservations/transition", {
            reservation,
            action: "published",
          });
        },
        releaseOwned: async (reservation) => {
          await api("/api/library/reservations/transition", {
            reservation,
            action: "release",
          });
        },
      });

      return {
        libraryId,
        accountId,
        journal,
        storage,
        values,
        async assertCanOpenDocument() {
          return undefined;
        },
        async close() {},
        async reveal() {},
      };
    },
  };
}

export function createAuraCrystalClientHost(
  sdk?: AuraSdkLike | null,
): ClientHost {
  const fetcher = sdk?.backend?.fetch ?? fetch;
  return {
    localLibrary: createAuraLocalLibraryHost(sdk),
    navigation: createHashNavigation(),
    publicApplicationOrigin: () => null,
    files: {
      pickFiles: pickBrowserFiles,
      async save(data, filename, mimeType) {
        try {
          const bytes =
            data instanceof Blob
              ? new Uint8Array(await data.arrayBuffer())
              : data instanceof Uint8Array
                ? data
                : new TextEncoder().encode(String(data));
          const res = await fetcher("/api/exports/save", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              filename,
              mimeType,
              bytesBase64: uint8ToBase64(bytes),
            }),
          });
          if (res.ok) return "saved";
        } catch {
          // Fallback to browser download in folderless Spaces.
        }
        try {
          downloadBlob(data, filename, mimeType);
          return "saved";
        } catch {
          return "failed";
        }
      },
    },
    runtimeInfo: {
      platform: "web",
      build: "aura-code-module",
    },
    renderer: {
      kind: "wasm",
      load: (canvas, callbacks) =>
        loadRenderCore(canvas, callbacks, {
          imagePreparationWorker: createImagePreparationWorker,
        }),
    },
    detachedRenderer: createDetachedRenderCoreHost(),
    configureViewport: () => () => {},
    sessionCarrier: { kind: "cookie" },
  };
}
