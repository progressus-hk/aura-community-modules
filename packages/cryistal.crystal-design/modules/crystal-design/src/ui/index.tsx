/**
 * Root Aura Code Module UI entrypoint for Crystal Design.
 *
 * - Handshakes with Aura's `@aura/app-sdk` over MessageChannel
 * - Applies Aura's light/dark theme tokens onto `aura-theme.css`
 * - Connects live WebSocket sync to the Space App Host `DocumentHub`
 * - Renders the Space `.crystal` design switcher, Crystal canvas surface, and
 *   collapsible AgHub Context Rail
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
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
} from "./host/aura-client-host";

declare global {
  interface Window {
    aura?: AuraSdkLike;
  }
}

export function CrystalAuraApp({ sdk }: { sdk?: AuraSdkLike | null }) {
  const client = useMemo(() => new AuraCrystalBackendClient(sdk), [sdk]);
  const [designs, setDesigns] = useState<CrystalDesignSummary[]>([]);
  const [activeDoc, setActiveDoc] = useState<CrystalDesignDocument | null>(null);
  const [draftSource, setDraftSource] = useState("");
  const [showContextRail, setShowContextRail] = useState(true);
  const [newComment, setNewComment] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const notify = useCallback(
    (message: string) => {
      setStatusMessage(message);
      void sdk?.ui?.showToast?.(message);
    },
    [sdk],
  );

  const loadDesign = useCallback(
    async (designId: string) => {
      const doc = await client.getDesign(designId);
      setActiveDoc(doc);
      setDraftSource(doc.crystalSource);
    },
    [client],
  );

  const refreshList = useCallback(async () => {
    const list = await client.listDesigns();
    setDesigns(list);
    if (!activeDoc && list[0]) {
      await loadDesign(list[0].id);
    }
  }, [activeDoc, client, loadDesign]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  // Sync Aura theme, command palette actions, and Artifact Panel tab params.
  useEffect(() => {
    if (!sdk) return;
    let disposeTheme: (() => void) | undefined;
    let disposeCmd: (() => void) | undefined;
    let disposeParams: (() => void) | undefined;

    void sdk.ready?.().then((init) => {
      if (init?.theme) {
        applyAuraThemeToDocument(init.theme, init.tokens);
      }
      const requestedDesign = init?.params?.designId;
      if (typeof requestedDesign === "string" && requestedDesign.trim()) {
        void loadDesign(requestedDesign.trim());
      }
    });

    disposeTheme = sdk.ui?.onThemeChange?.((theme, tokens) => {
      applyAuraThemeToDocument(theme, tokens);
    });

    disposeCmd = sdk.ui?.onCommand?.((event) => {
      if (event.commandId === "crystal.newDesign") {
        void client
          .createDesign({ title: `Design ${designs.length + 1}` })
          .then((created) => {
            setActiveDoc(created);
            setDraftSource(created.crystalSource);
            return refreshList();
          });
      }
    });

    disposeParams = sdk.ui?.onParamsChange?.((params) => {
      if (typeof params.designId === "string" && params.designId.trim()) {
        void loadDesign(params.designId.trim());
      }
    });

    return () => {
      disposeTheme?.();
      disposeCmd?.();
      disposeParams?.();
    };
  }, [client, designs.length, loadDesign, refreshList, sdk]);

  // Subscribe to live WebSocket updates from Aura App Host (agent edits reflect immediately).
  useEffect(() => {
    if (!activeDoc) return;
    const conn = client.connectLiveSync(activeDoc.id, (msg) => {
      if (msg.type === "design_updated" && msg.designId === activeDoc.id) {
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
  }, [activeDoc?.id, client, notify]);

  const handleCreateDesign = async () => {
    const created = await client.createDesign({
      title: `Untitled Design ${designs.length + 1}`,
    });
    setActiveDoc(created);
    setDraftSource(created.crystalSource);
    await refreshList();
  };

  const handleSaveSource = async () => {
    if (!activeDoc) return;
    const updated = await client.saveDesignSource(activeDoc.id, draftSource);
    setActiveDoc(updated);
    notify(`Saved ${updated.filePath ?? updated.title} (v${updated.version}).`);
    await refreshList();
  };

  const handleAddComment = async () => {
    if (!activeDoc || !newComment.trim()) return;
    const { design } = await client.createComment(activeDoc.id, {
      body: newComment.trim(),
    });
    setActiveDoc(design);
    setNewComment("");
  };

  const handleToggleComment = async (threadId: string, currentlyOpen: boolean) => {
    if (!activeDoc) return;
    await client.resolveComment(activeDoc.id, threadId, currentlyOpen);
    await loadDesign(activeDoc.id);
  };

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
            onClick={() => void handleCreateDesign()}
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
            gap: "12px",
            overflowY: "auto",
          }}
        >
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
                onClick={() => void handleCreateDesign()}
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
                <div style={{ display: "flex", gap: "8px", marginBottom: "8px" }}>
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
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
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
            onDesignUpdated={(doc) => {
              setActiveDoc(doc);
              setDraftSource(doc.crystalSource);
            }}
            onToast={notify}
          />
        )}
      </div>
    </div>
  );
}

async function mount() {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  let sdk: AuraSdkLike | null = window.aura ?? null;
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
  createRoot(rootEl).render(<CrystalAuraApp sdk={sdk} />);
}

if (typeof document !== "undefined") {
  void mount();
}
