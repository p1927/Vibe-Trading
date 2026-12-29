import { act, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { Agent } from "../Agent";
import { useAgentStore } from "@/stores/agent";

// Upstream's attempt.failed handler (dropped by the b9ede9ab -X ours merge):
// a failed turn keeps its tool trail in the timeline as a "failed" activity.
const apiMock = vi.hoisted(() => ({
  getGoal: vi.fn(),
  getLLMSettings: vi.fn(),
  getRun: vi.fn(),
  getSessionMessages: vi.fn(),
  sseUrl: vi.fn((sid: string) => `/sessions/${sid}/events`),
}));

const sseMock = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  onStatusChange: vi.fn(),
}));

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return { ...actual, api: apiMock };
});

vi.mock("@/hooks/useSSE", () => ({
  useSSE: () => sseMock,
}));

describe("Agent failed attempt", () => {
  beforeEach(() => {
    useAgentStore.getState().reset();
    apiMock.getGoal.mockResolvedValue(null);
    apiMock.getLLMSettings.mockResolvedValue({
      provider: "deepseek",
      model_name: "deepseek-v4-pro",
      base_url: "https://api.deepseek.com/v1",
      api_key_configured: true,
      api_key_required: true,
      temperature: 0,
      timeout_seconds: 120,
      max_retries: 2,
      reasoning_effort: "low",
      sse_timeout_seconds: 90,
      env_path: "agent/.env",
      providers: [],
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: vi.fn(),
    });
  });

  it("archives the live activity as failed", async () => {
    apiMock.getSessionMessages.mockResolvedValue([]);
    const router = createMemoryRouter(
      [{ path: "/", element: <Agent /> }],
      { initialEntries: ["/?session=session-one"] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(sseMock.connect).toHaveBeenCalled());
    const handlers = sseMock.connect.mock.calls.at(-1)![1];

    act(() => {
      useAgentStore.getState().setStatus("streaming");
      useAgentStore.getState().startActivity("att-1");
      handlers["attempt.failed"]({ attempt_id: "att-1", error: "boom" });
    });

    const { activity, messages } = useAgentStore.getState();
    expect(activity).toBeNull();
    expect(messages.find((m) => m.meta?.activity)?.meta?.activity).toMatchObject({
      attemptId: "att-1",
      state: "failed",
    });
    expect(messages.at(-1)).toMatchObject({ type: "error", content: "boom" });
  });
});
