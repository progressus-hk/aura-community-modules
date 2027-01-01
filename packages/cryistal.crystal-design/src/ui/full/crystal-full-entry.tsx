/**
 * Full Crystal Skia/WASM Editor + Aura Native Workbench Theme + AgHub Context Rail
 * entrypoint (compiled by `vite.full.config.ts` / `pnpm build:full`).
 *
 * Statically imports the `@aura/app-sdk` singleton (`aura`) so the `aura:init`
 * MessagePort listener is registered before `iframe.onload` fires, ensuring
 * `aura.backend.fetch` always sends `X-Aura-App-Nonce` with zero handshake races.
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
import { StrictMode, useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CrystalDesignDocument } from "../../shared/types";
import { AgHubContextRail } from "../components/AgHubContextRail";
import {
  applyAuraThemeToDocument,
  AuraCrystalBackendClient,
  type AuraSdkLike,
} from "../host/aura-client-host";
import { createAuraProductComposition } from "./auraProductComposition";
import { createAuraCrystalClientHost } from "./createAuraCrystalClientHost";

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
  const composition = useMemo(() => createAuraProductComposition(), []);
  const [showRail, setShowRail] = useState(true);
  const [composerInset, setComposerInset] = useState(0);
  const [activeDoc, setActiveDoc] = useState<CrystalDesignDocument | null>(
    null,
  );

  const notify = useCallback(
    (msg: string) => {
      const toastFn = sdk.ui?.showToast ?? sdk.ui?.toast;
      void toastFn?.(msg).catch(() => undefined);
    },
    [sdk],
  );

  const loadDesign = useCallback(
    async (designId: string) => {
      try {
        const doc = await client.getDesign(designId);
        setActiveDoc(doc);
      } catch {
        // Keep current design if requested design cannot be loaded.
      }
    },
    [client],
  );

  useEffect(() => {
    let active = true;
    void client
      .listDesigns()
      .then(async (list) => {
        if (!active) return;
        if (list[0]) {
          const doc = await client.getDesign(list[0].id);
          if (active) setActiveDoc((prev) => prev ?? doc);
        } else {
          const created = await client.createDesign({ title: "Space Canvas" });
          if (active) setActiveDoc((prev) => prev ?? created);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client]);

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
          void loadDesign(requestedDesign.trim());
        }
      })
      .catch(() => undefined);

    const disposeTheme = sdk.ui?.onThemeChange?.((theme, tokens) => {
      applyAuraThemeToDocument(theme, tokens);
    });

    const disposeParams = sdk.ui?.onParamsChange?.((params) => {
      if (typeof params.designId === "string" && params.designId.trim()) {
        void loadDesign(params.designId.trim());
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
  }, [client, loadDesign, notify, sdk]);

  // Keep active design metadata/comments/tokens synchronized with live App Host updates.
  const activeDesignId = activeDoc?.id ?? null;
  useEffect(() => {
    if (!activeDesignId) return;
    const conn = client.connectLiveSync(activeDesignId, (msg) => {
      if (msg.type === "design_updated" && msg.designId === activeDesignId) {
        setActiveDoc((prev) =>
          prev
            ? {
                ...prev,
                version: msg.version,
                fingerprint: msg.fingerprint,
                crystalSource: msg.crystalSource,
                tokens: msg.tokens,
                comments: msg.comments,
              }
            : prev,
        );
        if (msg.origin !== "editor") {
          notify(`Design updated by ${msg.origin} (v${msg.version}).`);
        }
      }
    });
    return () => conn.close();
  }, [activeDesignId, client, notify]);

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
          onDesignUpdated={setActiveDoc}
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
