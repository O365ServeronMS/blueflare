// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AdminDashboard } from "./AdminDashboard";

const user = (id: string, extra: object = {}) => ({
  id, email: `${id}@test.invalid`, createdAt: "2026-12-01T00:00:00Z", lastActive: null, sessions: 1, favorites: 2, history: 3, isAdmin: false, ...extra
});
const listing = (items: object[], extra: object = {}) => ({
  overview: { users: 41, new7d: 5, activeSessions: 9 }, total: 41, page: 1, pageSize: 20, items, ...extra
});

let fetchMock: ReturnType<typeof vi.fn>;
let confirm: ReturnType<typeof vi.fn>;
const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const requests = () => fetchMock.mock.calls.map(([url, init]) => `${init.method || "GET"} ${url}`);
const row = (id: string) => within(screen.getByText(`${id}@test.invalid`).closest("tr")!);
const button = (scope: { getByRole: typeof screen.getByRole }, name: string) => scope.getByRole("button", { name }) as HTMLButtonElement;

async function open(...items: object[]) {
  fetchMock.mockImplementation(async () => answer(200, listing(items)));
  render(<AdminDashboard />);
  await screen.findByRole("table");
}

beforeEach(() => {
  fetchMock = vi.fn();
  confirm = vi.fn(() => true);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("confirm", confirm);
});
afterEach(() => vi.unstubAllGlobals());

describe("AdminDashboard", () => {
  test("lists accounts from the same-origin proxy, never from a cache", async () => {
    await open(user("an"));
    expect(requests()).toEqual(["GET /api/me/admin/users?page=1"]);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: "include", cache: "no-store" });
    for (const [label, value] of [["Tài khoản", "41"], ["Mới 7 ngày", "5"], ["Phiên đang hoạt động", "9"]]) {
      expect(screen.getByText(label).parentElement!.textContent).toBe(label + value);
    }
    expect(screen.getByText("41 tài khoản · trang 1/3")).toBeTruthy();
  });

  test.each([401, 404])("HTTP %i says there is no access and shows no table", async (status) => {
    fetchMock.mockResolvedValue(answer(status));
    render(<AdminDashboard />);
    expect(await screen.findByText("Bạn không có quyền truy cập trang này.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  test.each([["HTTP 500", () => Promise.resolve(answer(500))], ["a network failure", () => Promise.reject(new TypeError("down"))]])("%s asks to retry later", async (_name, reply) => {
    fetchMock.mockImplementation(reply);
    render(<AdminDashboard />);
    expect(await screen.findByText("Không tải được dữ liệu. Thử lại sau.")).toBeTruthy();
  });

  test("an admin account cannot be deleted, an account without sessions cannot be signed out", async () => {
    await open(user("boss", { isAdmin: true }), user("idle", { sessions: 0 }));
    expect(row("boss").queryByRole("button", { name: "Xoá" })).toBeNull();
    expect(button(row("boss"), "Đăng xuất thiết bị").disabled).toBe(false);
    expect(button(row("idle"), "Đăng xuất thiết bị").disabled).toBe(true);
    expect(button(row("idle"), "Xoá").disabled).toBe(false);
  });

  test("a refused confirmation sends nothing", async () => {
    await open(user("an"));
    confirm.mockReturnValue(false);
    fireEvent.click(button(row("an"), "Xoá"));
    expect(confirm.mock.lastCall![0]).toContain("an@test.invalid");
    expect(requests()).toHaveLength(1);
  });

  test.each([
    ["Xoá", "DELETE /api/me/admin/users/an", "Đã xoá tài khoản."],
    ["Đăng xuất thiết bị", "DELETE /api/me/admin/users/an/sessions", "Đã thu hồi phiên đăng nhập."]
  ])("%s calls its own endpoint, reports it and reloads the list", async (name, request, notice) => {
    await open(user("an"), user("binh"));
    fireEvent.click(button(row("an"), name));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(notice));
    await waitFor(() => expect(button(row("an"), name).disabled).toBe(false));
    expect(requests()).toEqual(["GET /api/me/admin/users?page=1", request, "GET /api/me/admin/users?page=1"]);
  });

  test("a failed action is reported and the row can be used again", async () => {
    await open(user("an"));
    fetchMock.mockImplementationOnce(async () => answer(500));
    fireEvent.click(button(row("an"), "Xoá"));
    expect(button(row("an"), "Xoá").disabled).toBe(true);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Thao tác không thành công."));
    await waitFor(() => expect(button(row("an"), "Xoá").disabled).toBe(false));

    fetchMock.mockRejectedValueOnce(new TypeError("down"));
    fireEvent.click(button(row("an"), "Xoá"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Không thể kết nối."));
  });

  test("paging stops at both ends, and a search starts again from page 1", async () => {
    await open(user("an"));
    expect(button(screen, "Trước").disabled).toBe(true);
    fireEvent.click(button(screen, "Sau"));
    fireEvent.click(button(screen, "Sau"));
    expect(button(screen, "Sau").disabled).toBe(true);
    await waitFor(() => expect(requests().at(-1)).toBe("GET /api/me/admin/users?page=3"));

    fireEvent.change(screen.getByLabelText("Tìm theo email"), { target: { value: "  a+b@x " } });
    fireEvent.click(button(screen, "Tìm"));
    await waitFor(() => expect(requests().at(-1)).toBe("GET /api/me/admin/users?page=1&q=a%2Bb%40x"));
  });

  test("an empty result keeps the search box", async () => {
    await open();
    expect(screen.getByText("Không có tài khoản nào.")).toBeTruthy();
    expect(screen.getByLabelText("Tìm theo email")).toBeTruthy();
  });
});
