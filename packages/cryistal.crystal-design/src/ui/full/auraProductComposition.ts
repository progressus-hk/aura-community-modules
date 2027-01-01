/**
 * Offline, zero-cloud-auth `ProductComposition` for running Crystal's
 * full `@repo/product` editor inside an Aura Space iframe.
 *
 * Uses Crystal's native `local-library` offline runtime path (paired with
 * `ClientHost.localLibraryIdentity` + `ClientHost.localLibrary` backed by
 * Aura's durable App Host `/api/library/*` store) so:
 * - No cloud auth/tour/onboarding/analytics RPCs ever fire against
 *   `http://localhost:3001/rpc/*` (preventing CSP violations).
 * - Implements the full `ProductAuthService` (`BrowserAuthSession`,
 *   `PasswordAuthApi` including `providerSignIn: () => null`, and
 *   `ProductAccessApi`) without type assertions so Crystal UI hooks such as
 *   `useAuthActions()` never hit missing methods.
 * - Exposes `onCatalogReady` so `FullCrystalAuraShell` can mirror Space
 *   `.crystal` designs (including live agent `crystal_patch_design` edits)
 *   directly into Crystal's live `WorkspaceCatalog` and Yjs `WorkspaceDoc`.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { WORKSPACE_SUBPROTOCOLS } from "@repo/api-contracts";
import type {
  ProductAuthService,
  ProductComposition,
  ProductServices,
} from "@repo/product/composition";
import { createProductServices } from "@repo/product/createProductServices";
import { getClientHost } from "@repo/product/platform";
import type { WorkspaceCatalog } from "@repo/workspace";

export interface AuraCrystalRuntimeHandle {
  services: ProductServices;
  catalog: WorkspaceCatalog;
  accountId: string;
  libraryId: string;
}

export interface AuraProductCompositionOptions {
  onCatalogReady?: (runtime: AuraCrystalRuntimeHandle) => void;
  onServicesDisposed?: () => void;
}

const offlineSnapshot = Object.freeze({
  status: "failed" as const,
  error: "OFFLINE_AURA_SPACE",
});

const AUTH_DISABLED_RESULT = Object.freeze({
  ok: false as const,
  code: "AUTH_DISABLED_IN_AURA",
});

export function createAuraProductComposition(
  options?: AuraProductCompositionOptions,
): ProductComposition {
  const localSession: ProductAuthService["session"] = Object.freeze({
    getSnapshot: () => offlineSnapshot,
    getProviders: () => Object.freeze([]),
    subscribe: () => () => undefined,
    hasVerifiedCookieSession: async () => false,
    bootstrap: async () => undefined,
    refresh: async () => undefined,
    establish: async () => undefined,
    signOut: async () => undefined,
    getRequestAuthorization: async () => {
      throw new Error("Cloud authorization is disabled inside Aura Code Module.");
    },
    requireRequestAuthorization: () => {
      throw new Error("Cloud authorization is disabled inside Aura Code Module.");
    },
    reauthorize: async () => null,
    requireRealtimeProtocols: async () =>
      [WORKSPACE_SUBPROTOCOLS.cookie.current, "aura-local"] as const,
    reauthorizeRealtimeProtocols: async () => null,
    invalidate: () => undefined,
  });

  const localApi: ProductAuthService["api"] = Object.freeze({
    register: async () => AUTH_DISABLED_RESULT,
    confirm: async () => AUTH_DISABLED_RESULT,
    signIn: async () => AUTH_DISABLED_RESULT,
    forgotPassword: async () => AUTH_DISABLED_RESULT,
    resetPassword: async () => AUTH_DISABLED_RESULT,
    resendVerification: async () => AUTH_DISABLED_RESULT,
    listProviders: async () =>
      Object.freeze({ ok: true as const, providers: Object.freeze([]) }),
    providerSignIn: () => null,
  });

  const localAccess: NonNullable<ProductAuthService["access"]> = Object.freeze({
    read: async () => {
      throw Object.assign(new Error("Offline Aura Space"), {
        code: "LOCAL_VERIFICATION_UNAVAILABLE",
      });
    },
  });

  const localAuth: ProductAuthService = {
    session: localSession,
    api: localApi,
    access: localAccess,
  };

  return {
    screens: {},
    auth: localAuth,
    createServices: (context, queryClient) => {
      const services = createProductServices({
        context,
        queryClient,
        session: localAuth.session,
        localLibraryHost: getClientHost().localLibrary,
        localLibraryIdentity: getClientHost().localLibraryIdentity,
      });

      const accountId =
        context.kind === "local-library"
          ? context.accountId
          : context.access.userId;
      const libraryId =
        context.kind === "local-library"
          ? context.libraryId
          : "aura-space-library";

      const origCreateCatalog =
        services.workspaceCatalog.createWorkspaceCatalog.bind(
          services.workspaceCatalog,
        );

      const wrappedServices: ProductServices = {
        ...services,
        workspaceCatalog: {
          ...services.workspaceCatalog,
          async createWorkspaceCatalog(signal, selection) {
            const catalog = await origCreateCatalog(signal, selection);
            options?.onCatalogReady?.({
              services: wrappedServices,
              catalog,
              accountId,
              libraryId,
            });
            return catalog;
          },
        },
        async dispose() {
          options?.onServicesDisposed?.();
          await services.dispose?.();
        },
      };

      return wrappedServices;
    },
  };
}
