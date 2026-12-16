test("jsdom blocks external fetch and still accepts a test transport", async () => {
  const url = "https://example.invalid";
  await expect(fetch(url)).rejects.toThrow("Jest isolation: blocked non-loopback");
  const mock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fixture"));
  try {
    await expect(fetch(url)).rejects.toThrow("fixture");
  } finally {
    mock.mockRestore();
  }
});

test("jsdom cannot launch Playwright", async () => {
  const { chromium } = require("@playwright/test");
  await expect(chromium.launch()).rejects.toThrow("Jest isolation: blocked browser launch");
});
