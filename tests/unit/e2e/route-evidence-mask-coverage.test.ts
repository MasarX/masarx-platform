import { expect as browserExpect, test as browserTest, type Locator, type Page, type TestInfo } from "@playwright/test";
import { captureRouteEvidence } from "../../e2e/utils/evidence";

jest.mock("@playwright/test", () => ({ expect: jest.fn(), test: { info: jest.fn() } }));
jest.mock("fs", () => ({ writeFileSync: jest.fn() }));

const viewport = { viewportWidth: 390, viewportHeight: 844, x: 8, y: 16, width: 374, height: 192, ratio: 1 };

test.each(["MASK_NOT_VISIBLE", "MASK_NOT_IN_VIEW", "MASK_COVERED"])(
  "fails with %s and takes no image when a mask is not fully on top",
  async (fault) => {
    jest.mocked(browserTest.info).mockReturnValue({
      project: { name: "phone-dark", use: { colorScheme: "dark" } },
      outputPath: (name: string) => name,
      attach: jest.fn(),
    } as unknown as TestInfo);
    jest.mocked(browserExpect).mockReturnValue({
      toHaveAttribute: jest.fn(),
      toHaveCount: jest.fn(),
      toBeAttached: jest.fn(),
    } as unknown as ReturnType<typeof browserExpect>);
    const sidebar = {
      locator: jest.fn(),
      getByTestId: () => ({ getByRole: () => ({ first: () => ({}) }) }),
    };
    const mask = { evaluateAll: jest.fn().mockResolvedValue(fault) };
    const page = {
      locator: (selector: string) => selector === "[data-evidence-mask]" ? mask : { count: async () => 1 },
      getByTestId: (id: string) => id === "console-app-shell-sidebar" ? sidebar : { isVisible: async () => true },
      screenshot: jest.fn(),
    };
    const assertedLocator = { evaluateAll: jest.fn().mockResolvedValue(viewport) };

    await expect(captureRouteEvidence(page as unknown as Page, assertedLocator as unknown as Locator, {
      role: "finance_viewer", route: "/",
    })).rejects.toHaveProperty("message", "EVIDENCE_FAILED/" + fault);
    expect(mask.evaluateAll).toHaveBeenCalledTimes(1);
    expect(mask.evaluateAll).toHaveBeenCalledWith(expect.any(Function), false);
    expect(page.screenshot).not.toHaveBeenCalled();
  },
);
