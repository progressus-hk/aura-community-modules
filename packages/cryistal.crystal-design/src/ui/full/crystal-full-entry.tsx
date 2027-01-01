/**
 * Full Crystal Skia/WASM Editor + Aura Native Workbench Theme + AgHub Context Rail
 * entrypoint (compiled by `vite.full.config.ts` / `pnpm build:full`).
 *
 * - Statically imports the `@aura/app-sdk` singleton (`aura`) so the `aura:init`
 *   MessagePort listener is registered before `iframe.onload` fires.
 * - Bridges `CrystalDocumentHub` `.crystal` designs (including agent edits via
 *   `crystal_patch_design`) directly into Crystal's live `WorkspaceCatalog` and
 *   Yjs `WorkspaceDoc` so layers appear immediately on the Skia/WASM canvas.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import "@repo/product/styles.css";
import "../aura-theme.css";

import { aura } from "@aura/app-sdk";
import { ProductApp } from "@repo/product/ProductApp";
import { installClientHost } from "@repo/product/platform";
import { setIdGenerator } from "@repo/shared";
import { Toaster } from "@repo/ui-kit/feedback/Toaster";
import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CrystalDesignDocument } from "../../shared/types";
import { AgHubContextRail } from "../components/AgHubContextRail";
import {
  applyAuraThemeToDocument,
  AuraCrystalBackendClient,
  type AuraSdkLike,
} from "../host/aura-client-host";
import {
  type AuraCrystalRuntimeHandle,
  createAuraProductComposition,
} from "./auraProductComposition";
import { createAuraCrystalClientHost } from "./createAuraCrystalClientHost";
import { syncCrystalDesignIntoWorkspace } from "./syncDesignToWorkspace";

setIdGenerator(() => crypto.randomUUID());

function stripOneTimeSessionParam(): void {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("__aura_session")) {
      url.searchParams.delete("__aura_session");
      window.history.replaceState(
        null,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    }
  } catch {
    // Ignore history restrictions in constrained iframe origins.
  }
}

function FullCrystalAuraShell({ sdk }: { sdk: AuraSdkLike }) {
  const client = useMemo(() => new AuraCrystalBackendClient(sdk), [sdk]);
  const [showRail, setShowRail] = useState(true);
  const [composerInset, setComposerInset] = useState(0);
  const [activeDoc, setActiveDoc] = useState<CrystalDesignDocument | null>(
    null,
  );
  const [runtimeHandle, setRuntimeHandle] =
    useState<AuraCrystalRuntimeHandle | null>(null);

  const runtimeRef = useRef<AuraCrystalRuntimeHandle | null>(null);
  const requestedDesignIdRef = useRef<string | null>(null);
  runtimeRef.current = runtimeHandle;

  const composition = useMemo(
    () =>
      createAuraProductComposition({
        onCatalogReady: (handle) => {
          runtimeRef.current = handle;
          setRuntimeHandle(handle);
        },
        onServicesDisposed: () => {
          runtimeRef.current = null;
          setRuntimeHandle(null);
        },
      }),
    [],
  );

  const notify = useCallback(
    (msg: string) => {
      const toastFn = sdk.ui?.showToast ?? sdk.ui?.toast;
      void toastFn?.(msg).catch(() => undefined);
    },
    [sdk],
  );

  const syncDocToCanvas = useCallback(
    async (
      doc: CrystalDesignDocument,
      options?: { force?: boolean; navigate?: boolean },
    ) => {
      const handle = runtimeRef.current;
      if (!handle) return;
      await syncCrystalDesignIntoWorkspace({
        ...handle,
        design: doc,
        sdk,
        force: options?.force,
        navigate: options?.navigate,
      }).catch(() => undefined);
    },
    [sdk],
  );

  const loadDesign = useCallback(
    async (designId: string, options?: { navigate?: boolean; force?: boolean }) => {
      try {
        const doc = await client.getDesign(designId);
        setActiveDoc(doc);
        await syncDocToCanvas(doc, options);
      } catch {
        // Keep current design if requested design cannot be loaded.
      }
    },
    [client, syncDocToCanvas],
  );

  // Sync all Space `.crystal` designs into Crystal's live WorkspaceCatalog once ready.
  useEffect(() => {
    if (!runtimeHandle) return;
    let active = true;
    void client
      .listDesigns()
      .then(async (list) => {
        if (!active) return;
        const docs: CrystalDesignDocument[] = [];
        for (const summary of list) {
          const doc = await client.getDesign(summary.id).catch(() => null);
          if (doc) docs.push(doc);
        }
        if (!active) return;

        if (docs.length === 0) {
          const created = await client.createDesign({ title: "Space Canvas" });
          if (!active) return;
          docs.push(created);
        }

        const requestedId = requestedDesignIdRef.current;
        const primaryDoc =
          (requestedId ? docs.find((d) => d.id === requestedId) : undefined) ??
          docs[0]!;

        setActiveDoc((prev) => prev ?? primaryDoc);

        for (const doc of docs) {
          if (!active) return;
          const isPrimary = doc.id === primaryDoc.id;
          const hasSubstantiveLayers = doc.pages.some((p) => p.nodeCount > 0);
          await syncCrystalDesignIntoWorkspace({
            ...runtimeHandle,
            design: doc,
            sdk,
            navigate: isPrimary && (Boolean(requestedId) || hasSubstantiveLayers),
          }).catch(() => undefined);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client, runtimeHandle, sdk]);

  useEffect(() => {
    let mounted = true;
    void sdk
      .ready?.()
      .then((init) => {
        if (!mounted || !init) return;
        if (init.theme) {
          applyAuraThemeToDocument(init.theme, init.tokens);
        }
        if (typeof init.composerInset === "number" && init.composerInset >= 0) {
          setComposerInset(init.composerInset);
        }
        if (init.viewId === "preview") {
          setShowRail(false);
        }
        const requestedDesign = init.params?.designId;
        if (typeof requestedDesign === "string" && requestedDesign.trim()) {
          requestedDesignIdRef.current = requestedDesign.trim();
          void loadDesign(requestedDesign.trim(), { navigate: true });
        }
      })
      .catch(() => undefined);

    const disposeTheme = sdk.ui?.onThemeChange?.((theme, tokens) => {
      applyAuraThemeToDocument(theme, tokens);
    });

    const disposeParams = sdk.ui?.onParamsChange?.((params) => {
      if (typeof params.designId === "string" && params.designId.trim()) {
        requestedDesignIdRef.current = params.designId.trim();
        void loadDesign(params.designId.trim(), { navigate: true });
      }
    });

    const disposeCmd = sdk.ui?.onCommand?.((event) => {
      if (event.commandId === "crystal.newDesign") {
        void (async () => {
          const prompted = sdk.ui?.prompt
            ? await sdk.ui
                .prompt({
                  title: "New Crystal Design",
                  label: "Design title",
                  defaultValue: "Untitled Design",
                  required: true,
                  confirmLabel: "Create",
                })
                .catch(() => "Untitled Design")
            : "Untitled Design";
          if (prompted === null) return;
          const created = await client.createDesign({
            title: prompted.trim() || "Untitled Design",
          });
          setActiveDoc(created);
          await syncDocToCanvas(created, { force: true, navigate: true });
          notify(`Created "${created.title}".`);
        })().catch(() => undefined);
      }
    });

    return () => {
      mounted = false;
      disposeTheme?.();
      disposeParams?.();
      disposeCmd?.();
    };
  }, [client, loadDesign, notify, sdk, syncDocToCanvas]);

  // Subscribe to Space-wide live WebSocket updates (`/api/ws/doc/*`) so any
  // agent `crystal_patch_design` call immediately updates the Skia/WASM canvas.
  useEffect(() => {
    const conn = client.connectLiveSync("*", (msg) => {
      if (msg.type !== "design_updated") return;
      void client
        .getDesign(msg.designId)
        .then(async (doc) => {
          setActiveDoc(doc);
          if (msg.origin !== "editor") {
            await syncDocToCanvas(doc, { force: true, navigate: true });
            notify(`Canvas updated by ${msg.origin} (v${msg.version}).`);
          }
        })
        .catch(() => undefined);
    });
    return () => conn.close();
  }, [client, notify, syncDocToCanvas]);

  const toggleBottomOffset = `${Math.max(12, composerInset + 12)}px`;

  return (
    <div
      className="aura-crystal-shell"
      style={{
        display: "flex",
        width: "100vw",
        height: "100vh",
        overflow: "hidden",
        background: "var(--bg)",
        color: "var(--foreground)",
      }}
    >
      <div style={{ flex: 1, minWidth: 0, position: "relative" }}>
        <ProductApp composition={composition} />
        <button
          type="button"
          onClick={() => setShowRail((v) => !v)}
          style={{
            position: "fixed",
            right: showRail ? "312px" : "12px",
            bottom: toggleBottomOffset,
            zIndex: 40,
            height: "28px",
            padding: "0 10px",
            fontSize: "12px",
            fontWeight: 500,
            borderRadius: "6px",
            border: "1px solid var(--border)",
            background: "var(--surface)",
            color: "var(--foreground)",
            cursor: "pointer",
          }}
        >
          {showRail ? "Hide AgHub" : "AgHub Context"}
        </button>
      </div>

      {showRail && (
        <AgHubContextRail
          client={client}
          design={activeDoc}
          composerInset={composerInset}
          onDesignUpdated={(doc) => {
            setActiveDoc(doc);
            void syncDocToCanvas(doc, { force: true });
          }}
          onToast={notify}
        />
      )}
      <Toaster />
    </div>
  );
}

stripOneTimeSessionParam();
installClientHost(createAuraCrystalClientHost(aura));

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <FullCrystalAuraShell sdk={aura} />
    </StrictMode>,
  );
}
