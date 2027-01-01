/**
 * AgHub Context Rail — native Aura-styled side rail inside Crystal Design.
 *
 * Surfaces the Space's mounted AgHub Contexts, active Constraints & Decisions,
 * Design Token drift checks, and a governed "Sync to AgHub" review flow
 * (Changeset on `rw` mounts, Proposal on `ro` mounts).
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type React from "react";
import { useCallback, useEffect, useState } from "react";
import type {
  AgHubSyncPreview,
  ConstraintLintFinding,
  CrystalDesignDocument,
  TokenDriftItem,
} from "../../shared/types";
import type {
  AgHubContextFeedResponse,
  AuraCrystalBackendClient,
} from "../host/aura-client-host";

export interface AgHubContextRailProps {
  client: AuraCrystalBackendClient;
  design: CrystalDesignDocument | null;
  onDesignUpdated: (doc: CrystalDesignDocument) => void;
  onToast?: (message: string) => void;
  composerInset?: number;
}

const sectionLabelStyle: React.CSSProperties = {
  fontSize: "11px",
  fontWeight: 500,
  color: "var(--foreground-muted)",
  marginTop: "16px",
  marginBottom: "6px",
};

const chipStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  padding: "2px 6px",
  fontSize: "11px",
  fontWeight: 500,
  borderRadius: "4px",
  border: "1px solid var(--border)",
  background: "var(--app-control-bg)",
  color: "var(--foreground-secondary)",
};

const compactButtonStyle: React.CSSProperties = {
  height: "28px",
  padding: "0 10px",
  fontSize: "12px",
  fontWeight: 500,
  borderRadius: "6px",
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--foreground)",
  cursor: "pointer",
};

const primaryButtonStyle: React.CSSProperties = {
  ...compactButtonStyle,
  border: "1px solid var(--primary)",
  background: "var(--primary)",
  color: "var(--primary-foreground)",
};

export function AgHubContextRail({
  client,
  design,
  onDesignUpdated,
  onToast,
  composerInset = 0,
}: AgHubContextRailProps) {
  const [feed, setFeed] = useState<AgHubContextFeedResponse | null>(null);
  const [selectedContextId, setSelectedContextId] = useState<string>("");
  const [findings, setFindings] = useState<ConstraintLintFinding[]>([]);
  const [drift, setDrift] = useState<TokenDriftItem[]>([]);
  const [preview, setPreview] = useState<AgHubSyncPreview | null>(null);
  const [decisionTitle, setDecisionTitle] = useState("");
  const [decisionRationale, setDecisionRationale] = useState("");
  const [decisionAlternatives, setDecisionAlternatives] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const designId = design?.id ?? null;
  const designVersion = design?.version ?? null;

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const nextFeed = await client.getAghubFeed({
        contextId: selectedContextId || undefined,
      });
      setFeed(nextFeed);
      if (!selectedContextId && nextFeed.activeMount) {
        setSelectedContextId(nextFeed.activeMount.contextId);
      }
      if (designId) {
        const lint = await client.lintDesign(
          designId,
          selectedContextId || nextFeed.activeMount?.contextId,
        );
        setFindings(lint.findings);
        setDrift(lint.drift);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, designId, designVersion, selectedContextId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handlePullTokens = async () => {
    if (!design) return;
    setBusy("pull");
    setError(null);
    try {
      const res = await client.pullTokensFromAghub(
        design.id,
        selectedContextId || undefined,
      );
      const updated = await client.getDesign(design.id);
      onDesignUpdated(updated);
      onToast?.(`Imported ${res.imported} token(s) from AgHub.`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const buildDecisionInput = () => {
    if (!decisionTitle.trim() || !decisionRationale.trim()) return undefined;
    const alts = decisionAlternatives
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    return {
      title: decisionTitle.trim(),
      rationale: decisionRationale.trim(),
      ...(alts.length > 0 ? { alternatives: alts } : {}),
    };
  };

  const handlePreviewSync = async () => {
    if (!design) return;
    setBusy("preview");
    setError(null);
    try {
      const planned = await client.previewAghubSync(design.id, {
        contextId: selectedContextId || undefined,
        settledDecision: buildDecisionInput(),
        includeOpenComments: true,
      });
      setPreview(planned);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCommitSync = async (mode: "changeset" | "proposal") => {
    if (!design) return;
    setBusy("sync");
    setError(null);
    try {
      const res = await client.commitAghubSync(design.id, {
        contextId: selectedContextId || undefined,
        mode,
        settledDecision: buildDecisionInput(),
        includeOpenComments: true,
      });
      onDesignUpdated(res.design);
      setPreview(null);
      setDecisionTitle("");
      setDecisionRationale("");
      setDecisionAlternatives("");
      onToast?.(
        res.sync.mode === "changeset"
          ? `Synced ${res.operationsApplied} resource(s) to AgHub (${res.sync.contextTitle}).`
          : `Created ${res.proposalsCreated} AgHub proposal(s) for review.`,
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const constraints =
    feed?.resources.filter((r) => r.kind === "constraint") ?? [];
  const decisions = feed?.resources.filter((r) => r.kind === "decision") ?? [];
  const subjects = feed?.resources.filter((r) => r.kind === "subject") ?? [];

  return (
    <aside
      aria-label="AgHub Context Rail"
      style={{
        width: "300px",
        flexShrink: 0,
        borderLeft: "1px solid var(--border)",
        background: "var(--app-shell-bg)",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          padding: "10px 12px",
          borderBottom: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <div style={{ fontSize: "13px", fontWeight: 600 }}>AgHub Context</div>
        <button
          type="button"
          style={{ ...compactButtonStyle, height: "24px", padding: "0 8px" }}
          onClick={() => void refresh()}
        >
          Refresh
        </button>
      </div>

      <div
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "12px",
          paddingBottom: Math.max(16, composerInset + 16),
        }}
      >
        {error && (
          <div
            role="alert"
            style={{
              padding: "8px",
              marginBottom: "10px",
              fontSize: "12px",
              borderRadius: "6px",
              border: "1px solid var(--aura-warn-border, var(--border))",
              background: "var(--aura-warn-surface, var(--surface))",
              color: "var(--aura-warn-text, var(--foreground))",
            }}
          >
            {error}
          </div>
        )}

        {!feed?.available ? (
          <div style={{ fontSize: "12px", color: "var(--foreground-muted)" }}>
            AgHub capability unavailable. Approve <code>aghub</code> permission
            in Aura to sync design context.
          </div>
        ) : feed.mounts.length === 0 ? (
          <div style={{ fontSize: "12px", color: "var(--foreground-muted)" }}>
            No AgHub Context is mounted in this Space yet. Mount a Context in
            Aura&apos;s Context panel to enable bidirectional design sync.
          </div>
        ) : (
          <>
            <label
              style={{
                display: "block",
                fontSize: "11px",
                fontWeight: 500,
                color: "var(--foreground-muted)",
                marginBottom: "4px",
              }}
            >
              Mounted Context
              <select
                value={selectedContextId}
                onChange={(e) => setSelectedContextId(e.target.value)}
                style={{
                  display: "block",
                  width: "100%",
                  height: "28px",
                  marginTop: "4px",
                  padding: "0 8px",
                  fontSize: "12px",
                  borderRadius: "6px",
                  border: "1px solid var(--border)",
                  background: "var(--app-field-bg)",
                  color: "var(--foreground)",
                }}
              >
                {feed.mounts.map((m) => (
                  <option key={m.contextId} value={m.contextId}>
                    {m.context?.title ?? m.contextUri} ({m.mode})
                  </option>
                ))}
              </select>
            </label>

            <div
              style={{
                display: "flex",
                gap: "6px",
                marginTop: "10px",
                flexWrap: "wrap",
              }}
            >
              <button
                type="button"
                style={primaryButtonStyle}
                disabled={!design || busy !== null}
                onClick={() => void handlePreviewSync()}
              >
                {busy === "preview" ? "Planning..." : "Sync to AgHub"}
              </button>
              <button
                type="button"
                style={compactButtonStyle}
                disabled={!design || busy !== null || feed.tokens.length === 0}
                onClick={() => void handlePullTokens()}
              >
                {busy === "pull"
                  ? "Importing..."
                  : `Pull Tokens (${feed.tokens.length})`}
              </button>
            </div>

            {design?.aghubSync && (
              <div
                style={{
                  marginTop: "8px",
                  fontSize: "11px",
                  color: "var(--foreground-muted)",
                }}
              >
                Last synced ({design.aghubSync.mode}) to{" "}
                <strong>{design.aghubSync.contextTitle}</strong>
              </div>
            )}

            {/* Optional Settled Decision Capture */}
            <div style={sectionLabelStyle}>Record Settled UX Decision</div>
            <input
              type="text"
              placeholder="Decision title (optional)"
              value={decisionTitle}
              onChange={(e) => setDecisionTitle(e.target.value)}
              style={{
                width: "100%",
                height: "28px",
                padding: "0 8px",
                fontSize: "12px",
                borderRadius: "6px",
                border: "1px solid var(--border)",
                background: "var(--app-field-bg)",
                color: "var(--foreground)",
                boxSizing: "border-box",
              }}
            />
            <textarea
              rows={2}
              placeholder="Rationale (why this variation won)"
              value={decisionRationale}
              onChange={(e) => setDecisionRationale(e.target.value)}
              style={{
                width: "100%",
                marginTop: "6px",
                padding: "6px 8px",
                fontSize: "12px",
                borderRadius: "6px",
                border: "1px solid var(--border)",
                background: "var(--app-field-bg)",
                color: "var(--foreground)",
                resize: "vertical",
                boxSizing: "border-box",
              }}
            />
            <textarea
              rows={2}
              placeholder="Rejected canvas variations (one per line)"
              value={decisionAlternatives}
              onChange={(e) => setDecisionAlternatives(e.target.value)}
              style={{
                width: "100%",
                marginTop: "6px",
                padding: "6px 8px",
                fontSize: "12px",
                borderRadius: "6px",
                border: "1px solid var(--border)",
                background: "var(--app-field-bg)",
                color: "var(--foreground)",
                resize: "vertical",
                boxSizing: "border-box",
              }}
            />

            {/* Sync Preview Confirmation */}
            {preview && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px",
                  borderRadius: "8px",
                  border: "1px solid var(--border)",
                  background: "var(--surface)",
                }}
              >
                <div
                  style={{
                    fontSize: "12px",
                    fontWeight: 600,
                    marginBottom: "6px",
                  }}
                >
                  Planned AgHub Feed ({preview.plannedOperations.length})
                </div>
                <ul
                  style={{
                    margin: 0,
                    paddingLeft: "16px",
                    fontSize: "12px",
                    color: "var(--foreground-secondary)",
                  }}
                >
                  {preview.plannedOperations.map((op) => (
                    <li key={`${op.action}:${op.uri}`} style={{ marginBottom: "4px" }}>
                      <strong>{op.action}</strong> <code>{op.kind}</code>:{" "}
                      {op.title}
                    </li>
                  ))}
                </ul>
                <div style={{ display: "flex", gap: "6px", marginTop: "10px" }}>
                  <button
                    type="button"
                    style={primaryButtonStyle}
                    disabled={busy !== null}
                    onClick={() => void handleCommitSync(preview.effectiveMode)}
                  >
                    {busy === "sync"
                      ? "Syncing..."
                      : preview.effectiveMode === "changeset"
                        ? "Commit Changeset"
                        : "Submit Proposals"}
                  </button>
                  <button
                    type="button"
                    style={compactButtonStyle}
                    onClick={() => setPreview(null)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Lint & Token Drift */}
            {(findings.length > 0 || drift.length > 0) && (
              <>
                <div style={sectionLabelStyle}>
                  Constraint & Token Checks ({findings.length + drift.length})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  {findings.map((f) => (
                    <div
                      key={f.id}
                      style={{
                        padding: "6px 8px",
                        borderRadius: "6px",
                        border: "1px solid var(--border)",
                        background: "var(--surface)",
                        fontSize: "12px",
                      }}
                    >
                      <div style={{ fontWeight: 500 }}>{f.constraintTitle}</div>
                      <div style={{ color: "var(--foreground-muted)" }}>
                        {f.message}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {/* Active Constraints */}
            <div style={sectionLabelStyle}>
              Active Constraints ({constraints.length})
            </div>
            {constraints.length === 0 ? (
              <div style={{ fontSize: "12px", color: "var(--foreground-muted)" }}>
                No constraints recorded yet.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {constraints.map((c) => (
                  <div
                    key={c.uri}
                    style={{
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid var(--border)",
                      background: "var(--surface)",
                      fontSize: "12px",
                    }}
                  >
                    <div style={{ fontWeight: 500 }}>{c.title}</div>
                    {c.l0Abstract && (
                      <div
                        style={{
                          fontSize: "11px",
                          color: "var(--foreground-muted)",
                          marginTop: "2px",
                        }}
                      >
                        {c.l0Abstract}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Active Decisions */}
            <div style={sectionLabelStyle}>
              Decisions ({decisions.length}) & Subjects ({subjects.length})
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
              {[...decisions, ...subjects].slice(0, 12).map((item) => (
                <span key={item.uri} style={chipStyle} title={item.uri}>
                  {item.kind === "decision" ? "Decision" : "Subject"}: {item.title}
                </span>
              ))}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
