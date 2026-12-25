import { redirect } from "next/navigation";
import { resolveSafeAppBasePath } from "../../../../packages/ui/src/url-guard";
import { getPortalAppContext } from "../app-context";

/** Home shows the sign-in form to a signed-out person. */
export default async function SignInPage() {
  const { appBasePath } = await getPortalAppContext();
  redirect(resolveSafeAppBasePath(appBasePath) || "/");
}
