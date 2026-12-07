import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as enRaw from "../../packages/config/messages/en.json";
import { Combobox } from "../../packages/ui/src/combobox";
import { renderWithIntl } from "./test-utils";

type Messages = Record<string, unknown>;
const ar = unwrapMessagesImport(arRaw as Messages | { default: Messages }) as {
  ui: { combobox: Record<string, string> };
};
const en = unwrapMessagesImport(enRaw as Messages | { default: Messages }) as {
  ui: { combobox: Record<string, string> };
};
const text = ar.ui.combobox;
const enText = en.ui.combobox;
const arabic = { locale: "ar", messages: ar as Messages };
const english = { locale: "en", messages: en as Messages };

describe("Combobox under the Arabic provider", () => {
  test("names its controls and list from the ui.combobox catalog", () => {
    renderWithIntl(
      <Combobox mode="multi" options={[{ value: "a", label: "Alpha" }]} value={["a"]} onChange={jest.fn()} />,
      arabic,
    );
    expect(screen.getByRole("button", { name: text.removeAria.replace("{label}", "Alpha") })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: text.clearAria })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByRole("listbox", { name: text.listAria })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: text.searchAria })).toBeInTheDocument();
  });

  test("shows the Arabic placeholder, empty, loading and create text", () => {
    const view = renderWithIntl(
      <Combobox mode="single" options={[]} value="" onChange={jest.fn()} allowCreate onCreateOption={jest.fn()} />,
      arabic,
    );
    expect(screen.getByRole("combobox", { name: text.placeholder })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText(text.empty)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Zeta" } });
    expect(screen.getByText(text.createOption.replace("{query}", "Zeta"))).toBeInTheDocument();
    view.rerender(<Combobox mode="single" options={[]} value="" onChange={jest.fn()} loading />);
    expect(screen.getByText(text.loading)).toBeInTheDocument();
  });
});

describe("Combobox under the English provider", () => {
  test("names its controls and states from the English ui.combobox catalog", () => {
    const view = renderWithIntl(
      <Combobox mode="single" options={[]} value="" onChange={jest.fn()} allowCreate onCreateOption={jest.fn()} />,
      english,
    );
    expect(screen.getByRole("combobox", { name: enText.placeholder })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByRole("listbox", { name: enText.listAria })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: enText.searchAria })).toBeInTheDocument();
    expect(screen.getByText(enText.empty)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Zeta" } });
    expect(screen.getByText(enText.createOption.replace("{query}", "Zeta"))).toBeInTheDocument();
    view.rerender(<Combobox mode="single" options={[]} value="" onChange={jest.fn()} loading />);
    expect(screen.getByText(enText.loading)).toBeInTheDocument();
  });
});

describe("Combobox without a translation provider", () => {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

  afterEach(() => {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  test("resolves all Arabic ui.combobox labels from the shared catalog with zero English leakage", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";
    const multi = render(
      <Combobox mode="multi" options={[{ value: "riyadh", label: "الرياض" }]} value={["riyadh"]} onChange={jest.fn()} />,
    );
    const removeButton = screen.getByRole("button", { name: text.removeAria.replace("{label}", "الرياض") });
    const clearButton = screen.getByRole("button", { name: text.clearAria });
    expect(removeButton).toBeInTheDocument();
    expect(clearButton).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    const listbox = screen.getByRole("listbox", { name: text.listAria });
    const searchbox = screen.getByRole("searchbox", { name: text.searchAria });
    expect(listbox).toBeInTheDocument();
    expect(searchbox).toBeInTheDocument();
    for (const label of [
      removeButton.getAttribute("aria-label"),
      clearButton.getAttribute("aria-label"),
      listbox.getAttribute("aria-label"),
      searchbox.getAttribute("aria-label"),
    ]) {
      expect(label).toBeTruthy();
      expect(label).not.toMatch(/[A-Za-z]/);
    }
    multi.unmount();

    const single = render(
      <Combobox mode="single" options={[]} value="" onChange={jest.fn()} allowCreate onCreateOption={jest.fn()} />,
    );
    expect(screen.getByRole("combobox", { name: text.placeholder })).toBeInTheDocument();
    expect(single.container.textContent).not.toMatch(/[A-Za-z]/);
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText(text.empty)).toBeInTheDocument();
    expect(single.container.textContent).not.toMatch(/[A-Za-z]/);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "الدمام" } });
    expect(screen.getByText(text.createOption.replace("{query}", "الدمام"))).toBeInTheDocument();
    expect(single.container.textContent).not.toMatch(/[A-Za-z]/);
    single.rerender(<Combobox mode="single" options={[]} value="" onChange={jest.fn()} loading />);
    expect(screen.getByText(text.loading)).toBeInTheDocument();
    expect(single.container.textContent).not.toMatch(/[A-Za-z]/);
  });

  test("resolves all English ui.combobox labels from the shared catalog without a provider", () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const multi = render(
      <Combobox mode="multi" options={[{ value: "a", label: "Alpha" }]} value={["a"]} onChange={jest.fn()} />,
    );
    expect(screen.getByRole("button", { name: enText.removeAria.replace("{label}", "Alpha") })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: enText.clearAria })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByRole("listbox", { name: enText.listAria })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: enText.searchAria })).toBeInTheDocument();
    multi.unmount();

    const single = render(
      <Combobox mode="single" options={[]} value="" onChange={jest.fn()} allowCreate onCreateOption={jest.fn()} />,
    );
    expect(screen.getByRole("combobox", { name: enText.placeholder })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText(enText.empty)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Zeta" } });
    expect(screen.getByText(enText.createOption.replace("{query}", "Zeta"))).toBeInTheDocument();
    single.rerender(<Combobox mode="single" options={[]} value="" onChange={jest.fn()} loading />);
    expect(screen.getByText(enText.loading)).toBeInTheDocument();
  });

  test("keeps EN and AR ui.combobox catalog keys in parity with natural Arabic text", () => {
    expect(Object.keys(ar.ui.combobox).sort()).toEqual(Object.keys(en.ui.combobox).sort());
    for (const value of Object.values(ar.ui.combobox)) {
      const stripped = value.replace(/\{\w+\}/g, "");
      expect(stripped).toMatch(/[\u0600-\u06FF]/);
      expect(stripped).not.toMatch(/[A-Za-z]{2,}/);
    }
  });
});
