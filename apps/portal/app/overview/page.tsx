import { renderPortalDashboard } from "../_components/dashboard-page";
import { withPortalConfig } from "../app-context";

// The dashboard for every signed-in role, linked from the navigation, so a role that lands elsewhere keeps it one click away.
export default withPortalConfig((context) => renderPortalDashboard(context));
