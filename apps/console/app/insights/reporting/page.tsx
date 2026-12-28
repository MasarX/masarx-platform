import { redirect } from "next/navigation";

// The database menu is shared with Console V2, which owns /insights/reporting.
// Keep the legacy Console entry point on its existing reporting surface.
export default function ConsoleInsightsReportingAliasPage() {
  redirect("/reporting");
}
