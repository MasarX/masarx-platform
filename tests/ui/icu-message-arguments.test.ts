import { messagePlaceholders } from "./icu-message-arguments";

describe("messagePlaceholders (ICU catalog parity helper)", () => {
  it("reads plural branch text as text, not as an argument", () => {
    expect(messagePlaceholders("{count, plural, one {yesterday} other {#d ago}}")).toEqual(["count"]);
  });

  it("finds arguments nested in plural, select and tag branches", () => {
    expect(
      messagePlaceholders("{count, plural, one {{name} left} other {# by {name}}} <b>{status, select, open {{owner}} other {none}}</b>")
    ).toEqual(["count", "name", "name", "owner", "status"]);
  });

  it("still fails parity when the Arabic and English arguments differ", () => {
    const english = messagePlaceholders("{count, plural, one {# item for {name}} other {# items for {name}}}");
    const arabic = messagePlaceholders("{count, plural, one {عنصر واحد لـ {client}} other {# عناصر لـ {client}}}");
    expect(english).toEqual(["count", "name", "name"]);
    expect(arabic).toEqual(["client", "client", "count"]);
    expect(() => expect(arabic).toEqual(english)).toThrow();
  });

  it("throws on a message that does not parse", () => {
    expect(() => messagePlaceholders("{count, plural, one {# item}}")).toThrow();
    expect(() => messagePlaceholders("{name")).toThrow();
  });
});
