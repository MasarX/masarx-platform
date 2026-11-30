import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import { AddressAutocomplete } from "../../packages/ui/src/address-autocomplete";
import { renderWithIntl } from "./test-utils";

let mockLocale = "en";
jest.mock("@masarx/config", () => ({ ...jest.requireActual("@masarx/config"), getPublicConfig: () => ({ locale: mockLocale }) }));

type Messages = Record<string, unknown>;
const arabic = { locale: "ar", messages: unwrapMessagesImport(arRaw as Messages | { default: Messages }) as Messages };
const noSuggestions = async () => [];

describe("AddressAutocomplete copy and direction", () => {
  afterEach(() => {
    mockLocale = "en";
  });

  test("shows its label, placeholder, hints and empty text in Arabic", () => {
    mockLocale = "ar";
    renderWithIntl(<AddressAutocomplete value="" onChange={jest.fn()} />, arabic);
    expect(screen.getByRole("combobox", { name: "ابدأ بكتابة العنوان..." })).toBeInTheDocument();
    expect(screen.getByText("إدخال يدوي — الإكمال التلقائي للعناوين غير مهيأ")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByPlaceholderText("ابدأ بكتابة العنوان...")).toBeInTheDocument();
    expect(screen.getByText("اكتب 3 أحرف على الأقل")).toBeInTheDocument();
  });

  test("says no address was found in Arabic and keeps the address in its own direction", () => {
    mockLocale = "ar";
    renderWithIntl(<AddressAutocomplete value="King Fahd Road, Riyadh" onChange={jest.fn()} fetchSuggestions={noSuggestions} />, arabic);
    expect(screen.getByText("King Fahd Road, Riyadh")).toHaveAttribute("dir", "auto");
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText("لم يتم العثور على عناوين")).toBeInTheDocument();
  });

  test("keeps the English copy unchanged", () => {
    renderWithIntl(<AddressAutocomplete value="" onChange={jest.fn()} />);
    expect(screen.getByRole("combobox", { name: "Start typing an address..." })).toBeInTheDocument();
    expect(screen.getByText("Manual entry — address autocomplete not configured")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText("Type at least 3 characters")).toBeInTheDocument();
  });

  test("keeps the English empty text unchanged", () => {
    renderWithIntl(<AddressAutocomplete value="King Fahd Road, Riyadh" onChange={jest.fn()} fetchSuggestions={noSuggestions} />);
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText("No addresses found")).toBeInTheDocument();
  });

  test("still lets the caller set its own placeholder", () => {
    mockLocale = "ar";
    renderWithIntl(<AddressAutocomplete value="" onChange={jest.fn()} placeholder="Synthetic placeholder" />, arabic);
    expect(screen.getByRole("combobox", { name: "Synthetic placeholder" })).toBeInTheDocument();
  });
});
