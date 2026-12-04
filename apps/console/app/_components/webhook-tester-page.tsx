"use client";

import { useTranslations } from "next-intl";
import { PageContainer, PageHeader } from "@masarx/ui/client";
import { WebhookTester } from "../../../../packages/ui/src/integrations/webhook-tester";

export function WebhookTesterPage() {
  const t = useTranslations("webhookTester");
  const previewWebhook = async () => ({
    status: 0,
    statusText: t("previewStatus"),
    body: t("previewBody"),
    durationMs: 0,
  });
  return (
    <PageContainer className="space-y-6">
      <PageHeader title={t("title")} description={t("description")} />
      <div data-testid="console-webhook-tester-ready">
        <WebhookTester onSendTest={previewWebhook} />
      </div>
    </PageContainer>
  );
}
