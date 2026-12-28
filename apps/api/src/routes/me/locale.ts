import { z } from "zod";
import { type App, defineRoute } from "../../http/define-route.js";

const body = z.strictObject({ locale: z.enum(["en", "ar"]) });

export function registerUserLocale(app: App): void {
  defineRoute(app, {
    method: "put",
    path: "/api/v1/me/locale",
    policy: "session",
    access: "user",
    cookieOnly: true,
    body,
    handler: async ({ body: chosen, inUserTx }) => {
      await inUserTx((tx) => tx.query("SELECT app.user_locale_choose($1)", [chosen.locale]));
      return { locale: chosen.locale };
    },
  });
}
