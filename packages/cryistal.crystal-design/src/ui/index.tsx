/**
 * Root Aura Code Module UI entrypoint for Crystal Design (lightweight shell).
 *
 * - Statically imports the `@aura/app-sdk` singleton (`aura`) so its
 *   `window` `"message"` listener is active before `iframe.onload` fires
 * - Syncs Aura light/dark theme tokens, `composerInset`, commands, and tab params
 * - Connects authenticated live WebSocket sync (`/api/ws/doc/:designId`) to the
 *   Space App Host `DocumentHub`
 * - Renders the Space `.crystal` design switcher, Crystal source & review surface,
 *   and collapsible AgHub Context Rail
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { aura } from "@aura/app-sdk";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  CrystalDesignDocument,
  CrystalDesignSummary,
} from "../shared/types";
import "./aura-theme.css";
import { AgHubContextRail } from "./components/AgHubContextRail";
import {
  applyAuraThemeToDocument,
  AuraCrystalBackendClient,
  type AuraSdkLike,
  type AuraToastInputLike,
} from "./host/aura-client-host";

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

export function CrystalAuraApp({ sdk }: { sdk?: AuraSdkLike | null }) {
  const client = useMemo(() => new AuraCrystalBackendClient(sdk), [sdk]);
  const [designs, setDesigns] = useState<CrystalDesignSummary[]>([]);
  const [activeDoc, setActiveDoc] = useState<CrystalDesignDocument | null>(
    null,
  );
  const [draftSource, setDraftSource] = useState("");
  const [showContextRail, setShowContextRail] = useState(true);
  const [composerInset, setComposerInset] = useState(0);
  const [newComment, setNewComment] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeDocIdRef = useRef<string | null>(null);
  const designCountRef = useRef(0);
  activeDocIdRef.current = activeDoc?.id ?? null;
  designCountRef.current = designs.length;

  const notify = useCallback(
    (
      message: string,
      variant: AuraToastInputLike["variant"] = "default",
    ) => {
      setStatusMessage(message);
      const toastFn = sdk?.ui?.showToast ?? sdk?.ui?.toast;
      void toastFn?.({ title: message, variant }).catch(() => undefined);
    },
    [sdk],
  );

  const loadDesign = useCallback(
    async (designId: string) => {
      try {
        setErrorMessage(null);
        const doc = await client.getDesign(designId);
        setActiveDoc(doc);
        setDraftSource(doc.crystalSource);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMessage(msg);
      }
    },
    [client],
  );

  const refreshList = useCallback(async () => {
    try {
      setErrorMessage(null);
      const list = await client.listDesigns();
      setDesigns(list);
      if (!activeDocIdRef.current && list[0]) {
        await loadDesign(list[0].id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMessage(msg);
    }
  }, [client, loadDesign]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  const createDesignFlow = useCallback(
    async (usePrompt: boolean) => {
      const defaultTitle = `Untitled Design ${designCountRef.current + 1}`;
      let title = defaultTitle;
      if (usePrompt && sdk?.ui?.prompt) {
        const prompted = await sdk.ui
          .prompt({
            title: "New Crystal Design",
            label: "Design title",
            defaultValue: defaultTitle,
            required: true,
            confirmLabel: "Create",
          })
          .catch(() => defaultTitle);
        if (prompted === null) return;
        title = prompted.trim() || defaultTitle;
      }
      try {
        setErrorMessage(null);
        const created = await client.createDesign({ title });
        setActiveDoc(created);
        setDraftSource(created.crystalSource);
        notify(`Created "${created.title}".`, "success");
        await refreshList();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMessage(msg);
        notify(msg, "error");
      }
    },
    [client, notify, refreshList, sdk],
  );

  // Sync Aura theme, composerInset, command palette actions, and Artifact Panel tab params.
  useEffect(() => {
    if (!sdk) return;
    let mounted = true;

    void sdk.ready?.().then((init) => {
      if (!mounted || !init) return;
      if (init.theme) {
        applyAuraThemeToDocument(init.theme, init.tokens);
      }
      if (typeof init.composerInset === "number" && init.composerInset >= 0) {
        setComposerInset(init.composerInset);
      }
      if (init.viewId === "preview") {
        setShowContextRail(false);
      }
      const requestedDesign = init.params?.designId;
      if (typeof requestedDesign === "string" && requestedDesign.trim()) {
        void loadDesign(requestedDesign.trim());
      }
    }).catch(() => undefined);

    const disposeTheme = sdk.ui?.onThemeChange?.((theme, tokens) => {
      applyAuraThemeToDocument(theme, tokens);
    });

    const disposeCmd = sdk.ui?.onCommand?.((event) => {
      if (event.commandId === "crystal.newDesign") {
        void createDesignFlow(true);
      }
    });

    const disposeParams = sdk.ui?.onParamsChange?.((params) => {
      if (typeof params.designId === "string" && params.designId.trim()) {
        void loadDesign(params.designId.trim());
      }
    });

    return () => {
      mounted = false;
      disposeTheme?.();
      disposeCmd?.();
      disposeParams?.();
    };
  }, [createDesignFlow, loadDesign, sdk]);

  // Subscribe to live WebSocket updates from Aura App Host (agent edits reflect immediately).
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
          setDraftSource(msg.crystalSource);
          notify(`Canvas updated by ${msg.origin} (v${msg.version}).`);
        }
      }
    });
    return () => conn.close();
  }, [activeDesignId, client, notify]);

  const handleSaveSource = async () => {
    if (!activeDoc) return;
    try {
      setErrorMessage(null);
      const updated = await client.saveDesignSource(activeDoc.id, draftSource);
      setActiveDoc(updated);
      notify(
        `Saved ${updated.filePath ?? updated.title} (v${updated.version}).`,
        "success",
      );
      await refreshList();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMessage(msg);
      notify(msg, "error");
    }
  };

  const handleAddComment = async () => {
    if (!activeDoc || !newComment.trim()) return;
    try {
      setErrorMessage(null);
      const { design } = await client.createComment(activeDoc.id, {
        body: newComment.trim(),
      });
      setActiveDoc(design);
      setNewComment("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMessage(msg);
      notify(msg, "error");
    }
  };

  const handleToggleComment = async (
    threadId: string,
    currentlyOpen: boolean,
  ) => {
    if (!activeDoc) return;
    try {
      setErrorMessage(null);
      await client.resolveComment(activeDoc.id, threadId, currentlyOpen);
      await loadDesign(activeDoc.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMessage(msg);
      notify(msg, "error");
    }
  };

  const scrollBottomPad = Math.max(16, composerInset + 16);

  const shellStyle: React.CSSProperties = {
    display: "flex",
    flexDirection: "column",
    height: "100vh",
    width: "100vw",
    background: "var(--bg)",
    color: "var(--foreground)",
    overflow: "hidden",
  };

  return (
    <div className="aura-crystal-shell" style={shellStyle}>
      {/* Compact Native Workbench Top Bar */}
      <header
        style={{
          height: "40px",
          padding: "0 12px",
          borderBottom: "1px solid var(--border)",
          background: "var(--app-shell-bg)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <span style={{ fontSize: "13px", fontWeight: 600 }}>
            Crystal Design
          </span>
          {activeDoc && (
            <span
              style={{
                fontSize: "11px",
                color: "var(--foreground-muted)",
                fontFamily: "var(--font-mono)",
              }}
            >
              {activeDoc.filePath ?? activeDoc.id} · v{activeDoc.version}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {statusMessage && (
            <span style={{ fontSize: "11px", color: "var(--foreground-muted)" }}>
              {statusMessage}
            </span>
          )}
          <button
            type="button"
            onClick={() => void createDesignFlow(true)}
            style={{
              height: "28px",
              padding: "0 10px",
              fontSize: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border)",
              background: "var(--surface)",
              color: "var(--foreground)",
              cursor: "pointer",
            }}
          >
            New Design
          </button>
          <button
            type="button"
            onClick={() => setShowContextRail((v) => !v)}
            style={{
              height: "28px",
              padding: "0 10px",
              fontSize: "12px",
              borderRadius: "6px",
              border: "1px solid var(--border)",
              background: showContextRail
                ? "var(--app-menu-selected-bg)"
                : "var(--surface)",
              color: "var(--foreground)",
              cursor: "pointer",
            }}
          >
            AgHub Context
          </button>
        </div>
      </header>

      {/* Main 3-Pane Workbench */}
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        {/* Left Rail: Space `.crystal` Design Switcher */}
        <nav
          aria-label="Space Designs"
          style={{
            width: "220px",
            flexShrink: 0,
            borderRight: "1px solid var(--border)",
            background: "var(--app-shell-bg)",
            padding: "8px",
            paddingBottom: scrollBottomPad,
            overflowY: "auto",
          }}
        >
          <div
            style={{
              fontSize: "11px",
              fontWeight: 500,
              color: "var(--foreground-muted)",
              padding: "4px 6px",
            }}
          >
            Space Designs ({designs.length})
          </div>
          {designs.map((item) => {
            const active = activeDoc?.id === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => void loadDesign(item.id)}
                style={{
                  display: "flex",
                  width: "100%",
                  alignItems: "center",
                  justifyContent: "space-between",
                  height: "28px",
                  padding: "0 8px",
                  marginTop: "2px",
                  borderRadius: "6px",
                  border: "none",
                  background: active
                    ? "var(--app-menu-selected-bg)"
                    : "transparent",
                  color: "var(--foreground)",
                  fontSize: "13px",
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {item.title}
                </span>
                <span
                  style={{ fontSize: "11px", color: "var(--foreground-muted)" }}
                >
                  {item.pages.length}p
                </span>
              </button>
            );
          })}
        </nav>

        {/* Center: Crystal Canvas / `.crystal` Source & Review Surface */}
        <main
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            minWidth: 0,
            padding: "16px",
            paddingBottom: scrollBottomPad,
            gap: "12px",
            overflowY: "auto",
          }}
        >
          {errorMessage && (
            <div
              role="alert"
              style={{
                padding: "8px 10px",
                fontSize: "12px",
                borderRadius: "6px",
                border: "1px solid var(--aura-warn-border, var(--border))",
                background: "var(--aura-warn-surface, var(--surface))",
                color: "var(--aura-warn-text, var(--foreground))",
              }}
            >
              {errorMessage}
            </div>
          )}

          {!activeDoc ? (
            <div
              style={{
                margin: "auto",
                textAlign: "center",
                maxWidth: "380px",
              }}
            >
              <div style={{ fontSize: "16px", fontWeight: 600 }}>
                No Crystal designs in this Space yet
              </div>
              <p style={{ fontSize: "13px", color: "var(--foreground-muted)" }}>
                Create a new <code>.crystal</code> design or ask Aura&apos;s
                agent to generate one grounded in your Space&apos;s AgHub
                Context.
              </p>
              <button
                type="button"
                onClick={() => void createDesignFlow(true)}
                style={{
                  height: "32px",
                  padding: "0 14px",
                  fontSize: "13px",
                  fontWeight: 500,
                  borderRadius: "6px",
                  border: "1px solid var(--primary)",
                  background: "var(--primary)",
                  color: "var(--primary-foreground)",
                  cursor: "pointer",
                }}
              >
                Create First Design
              </button>
            </div>
          ) : (
            <>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <div style={{ fontSize: "14px", fontWeight: 600 }}>
                  {activeDoc.title}
                </div>
                <button
                  type="button"
                  onClick={() => void handleSaveSource()}
                  style={{
                    height: "28px",
                    padding: "0 12px",
                    fontSize: "12px",
                    fontWeight: 500,
                    borderRadius: "6px",
                    border: "1px solid var(--primary)",
                    background: "var(--primary)",
                    color: "var(--primary-foreground)",
                    cursor: "pointer",
                  }}
                >
                  Save .crystal
                </button>
              </div>

              <textarea
                aria-label="Crystal source editor"
                value={draftSource}
                onChange={(e) => setDraftSource(e.target.value)}
                rows={16}
                style={{
                  width: "100%",
                  fontFamily: "var(--font-mono)",
                  fontSize: "12px",
                  lineHeight: 1.5,
                  padding: "12px",
                  borderRadius: "8px",
                  border: "1px solid var(--border)",
                  background: "var(--surface)",
                  color: "var(--foreground)",
                  boxSizing: "border-box",
                  resize: "vertical",
                }}
              />

              {/* Canvas Review Comments -> AgHub Open Questions */}
              <section>
                <div
                  style={{
                    fontSize: "12px",
                    fontWeight: 600,
                    marginBottom: "8px",
                  }}
                >
                  Canvas Review Threads ({activeDoc.comments.length})
                </div>
                <div
                  style={{ display: "flex", gap: "8px", marginBottom: "8px" }}
                >
                  <input
                    type="text"
                    placeholder="Add a design review question (syncs to AgHub open_question)..."
                    value={newComment}
                    onChange={(e) => setNewComment(e.target.value)}
                    style={{
                      flex: 1,
                      height: "30px",
                      padding: "0 10px",
                      fontSize: "12px",
                      borderRadius: "6px",
                      border: "1px solid var(--border)",
                      background: "var(--surface)",
                      color: "var(--foreground)",
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddComment()}
                    style={{
                      height: "30px",
                      padding: "0 12px",
                      fontSize: "12px",
                      borderRadius: "6px",
                      border: "1px solid var(--border)",
                      background: "var(--surface)",
                      color: "var(--foreground)",
                      cursor: "pointer",
                    }}
                  >
                    Pin Comment
                  </button>
                </div>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  {activeDoc.comments.map((thread) => (
                    <div
                      key={thread.id}
                      style={{
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: "1px solid var(--border)",
                        background: "var(--surface)",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "8px",
                        fontSize: "12px",
                      }}
                    >
                      <div>
                        <span
                          style={{
                            fontWeight: 500,
                            textDecoration:
                              thread.status === "resolved"
                                ? "line-through"
                                : "none",
                          }}
                        >
                          {thread.messages[0]?.body}
                        </span>
                        {thread.aghubQuestionUri && (
                          <div
                            style={{
                              fontSize: "11px",
                              color: "var(--foreground-muted)",
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            {thread.aghubQuestionUri}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleToggleComment(
                            thread.id,
                            thread.status === "open",
                          )
                        }
                        style={{
                          height: "24px",
                          padding: "0 8px",
                          fontSize: "11px",
                          borderRadius: "4px",
                          border: "1px solid var(--border)",
                          background: "var(--app-control-bg)",
                          color: "var(--foreground)",
                          cursor: "pointer",
                        }}
                      >
                        {thread.status === "open" ? "Resolve" : "Reopen"}
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}
        </main>

        {/* Right Rail: AgHub Context Integration */}
        {showContextRail && (
          <AgHubContextRail
            client={client}
            design={activeDoc}
            composerInset={composerInset}
            onDesignUpdated={(doc) => {
              setActiveDoc(doc);
              setDraftSource(doc.crystalSource);
            }}
            onToast={(msg) => notify(msg)}
          />
        )}
      </div>
    </div>
  );
}

if (typeof document !== "undefined") {
  stripOneTimeSessionParam();
  const rootEl = document.getElementById("root");
  if (rootEl) {
    createRoot(rootEl).render(<CrystalAuraApp sdk={aura} />);
  }
}
