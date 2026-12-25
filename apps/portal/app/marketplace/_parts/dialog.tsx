"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import {
  Modal,
  ModalContent,
  ModalDescription,
  ModalTitle,
} from "@masarx/ui/client";
import { ActionButton, Notice, type ButtonKind } from "../../_kit";

/** Asks before something is sent. It stays open, with what was typed, until the server has answered. */
export function ActionDialog({
  title,
  note,
  action,
  kind = "main",
  busy,
  error,
  onClose,
  onConfirm,
  disabled,
  children,
  testId,
}: {
  title: React.ReactNode;
  note?: React.ReactNode;
  action: string;
  kind?: ButtonKind;
  busy: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: () => void;
  disabled?: boolean;
  children?: React.ReactNode;
  testId: string;
}) {
  const t = useTranslations("portal.marketplace");
  return (
    <Modal
      open
      onOpenChange={(open: boolean) => (open || busy ? undefined : onClose())}
    >
      <ModalContent
        data-testid={testId}
        className="text-sm text-ui-ink"
        {...(note ? {} : { "aria-describedby": undefined })}
      >
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && !disabled) onConfirm();
          }}
        >
          <div>
            <ModalTitle>{title}</ModalTitle>
            {note ? (
              <ModalDescription className="mt-1 text-sm text-ui-muted">
                {note}
              </ModalDescription>
            ) : null}
          </div>
          {children}
          {error ? (
            <Notice tone="danger" role="alert">
              {error}
            </Notice>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2 max-md:[&>*]:flex-1">
            <ActionButton onClick={onClose} disabled={busy}>
              {t("cancel")}
            </ActionButton>
            <ActionButton
              type="submit"
              kind={kind}
              busy={busy}
              disabled={disabled}
              data-testid={`${testId}-confirm`}
            >
              {action}
            </ActionButton>
          </div>
        </form>
      </ModalContent>
    </Modal>
  );
}
