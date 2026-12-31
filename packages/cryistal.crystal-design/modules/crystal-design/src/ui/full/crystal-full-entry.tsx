/**
 * Full Crystal Skia/WASM Editor + Aura Native Workbench Theme + AgHub Context Rail
 * entrypoint (compiled by `vite.full.config.ts` / `pnpm build:full`).
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import "@repo/product/styles.css";
import "../aura-theme.css";

import { ProductApp } from "@repo/product/ProductApp";
import { installClientHost } from "@repo/product/platform";
import { setIdGenerator } from "@repo/shared";
import { Toaster } from "@repo/ui-kit/feedback/Toaster";
import { StrictMode, useEffect, useMemo, useState } from "react";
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

function FullCrystalAuraShell({ sdk }: { sdk: AuraSdkLike | null }) {
  const client = useMemo(() => new AuraCrystalBackendClient(sdk), [sdk]);
  const composition = useMemo(() => createAuraProductComposition(), []);
  const [showRail, setShowRail] = useState(true);
  const [activeDoc, setActiveDoc] = useState<CrystalDesignDocument | null>(null);

  useEffect(() => {
    void client.listDesigns().then(async (list) => {
      if (list[0]) {
        setActiveDoc(await client.getDesign(list[0].id));
      } else {
        setActiveDoc(await client.createDesign({ title: "Space Canvas" }));
      }
    });
  }, [client]);

  useEffect(() => {
    if (!sdk) return;
    void sdk.ready?.().then((init) => {
      if (init?.theme) {
        applyAuraThemeToDocument(init.theme, init.tokens);
      }
    });
    return sdk.ui?.onThemeChange?.((theme, tokens) => {
      applyAuraThemeToDocument(theme, tokens);
    });
  }, [sdk]);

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
            bottom: "12px",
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
          onDesignUpdated={setActiveDoc}
          onToast={(msg) =>
            void (sdk?.ui?.toast?.(msg) ?? sdk?.ui?.showToast?.(msg))
          }
        />
      )}
      <Toaster />
    </div>
  );
}

function stripOneTimeSessionParam() {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("__aura_session")) {
      url.searchParams.delete("__aura_session");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    }
  } catch {
    // Ignore history restrictions in constrained iframe origins.
  }
}

async function bootstrap() {
  stripOneTimeSessionParam();

  let sdk: AuraSdkLike | null =
    (window as unknown as { aura?: AuraSdkLike }).aura ?? null;
  if (!sdk) {
    try {
      const mod = (await import("@aura/app-sdk")) as {
        connectAuraAppSdk?: () => Promise<AuraSdkLike>;
        createAuraClient?: () => AuraSdkLike;
      };
      if (typeof mod.createAuraClient === "function") {
        sdk = mod.createAuraClient();
        await sdk.ready?.().catch(() => undefined);
      } else if (typeof mod.connectAuraAppSdk === "function") {
        sdk = await mod.connectAuraAppSdk();
      }
    } catch {
      sdk = null;
    }
  }

  installClientHost(createAuraCrystalClientHost(sdk));

  const root = document.getElementById("root");
  if (!root) return;
  createRoot(root).render(
    <StrictMode>
      <FullCrystalAuraShell sdk={sdk} />
    </StrictMode>,
  );
}

void bootstrap();
