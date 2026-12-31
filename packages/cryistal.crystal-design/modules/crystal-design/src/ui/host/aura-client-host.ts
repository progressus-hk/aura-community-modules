/**
 * AuraClientHost — bridges Crystal's frontend runtime to Aura's Code Module
 * sandbox (`@aura/app-sdk` MessageChannel + `/api/*` + binary WebSocket).
 *
 * When built in full mode (`pnpm build:full` with `upstream/` initialized),
 * this adapter feeds Crystal's `ClientHost` (`localLibrary`, `files`,
 * `navigation`, `renderer: wasm`) with zero cloud dependencies, zero telemetry,
 * and durable Space-scoped persistence in Aura's App Host.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type {
  AgHubMountSummary,
  AgHubResourceSummary,
  AgHubSyncPreview,
  AgHubSyncResult,
  CanvasCommentThread,
  ConstraintLintFinding,
  CrystalDesignDocument,
  CrystalDesignSummary,
  DesignToken,
  SettledDesignDecisionInput,
  TokenDriftItem,
  WsClientMessage,
  WsServerMessage,
} from "../../shared/types";

export interface AuraSdkLike {
  ready?: () => Promise<{
    theme?: "light" | "dark";
    tokens?: Record<string, string>;
    params?: Record<string, unknown>;
  }>;
  ui?: {
    toast?: (input: string | { title: string; variant?: string }) => Promise<void>;
    showToast?: (input: string | { title: string; variant?: string }) => Promise<void>;
    onThemeChange?: (
      listener: (theme: "light" | "dark", tokens?: Record<string, string>) => void,
    ) => () => void;
    onCommand?: (
      listener: (event: { commandId: string; payload?: unknown }) => void,
    ) => () => void;
    onParamsChange?: (
      listener: (params: Record<string, unknown>) => void,
    ) => () => void;
  };
  backend?: {
    fetch: (path: string, init?: RequestInit) => Promise<Response>;
  };
}

export interface AgHubContextFeedResponse {
  available: boolean;
  mounts: AgHubMountSummary[];
  activeMount: AgHubMountSummary | null;
  resources: AgHubResourceSummary[];
  tokens: Array<DesignToken & { sourceUri: string }>;
  vfsEnhanced: boolean;
}

export class AuraCrystalBackendClient {
  constructor(private readonly sdk?: AuraSdkLike | null) {}

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const reqInit: RequestInit = {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
    };
    const res = this.sdk?.backend?.fetch
      ? await this.sdk.backend.fetch(path, reqInit)
      : await fetch(path, reqInit);
    const data = (await res.json().catch(() => ({}))) as T & {
      error?: string;
      message?: string;
    };
    if (!res.ok) {
      throw new Error(
        data.message || data.error || `Request ${path} failed (${res.status})`,
      );
    }
    return data;
  }

  async listDesigns(): Promise<CrystalDesignSummary[]> {
    const res = await this.requestJson<{ designs: CrystalDesignSummary[] }>(
      "/api/designs",
    );
    return res.designs;
  }

  async getDesign(designId: string): Promise<CrystalDesignDocument> {
    const res = await this.requestJson<{ design: CrystalDesignDocument }>(
      `/api/designs/${encodeURIComponent(designId)}`,
    );
    return res.design;
  }

  async createDesign(input: {
    title: string;
    crystalSource?: string;
  }): Promise<CrystalDesignDocument> {
    const res = await this.requestJson<{ design: CrystalDesignDocument }>(
      "/api/designs",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return res.design;
  }

  async saveDesignSource(
    designId: string,
    crystalSource: string,
    title?: string,
  ): Promise<CrystalDesignDocument> {
    const res = await this.requestJson<{ design: CrystalDesignDocument }>(
      `/api/designs/${encodeURIComponent(designId)}`,
      {
        method: "PUT",
        body: JSON.stringify({ crystalSource, title }),
      },
    );
    return res.design;
  }

  async createComment(
    designId: string,
    input: { body: string; pageId?: string; nodeId?: string },
  ): Promise<{ thread: CanvasCommentThread; design: CrystalDesignDocument }> {
    return this.requestJson(
      `/api/designs/${encodeURIComponent(designId)}/comments`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  }

  async resolveComment(
    designId: string,
    threadId: string,
    resolve: boolean,
  ): Promise<{ thread: CanvasCommentThread }> {
    return this.requestJson(
      `/api/designs/${encodeURIComponent(designId)}/comments/${encodeURIComponent(threadId)}/${
        resolve ? "resolve" : "reopen"
      }`,
      { method: "POST" },
    );
  }

  async getAghubFeed(options?: {
    contextId?: string;
    query?: string;
  }): Promise<AgHubContextFeedResponse> {
    const params = new URLSearchParams();
    if (options?.contextId) params.set("contextId", options.contextId);
    if (options?.query) params.set("q", options.query);
    const qs = params.toString();
    return this.requestJson<AgHubContextFeedResponse>(
      `/api/aghub/feed${qs ? `?${qs}` : ""}`,
    );
  }

  async lintDesign(
    designId: string,
    contextId?: string,
  ): Promise<{
    designId: string;
    findings: ConstraintLintFinding[];
    drift: TokenDriftItem[];
  }> {
    const qs = contextId ? `?contextId=${encodeURIComponent(contextId)}` : "";
    return this.requestJson(
      `/api/designs/${encodeURIComponent(designId)}/lint${qs}`,
    );
  }

  async pullTokensFromAghub(
    designId: string,
    contextId?: string,
  ): Promise<{ imported: number; tokens: DesignToken[] }> {
    return this.requestJson(
      `/api/designs/${encodeURIComponent(designId)}/pull-tokens`,
      {
        method: "POST",
        body: JSON.stringify({ contextId }),
      },
    );
  }

  async previewAghubSync(
    designId: string,
    input: {
      contextId?: string;
      subjectSlug?: string;
      settledDecision?: SettledDesignDecisionInput;
      includeOpenComments?: boolean;
    },
  ): Promise<AgHubSyncPreview> {
    const res = await this.requestJson<{ preview: AgHubSyncPreview }>(
      `/api/designs/${encodeURIComponent(designId)}/sync-aghub`,
      {
        method: "POST",
        body: JSON.stringify({ ...input, mode: "preview" }),
      },
    );
    return res.preview;
  }

  async commitAghubSync(
    designId: string,
    input: {
      contextId?: string;
      mode?: "changeset" | "proposal";
      subjectSlug?: string;
      settledDecision?: SettledDesignDecisionInput;
      includeOpenComments?: boolean;
    },
  ): Promise<AgHubSyncResult & { design: CrystalDesignDocument }> {
    return this.requestJson(
      `/api/designs/${encodeURIComponent(designId)}/sync-aghub`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  }

  /**
   * Open a live WebSocket subscription to the Space App Host `DocumentHub`
   * so agent edits (`crystal_patch_design`) reflect immediately on the canvas.
   */
  connectLiveSync(
    designId: string,
    onMessage: (msg: WsServerMessage) => void,
  ): {
    send: (msg: WsClientMessage) => void;
    close: () => void;
  } {
    if (typeof window === "undefined" || typeof WebSocket === "undefined") {
      return { send: () => {}, close: () => {} };
    }
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/ws/doc/${encodeURIComponent(designId)}`;
    const ws = new WebSocket(wsUrl);

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        onMessage(JSON.parse(event.data) as WsServerMessage);
      } catch {
        // Ignore malformed server frames.
      }
    });

    return {
      send: (msg) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      },
      close: () => {
        ws.close();
      },
    };
  }
}

export function applyAuraThemeToDocument(
  theme: "light" | "dark",
  tokens?: Record<string, string>,
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  if (tokens) {
    for (const [key, value] of Object.entries(tokens)) {
      if (key.startsWith("--") && typeof value === "string") {
        root.style.setProperty(key, value);
      }
    }
  }
}
