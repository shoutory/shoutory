import type { StorageDriver } from "@shoutory/core/storage";
import type { AuthService } from "../../auth/auth.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { checkStorage } from "../../storage/check.js";
import { asAdminWrite } from "./admin.js";

// The probe writes and deletes an object, so it is a write: admin check first, step-up second. It runs only after
// that transaction has ended, and it writes no audit row because it changes no setting.
export function registerStorageCheck(app: App, auth: AuthService, storage: StorageDriver): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/admin/storage/check",
    policy: "session",
    access: "user",
    handler: async ({ c, inUserTx }) => {
      await asAdminWrite(auth, c, inUserTx, async () => undefined);
      return checkStorage(storage);
    },
  });
}
