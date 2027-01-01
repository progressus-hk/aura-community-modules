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
import { createDetachedRenderCoreHost } from "../../../upstream/apps/web/src/host/detached-renderer/createDetachedRenderCoreHost.web";
import { downloadBlob } from "../../../upstream/apps/web/src/host/downloadBlob";
import { createImagePreparationWorker } from "../../../upstream/apps/web/src/host/image-preparation/imagePreparationClient";
import { loadRenderCore } from "../../../upstream/apps/web/src/host/loadRenderCore.web";
import type {
  AuraSdkLike,
  AuraSpaceFileFilterLike,
} from "../host/aura-client-host";

function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function parseRouteString(raw: string): {
  path: string;
  query: string;
  hash: string;
} {
  const hashIdx = raw.indexOf("#");
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : "";
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const queryIdx = withoutHash.indexOf("?");
  const query = queryIdx >= 0 ? withoutHash.slice(queryIdx) : "";
  const path = (queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash) || "/";
  return {
    path: path.startsWith("/") ? path : `/${path}`,
    query,
    hash,
  };
}

function createHashNavigation(): NavigationHost {
  const initialHash = window.location.hash.startsWith("#/")
    ? window.location.hash.slice(1)
    : "/";
  const historyStack: string[] = [initialHash];
  let index = 0;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const syncHash = (target: string) => {
    try {
      const nextHash = `#${target.startsWith("/") ? target : `/${target}`}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
      }
    } catch {
      // Sandboxed iframe origins may restrict replaceState; in-memory stack remains authoritative.
    }
  };

  return {
    currentPath: () => parseRouteString(historyStack[index] ?? "/").path,
    currentQuery: () => parseRouteString(historyStack[index] ?? "/").query,
    currentHash: () => parseRouteString(historyStack[index] ?? "/").hash,
    replace: (target) => {
      historyStack[index] = target || "/";
      syncHash(historyStack[index]!);
      notify();
    },
    push: (target) => {
      historyStack.splice(index + 1);
      historyStack.push(target || "/");
      index = historyStack.length - 1;
      syncHash(historyStack[index]!);
      notify();
    },
    back: () => {
      if (index > 0) {
        index -= 1;
        syncHash(historyStack[index]!);
        notify();
      }
    },
    forward: () => {
      if (index < historyStack.length - 1) {
        index += 1;
        syncHash(historyStack[index]!);
        notify();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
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
  const doFetch = (input: string, init?: RequestInit): Promise<Response> =>
    sdk?.backend?.fetch ? sdk.backend.fetch(input, init) : fetch(input, init);
  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await doFetch(path, {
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

export const AURA_LOCAL_USER_ID = "aura-space-designer";
export const AURA_DEFAULT_LIBRARY_ID = "aura-space-library";
const VALID_IDENTITY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function mapPickFilesFilters(
  filters: PickFilesRequest["filters"],
): AuraSpaceFileFilterLike[] | undefined {
  if (!filters || filters.length === 0) return undefined;
  return filters.map((filter) => ({
    ...(filter.label ? { label: filter.label } : {}),
    ...(filter.extensions.length > 0 ? { extensions: [...filter.extensions] } : {}),
    ...(filter.mediaTypes && filter.mediaTypes.length > 0
      ? { mediaTypes: [...filter.mediaTypes] }
      : {}),
  }));
}

function buildPickerTitle(request: PickFilesRequest): string {
  const firstLabel = request.filters?.[0]?.label?.trim();
  if (firstLabel) {
    return `Select ${firstLabel} from workspace`;
  }
  return request.selection === "multiple"
    ? "Select files from workspace"
    : "Select file from workspace";
}

export function createAuraPickFilesHandler(
  sdk: AuraSdkLike | null | undefined,
  doFetch: (input: string, init?: RequestInit) => Promise<Response>,
): (request: PickFilesRequest) => Promise<PickFilesResult> {
  return async (request: PickFilesRequest): Promise<PickFilesResult> => {
    if (request.kind === "directory" || request.kind === "file-or-directory") {
      return {
        status: "failed",
        code: "unavailable",
        retryable: false,
      };
    }

    const pickSpaceFiles = sdk?.ui?.pickSpaceFiles;
    if (typeof pickSpaceFiles !== "function") {
      return pickBrowserFiles(request);
    }

    let canStreamFromBackend = false;
    try {
      const healthRes = await doFetch("/api/health", { method: "GET" });
      if (healthRes.ok) {
        const health = (await healthRes.json().catch(() => null)) as {
          hasWorkspaceFolder?: unknown;
          hasReadBytes?: unknown;
        } | null;
        canStreamFromBackend =
          health?.hasWorkspaceFolder === true && health?.hasReadBytes === true;
      }
    } catch {
      canStreamFromBackend = false;
    }

    let result;
    try {
      result = await pickSpaceFiles({
        title: buildPickerTitle(request),
        description:
          "Choose a file from this Space workspace, or import from your computer into the workspace folder.",
        multiple: request.selection === "multiple",
        filters: mapPickFilesFilters(request.filters),
        allowExternalImport: true,
        confirmLabel: "Import",
        includeBytes: !canStreamFromBackend,
      });
    } catch {
      // Fallback to browser file input if the Aura host predates `ui.pickSpaceFiles`.
      return pickBrowserFiles(request);
    }

    if (!result.confirmed || result.files.length === 0) {
      return { status: "cancelled" };
    }

    const selected: PickedFile[] = result.files.map((picked) => ({
      name: picked.name,
      size: picked.size,
      mediaType: picked.mimeType || undefined,
      toFile: async () => {
        const fallbackType = picked.mimeType || "application/octet-stream";
        if (typeof picked.bytesBase64 === "string") {
          const bytes = base64ToUint8(picked.bytesBase64);
          return new File(
            [
              bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength,
              ) as ArrayBuffer,
            ],
            picked.name,
            { type: fallbackType },
          );
        }
        const res = await doFetch(
          `/api/workspace/file?path=${encodeURIComponent(picked.path)}`,
          { method: "GET" },
        );
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            text || `Failed to read workspace file "${picked.path}" (${res.status})`,
          );
        }
        const buf = await res.arrayBuffer();
        const headerType = res.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim();
        return new File([buf], picked.name, {
          type:
            headerType && headerType !== "application/octet-stream"
              ? headerType
              : fallbackType,
        });
      },
    }));

    const [first, ...rest] = selected;
    if (!first) {
      return { status: "cancelled" };
    }
    return { status: "selected", files: [first, ...rest] };
  };
}

export function createAuraCrystalClientHost(
  sdk?: AuraSdkLike | null,
): ClientHost {
  const doFetch = (input: string, init?: RequestInit): Promise<Response> =>
    sdk?.backend?.fetch ? sdk.backend.fetch(input, init) : fetch(input, init);
  return {
    localLibrary: createAuraLocalLibraryHost(sdk),
    localLibraryIdentity: {
      async read() {
        let libraryId = AURA_DEFAULT_LIBRARY_ID;
        try {
          const res = await doFetch("/api/library/open", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          });
          if (res.ok) {
            const json = (await res.json().catch(() => null)) as
              | { libraryId?: unknown }
              | null;
            if (
              typeof json?.libraryId === "string" &&
              VALID_IDENTITY_ID_RE.test(json.libraryId)
            ) {
              libraryId = json.libraryId;
            }
          }
        } catch {
          // Fall back to default Space library id.
        }
        return Object.freeze({
          version: 1 as const,
          accountId: AURA_LOCAL_USER_ID,
          libraryId,
          verifiedAt: 0,
        });
      },
      async remember() {},
      async forget() {},
    },
    navigation: createHashNavigation(),
    publicApplicationOrigin: () => null,
    files: {
      pickFiles: createAuraPickFilesHandler(sdk, doFetch),
      async save(data, filename, mimeType) {
        try {
          const bytes =
            data instanceof Blob
              ? new Uint8Array(await data.arrayBuffer())
              : data instanceof Uint8Array
                ? data
                : new TextEncoder().encode(String(data));
          const res = await doFetch("/api/exports/save", {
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
