import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";
import { SessionList } from "../SessionList";
import { api, type SessionItem } from "@/lib/api";

const sessions = ["open", "other"].map((id) => ({ session_id: id, title: id, created_at: "2026-01-01T00:00:00Z" })) as SessionItem[];

async function remove(title: string) {
  vi.spyOn(api, "deleteSession").mockResolvedValue({ status: "deleted" });
  const list = <SessionList sessions={sessions} activeSessionId="open" streamingSessionId={null} onNavigate={() => {}} />;
  const router = createMemoryRouter([{ path: "*", element: list }], { initialEntries: ["/?session=open"] });
  render(<RouterProvider router={router} />);
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`· ${title}$`) }));
  fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
  fireEvent.click(screen.getByRole("button", { name: /· delete$/i }));
  await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith(title));
  return router;
}

describe("deleting a conversation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("leaves the deleted conversation when it is the open one", async () => {
    const router = await remove("open");
    await waitFor(() => expect(router.state.location.search).toBe(""));
  });

  it("stays put when another conversation is deleted", async () => {
    const router = await remove("other");
    expect(router.state.location.search).toBe("?session=open");
  });
});
