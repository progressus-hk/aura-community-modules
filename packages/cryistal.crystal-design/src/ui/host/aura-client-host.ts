/**
 * AuraClientHost — bridges Crystal's frontend runtime to Aura's Code Module
 * sandbox (`@aura/app-sdk` MessageChannel + `/api/*` + authenticated WebSocket).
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

export interface AuraInitPayloadLike {
  type?: "aura:init";
  moduleId?: string;
  spaceId?: string;
  viewId?: string;
  sessionNonce?: string;
  theme?: "light" | "dark";
  composerInset?: number;
  tokens?: Record<string, string>;
  params?: Record<string, unknown>;
}

export interface AuraToastInputLike {
  title: string;
  description?: string;
  variant?: "default" | "success" | "warning" | "error";
}

export interface AuraPromptInputLike {
  title: string;
  description?: string;
  label?: string;
  defaultValue?: string;
  placeholder?: string;
  required?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
}

export interface AuraSpaceFileFilterLike {
  label?: string;
  extensions?: string[];
  mediaTypes?: string[];
}

export interface AuraPickSpaceFilesInputLike {
  title?: string;
  description?: string;
  multiple?: boolean;
  initialDir?: string;
  filters?: AuraSpaceFileFilterLike[];
  allowExternalImport?: boolean;
  importTargetDir?: string;
  confirmLabel?: string;
  includeBytes?: boolean;
}

export interface AuraPickedSpaceFileLike {
  path: string;
  name: string;
  size: number;
  mimeType: string;
  importedFromExternal?: boolean;
  bytesBase64?: string;
}

export interface AuraPickSpaceFilesResultLike {
  confirmed: boolean;
  action: "confirm" | "cancel" | "dismiss";
  files: AuraPickedSpaceFileLike[];
}

export interface AuraSdkLike {
  ready?: () => Promise<AuraInitPayloadLike>;
  getInit?: () => AuraInitPayloadLike | null;
  dispose?: () => void;
  state?: {
    get: <T = unknown>(key: string) => Promise<T | null>;
    set: (key: string, value: unknown) => Promise<void>;
    delete?: (key: string) => Promise<void>;
    list?: () => Promise<string[]>;
  };
  ui?: {
    getTheme?: () => Promise<"light" | "dark">;
    toast?: (input: string | AuraToastInputLike) => Promise<void>;
    showToast?: (input: string | AuraToastInputLike) => Promise<void>;
    prompt?: (input: string | AuraPromptInputLike) => Promise<string | null>;
    confirm?: (
      input:
        | string
        | {
            title: string;
            description?: string;
            tone?: "default" | "danger";
            confirmLabel?: string;
          },
    ) => Promise<boolean>;
    pickSpaceFiles?: (
      input?: AuraPickSpaceFilesInputLike,
    ) => Promise<AuraPickSpaceFilesResultLike>;
    hideTopBar?: () => Promise<void>;
    showTopBar?: () => Promise<void>;
    setTopBarVisible?: (visible: boolean) => Promise<void>;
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
    rpc?: <TResult = unknown, TParams = unknown>(
      method: string,
      params?: TParams,
    ) => Promise<TResult>;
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

/**
 * Aura's `CodeModuleRouter` only upgrades WebSocket requests under `/api/*`.
 */
export function buildLiveSyncWebSocketUrl(
  protocol: string,
  host: string,
  designId: string,
): string {
  const wsProto = protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${host}/api/ws/doc/${encodeURIComponent(designId)}`;
}

/**
 * Authenticate cross-origin iframe WebSockets via `Sec-WebSocket-Protocol`
 * (`aura-nonce.<sessionNonce>`) as supported by Aura's `CodeModuleRouter`.
 */
export function buildLiveSyncProtocols(sessionNonce?: string | null): string[] {
  if (sessionNonce && sessionNonce.trim().length > 0) {
    return ["aura-ws", `aura-nonce.${sessionNonce.trim()}`];
  }
  return ["aura-ws"];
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
   * Open an authenticated live WebSocket subscription (`/api/ws/doc/:designId`)
   * to the Space App Host `DocumentHub` so agent edits (`crystal_patch_design`)
   * reflect immediately on the canvas.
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

    let closed = false;
    let ws: WebSocket | null = null;
    const queued: WsClientMessage[] = [];

    const openSocket = (sessionNonce?: string) => {
      if (closed) return;
      const wsUrl = buildLiveSyncWebSocketUrl(
        window.location.protocol,
        window.location.host,
        designId,
      );
      const protocols = buildLiveSyncProtocols(sessionNonce);
      const socket = new WebSocket(wsUrl, protocols);
      ws = socket;

      socket.addEventListener("open", () => {
        if (closed) {
          socket.close();
          return;
        }
        while (queued.length > 0 && socket.readyState === WebSocket.OPEN) {
          const next = queued.shift();
          if (next) socket.send(JSON.stringify(next));
        }
      });

      socket.addEventListener("message", (event) => {
        if (closed || typeof event.data !== "string") return;
        try {
          onMessage(JSON.parse(event.data) as WsServerMessage);
        } catch {
          // Ignore malformed server frames.
        }
      });
    };

    const existingNonce = this.sdk?.getInit?.()?.sessionNonce;
    if (existingNonce) {
      openSocket(existingNonce);
    } else if (this.sdk?.ready) {
      void this.sdk
        .ready()
        .then((init) => openSocket(init?.sessionNonce))
        .catch(() => openSocket(undefined));
    } else {
      openSocket(undefined);
    }

    return {
      send: (msg) => {
        if (closed) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg));
        } else {
          queued.push(msg);
        }
      },
      close: () => {
        closed = true;
        queued.length = 0;
        if (ws) {
          ws.close();
          ws = null;
        }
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
