import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import { EdgeChangeset, NodeChangeset, type ReactFlowProps } from "@xyflow/react";
import { WorkflowCanvas } from "../../packages/ui/src/workflow-canvas/workflow-canvas";
import { useWorkflowCanvasStore } from "../../packages/ui/src/workflow-canvas/workflow-canvas-store";
import type { WorkflowEdge, WorkflowNode } from "../../packages/ui/src/workflow-canvas/workflow-canvas-types";

type FlowProps = ReactFlowProps<WorkflowNode, WorkflowEdge>;

let flowProps: FlowProps;
jest.mock("@xyflow/react", () => {
  const actual = jest.requireActual("@xyflow/react");
  return {
    ...actual,
    ReactFlow: (props: FlowProps) => {
      flowProps = props;
      return <actual.ReactFlow {...props} />;
    },
  };
});

const steps = [
  { id: "s1", operation_name: "validate_input", next_operation_name: "send_notification" },
  { id: "s2", operation_name: "send_notification" },
];

beforeAll(() => {
  // jsdom has neither; React Flow measures nodes with both.
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => useWorkflowCanvasStore.getState().reset());

test("renders the steps and applies React Flow node and edge changes to the store", () => {
  render(<WorkflowCanvas steps={steps} idKey="id" />);
  expect(screen.getAllByTestId("workflow-step-node")).toHaveLength(2);
  const [edge] = useWorkflowCanvasStore.getState().edges;
  expect(edge).toMatchObject({ source: "s1", target: "s2" });

  act(() => {
    flowProps.onNodesChange!(
      new NodeChangeset<WorkflowNode>([
        { id: "s1", type: "position", position: { x: 40, y: 60 } },
        { id: "s2", type: "select", selected: true },
      ]),
    );
  });
  act(() => {
    flowProps.onEdgesChange!(new EdgeChangeset<WorkflowEdge>([{ id: edge!.id, type: "select", selected: true }]));
  });

  const { nodes, edges } = useWorkflowCanvasStore.getState();
  expect(nodes.find((node) => node.id === "s1")!.position).toEqual({ x: 40, y: 60 });
  expect(nodes.find((node) => node.id === "s2")!.selected).toBe(true);
  expect(edges.find((item) => item.id === edge!.id)!.selected).toBe(true);
});
