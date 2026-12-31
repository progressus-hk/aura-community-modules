/**
 * Local-only, zero-cloud-auth `ProductComposition` for running Crystal's
 * full `@repo/product` editor inside an Aura Space iframe.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import type { ProductComposition } from "@repo/product/composition";
import { createProductServices } from "@repo/product/createProductServices";
import { getClientHost } from "@repo/product/platform";

const AURA_LOCAL_USER_ID = "aura-space-designer";

export function createAuraProductComposition(): ProductComposition {
  const localAuth = {
    session: {
      getAccessToken: () => null,
      subscribe: () => () => {},
      clear: async () => {},
      refresh: async () => null,
      ensureAuthenticated: async () => ({
        userId: AURA_LOCAL_USER_ID,
        email: "local@aura.space",
      }),
    },
    api: {
      signIn: async () => {
        throw new Error("Cloud sign-in is disabled inside Aura Code Module.");
      },
      signUp: async () => {
        throw new Error("Cloud sign-up is disabled inside Aura Code Module.");
      },
      signOut: async () => {},
    },
    access: {
      read: async () => ({
        schemaVersion: 1 as const,
        userId: AURA_LOCAL_USER_ID,
        edition: "free" as const,
        revision: "aura-local-1",
      }),
    },
  } as unknown as ProductComposition["auth"];

  return {
    screens: {},
    auth: localAuth,
    createServices: (context, queryClient) =>
      createProductServices({
        context,
        queryClient,
        session: localAuth.session,
        localLibraryHost: getClientHost().localLibrary,
      }),
  };
}
