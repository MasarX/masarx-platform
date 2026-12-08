import type { Meta, StoryObj } from "@storybook/react";
import { Breadcrumbs } from "./breadcrumbs";
import { UiNavigationProvider } from "./ui-navigation-context";

const meta: Meta<typeof Breadcrumbs> = {
  title: "Navigation/Breadcrumbs",
  component: Breadcrumbs,
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "Shared breadcrumb trail used by AppShell and standalone views. " +
          "Resolves the deepest matching navigation trail from explicit props or UiNavigationProvider.",
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Breadcrumbs>;

const sampleSections = [
  {
    id: "main",
    label: "Main",
    items: [
      { id: "dashboard", label: "Dashboard", href: "/dashboard" },
      {
        id: "shipments",
        label: "Shipments",
        href: "/shipments",
        items: [
          { id: "active", label: "Active", href: "/shipments/active" },
          { id: "completed", label: "Completed", href: "/shipments/completed" },
        ],
      },
      { id: "orders", label: "Orders", href: "/orders" },
    ],
  },
  {
    id: "settings",
    label: "Settings",
    items: [
      { id: "general", label: "General", href: "/settings" },
      { id: "access", label: "Access", href: "/settings/access" },
    ],
  },
];

export const TopLevel: Story = {
  args: {
    appBasePath: "/console",
    navigationSections: sampleSections,
  },
};

export const FromNavigationContext: Story = {
  render: () => (
    <UiNavigationProvider basePath="/console" sections={sampleSections}>
      <Breadcrumbs />
    </UiNavigationProvider>
  ),
};

export const WithTestId: Story = {
  args: {
    appBasePath: "/console",
    navigationSections: sampleSections,
    testIdPrefix: "console",
  },
};
