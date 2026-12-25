"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { TABULAR_FILE_ACCEPT } from "../../../../../../packages/ui/src/tabular-file";
import { buttonClasses, Icon } from "../../../_kit";

/** One place to drop or pick a file. The whole box is the field's label, so mouse, touch and keyboard all work. */
export function FileDrop({
  label,
  hint,
  busy,
  disabled,
  onFile,
  testId,
}: {
  label: string;
  hint: string;
  busy?: string | null;
  disabled?: boolean;
  onFile: (file: File) => void;
  testId: string;
}) {
  const t = useTranslations("portal.import");
  const [over, setOver] = React.useState(false);
  const off = disabled || Boolean(busy);
  const hintId = React.useId();
  return (
    <label
      onDragOver={(event) => {
        event.preventDefault();
        setOver(!off);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        const file = event.dataTransfer.files?.[0];
        if (file && !off) onFile(file);
      }}
      className={cn(
        "flex cursor-pointer flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-ui-border-field px-4 py-10 text-center transition focus-within:ring-2 focus-within:ring-ui-accent focus-within:ring-offset-2 focus-within:ring-offset-ui-paper",
        over && "border-ui-accent bg-ui-accent-soft",
        off ? "cursor-not-allowed opacity-70" : "hover:bg-ui-highlight",
      )}
    >
      {busy ? (
        <span
          aria-hidden
          className="h-6 w-6 rounded-full border-2 border-ui-accent border-r-transparent motion-safe:animate-spin"
        />
      ) : (
        <Icon name="upload" size={24} className="text-ui-muted" />
      )}
      <span className="max-md:hidden">{busy ?? t("dropHere")}</span>
      <span aria-hidden className={cn(buttonClasses("main"), busy && "hidden")}>
        {t("pick")}
      </span>
      {busy ? <span className="md:hidden">{busy}</span> : null}
      <input
        type="file"
        accept={TABULAR_FILE_ACCEPT}
        className="sr-only"
        disabled={off}
        aria-label={label}
        aria-describedby={hintId}
        data-testid={testId}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onFile(file);
        }}
      />
      <span id={hintId} className="text-[13px] text-ui-subtle">
        {hint}
      </span>
    </label>
  );
}
