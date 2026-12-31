import { fireEvent, screen } from "@testing-library/react";
import { NotificationCenter } from "../../packages/ui/src/notification-center";
import { renderWithIntl } from "./test-utils";

const notification = {
  id: "upgrade:release-a",
  type: "upgrade",
  title: "New release",
  titleAr: "إصدار جديد",
  body: "A new release is available.",
  bodyAr: "يتوفر إصدار جديد.",
  createdAt: new Date().toISOString(),
  readAt: null,
};

test.each([
  ["en", "Notifications", "New release"],
  ["ar", "الإشعارات", "إصدار جديد"],
] as const)(
  "notification center renders %s copy and keeps RTL-safe alignment",
  (locale, heading, title) => {
    renderWithIntl(
      <NotificationCenter
        notifications={[notification]}
        unreadCount={1}
        onMarkRead={jest.fn()}
        onMarkAllRead={jest.fn()}
        timeZone="UTC"
        locale={locale}
      />,
      { locale },
    );
    fireEvent.click(screen.getByRole("button", { name: new RegExp(heading) }));
    expect(screen.getByText(heading)).toBeInTheDocument();
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByText(title).closest("button")).toHaveClass("text-start");
  },
);
