/**
 * Structural types matching Aura Workspace's App Host (`src/main/app-host/entry.ts`).
 * Kept dependency-free so this package compiles standalone outside Aura's repo.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type { AgHubMountSummary } from "../shared/types";

export interface HostWebSocketConnection {
  readonly id: string;
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  send(data: string | Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: Buffer | string) => void): this;
  on(event: "close", listener: (code?: number, reason?: string) => void): this;
  off?(event: "message", listener: (data: Buffer | string) => void): this;
  off?(event: "close", listener: (code?: number, reason?: string) => void): this;
}

export interface WorkspaceFsCapability {
  readFile(relPath: string): Promise<string>;
  readBytes(relPath: string): Promise<Buffer>;
  writeFile(relPath: string, content: string): Promise<void>;
  writeBytes?(relPath: string, bytes: Uint8Array | Buffer | string): Promise<void>;
  listDir(
    dir?: string,
  ): Promise<Array<{ name: string; path: string; kind: string }>>;
  stat(targetPath: string): Promise<{
    path: string;
    kind: string;
    size: number;
    modifiedAt: string;
  }>;
  mkdir(dirPath: string): Promise<void>;
  deleteFile(targetPath: string): Promise<void>;
}

export interface StateCapability {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(): Promise<string[]>;
}

export interface AiCapability {
  complete(input: {
    role?: string;
    providerId?: string;
    model?: string;
    prompt: string;
    system?: string;
    maxTokens?: number;
    jsonSchema?: unknown;
  }): Promise<{ text: string; object?: unknown }>;
}

export interface AghubCapability {
  listMounts(): Promise<AgHubMountSummary[]>;
  listResources(filter?: {
    kinds?: readonly string[];
    includeSuperseded?: boolean;
  }): Promise<unknown[]>;
  commitChangeset(input: {
    contextId?: string;
    sourceLocator?: string | null;
    reason: string;
    operations: readonly Record<string, unknown>[];
  }): Promise<unknown>;
  createProposal(input: {
    contextId?: string;
    op: "create" | "update" | "supersede" | "patch_section";
    targetUri: string;
    targetResourceId?: string | null;
    baseRevision?: number | null;
    proposedPayload: Record<string, unknown>;
    facts?: readonly Record<string, unknown>[];
    governanceReason?:
      | "contradiction"
      | "unconfirmed_task_inference"
      | "ro_mount_suggestion";
    sourceLocator?: string | null;
  }): Promise<unknown>;
  /**
   * Optional progressive-disclosure VFS methods (Milestone 1 Aura host upgrade).
   * Used automatically when present, with graceful fallback to `listResources`.
   */
  listTree?(input?: {
    uri?: string;
    includeCounts?: boolean;
  }): Promise<unknown>;
  getOverview?(input: { uri: string }): Promise<unknown>;
  readResource?(input: {
    uri: string;
    section?: string;
    revision?: number;
  }): Promise<unknown>;
  search?(input: {
    query: string;
    kinds?: readonly string[];
    limit?: number;
    asOf?: string;
  }): Promise<unknown>;
  getWhy?(input: { uri: string }): Promise<unknown>;
  assembleMountPack?(input?: {
    maxItems?: number;
    maxChars?: number;
    profileLimit?: number;
    timelineLimit?: number;
    maxTokens?: number;
    maxSubjects?: number;
  }): Promise<unknown>;
}

export interface ModuleCapabilitiesBag {
  workspace?: { fs?: WorkspaceFsCapability };
  state?: StateCapability;
  ai?: AiCapability;
  aghub?: AghubCapability;
}

export type ModuleFetchHandler = (
  request: Request,
) => Response | Promise<Response>;

export type ModuleWebSocketHandler = (
  ws: HostWebSocketConnection,
  req: { path: string; headers: Record<string, string | string[] | undefined> },
) => void | Promise<void>;

export interface ModuleActivationContext extends ModuleCapabilitiesBag {
  moduleId?: string;
  spaceId?: string;
  host?: ModuleCapabilitiesBag;
  capabilities?: ModuleCapabilitiesBag;
  registerTool?(name: string, handler: (input: unknown) => unknown): void;
  onCommand?(commandId: string, handler: (payload?: unknown) => unknown): void;
  onFetch?(handler: ModuleFetchHandler): void;
  onWebSocket?(handler: ModuleWebSocketHandler): void;
  onDeactivate?(handler: () => void | Promise<void>): void;
}

export interface ModuleActivationExports {
  fetch: ModuleFetchHandler;
  websocket: ModuleWebSocketHandler;
  tools: Record<string, (input: unknown) => Promise<unknown>>;
  commands: Record<string, (payload?: unknown) => Promise<unknown>>;
  deactivate: () => Promise<void>;
}
