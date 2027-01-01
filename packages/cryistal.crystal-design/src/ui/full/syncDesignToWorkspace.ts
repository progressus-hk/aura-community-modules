/**
 * Bridges `CrystalDocumentHub` `.crystal` documents (written by Aura agent tools
 * such as `crystal_patch_design` or Space `.crystal` files) into Crystal's live
 * local `WorkspaceCatalog` and Yjs `WorkspaceDoc` so layers render on the
 * WebGL2/Skia WASM canvas immediately.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import {
  applyPatch,
  diff,
  fromWorkspace,
  holdsOnlyPages,
  parse,
} from "@repo/crystal-format";
import type { ProductServices } from "@repo/product/composition";
import { getClientHost } from "@repo/product/platform";
import type {
  UserId,
  WorkspaceCatalog,
  WorkspaceId,
  WorkspaceLocation,
} from "@repo/workspace";
import { normalizeCrystalSourceForFormat } from "../../shared/crystal-parser";
import type { CrystalDesignDocument } from "../../shared/types";
import type { AuraSdkLike } from "../host/aura-client-host";

const SYNCED_FP_PREFIX = "crystal:workspace-synced-fp:";

export function workspaceIdForDesign(designId: string): WorkspaceId {
  const safe = designId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 110) || "design";
  return `aura_${safe}` as WorkspaceId;
}

export function workspaceRouteForDesign(
  libraryId: string,
  designId: string,
): string {
  return `/local/libraries/${encodeURIComponent(libraryId)}/workspaces/${encodeURIComponent(
    workspaceIdForDesign(designId),
  )}`;
}

async function resolveDefaultWorkspaceLocation(
  catalog: WorkspaceCatalog,
  accountId: string,
): Promise<WorkspaceLocation> {
  try {
    const team = await catalog.getCurrentTeam();
    if (team) {
      const projects = await catalog.listProjects(team.id);
      if (projects[0]) {
        return {
          kind: "project",
          teamId: team.id,
          projectId: projects[0].id,
        };
      }
    }
  } catch {
    // Fall back to personal drafts if no team/project exists yet.
  }
  return { kind: "draft", userId: accountId as UserId };
}

export async function syncCrystalDesignIntoWorkspace(input: {
  services: ProductServices;
  catalog: WorkspaceCatalog;
  accountId: string;
  libraryId: string;
  design: CrystalDesignDocument;
  sdk?: AuraSdkLike | null;
  force?: boolean;
  navigate?: boolean;
}): Promise<{ workspaceId: WorkspaceId; applied: boolean; nodeCount: number }> {
  const {
    services,
    catalog,
    accountId,
    libraryId,
    design,
    sdk,
    force = false,
    navigate = false,
  } = input;

  const workspaceId = workspaceIdForDesign(design.id);
  const documents = services.documents;
  if (!documents) {
    return { workspaceId, applied: false, nodeCount: 0 };
  }

  const fpKey = `${SYNCED_FP_PREFIX}${design.id}`;
  const lastSyncedFp = sdk?.state
    ? await sdk.state.get<string>(fpKey).catch(() => null)
    : null;

  const existingWorkspace = await catalog
    .getWorkspace(workspaceId)
    .catch(() => null);
  const workspaceTitle = design.title.trim() || design.id;

  if (!existingWorkspace) {
    const location = await resolveDefaultWorkspaceLocation(catalog, accountId);
    await catalog.createWorkspace({
      id: workspaceId,
      name: workspaceTitle,
      location,
      actorId: accountId as UserId,
      at: Date.now(),
    });
  } else if (existingWorkspace.name !== workspaceTitle) {
    await catalog.renameWorkspace({
      id: workspaceId,
      name: workspaceTitle,
      actorId: accountId as UserId,
      at: Date.now(),
    });
  }

  const normalizedSource = normalizeCrystalSourceForFormat(design.crystalSource);
  const parsed = parse(normalizedSource, {
    mode: "lenient",
    dialect: "agent",
  });

  let applied = false;
  const parsedNodeCount = parsed.doc.nodes.size;

  if (parsed.doc.pages.length > 0) {
    const ref = documents.reference(workspaceId, {
      kind: "local",
      accountId,
      libraryId,
    });
    const controller = new AbortController();
    const opened = await documents.open(ref, controller.signal);
    try {
      const currentDoc = fromWorkspace(opened.doc);
      const isEmptyWorkspace = holdsOnlyPages(currentDoc);
      const shouldApply =
        force ||
        !existingWorkspace ||
        isEmptyWorkspace ||
        lastSyncedFp !== design.fingerprint;

      if (shouldApply) {
        const patch = diff(currentDoc, parsed.doc);
        if (patch.length > 0) {
          await applyPatch(opened.doc, patch, {
            label: `Sync ${workspaceTitle}`,
            authority: { kind: "user" },
          });
          await documents.flush();
          applied = true;
        }
        await sdk?.state?.set(fpKey, design.fingerprint).catch(() => undefined);
      }
    } finally {
      await opened.close();
    }
  }

  if (navigate) {
    const targetPath = workspaceRouteForDesign(libraryId, design.id);
    const nav = getClientHost().navigation;
    if (nav.currentPath() !== targetPath) {
      nav.replace(targetPath);
    }
  }

  return { workspaceId, applied, nodeCount: parsedNodeCount };
}
