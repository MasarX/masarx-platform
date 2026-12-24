import { render, screen } from "@testing-library/react";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "../../packages/ui/src/drawer";

test("the drawer backdrop and panel use the paired motion-safe drawer animations", () => {
  render(
    <Drawer open>
      <DrawerContent>
        <DrawerTitle>Details</DrawerTitle>
        <DrawerDescription>Shipment details</DrawerDescription>
      </DrawerContent>
    </Drawer>,
  );

  const panel = screen.getByRole("dialog");
  expect(panel).toHaveClass("motion-safe:animate-slide-up");
  expect(panel.previousElementSibling).toHaveClass("motion-safe:animate-drawer-fade-in");
});
