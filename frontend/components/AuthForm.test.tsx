// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthForm } from "./AuthForm";

type Turnstile = NonNullable<Window["turnstile"]>;

let assign: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
}

function fill(email: string, password: string) {
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("Mật khẩu"), { target: { value: password } });
}

const submit = () => fireEvent.click(screen.getByRole("button", { name: /Đăng nhập|Tạo tài khoản/ }));
const alertText = () => screen.getByRole("alert").textContent;
const sentBody = (i = 0) => JSON.parse(String((fetchMock.mock.calls[i][1] as RequestInit).body));

beforeEach(() => {
  fetchMock = vi.fn();
  assign = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("location", { ...window.location, assign });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete window.turnstile;
  document.head.querySelectorAll("script").forEach((s) => s.remove());
});

describe("AuthForm login", () => {
  test("posts trimmed credentials to the same-origin proxy and goes to the safe returnTo", async () => {
    reply(200, { ok: true });
    render(<AuthForm mode="login" returnTo="/list/phim-bo?page=2" />);
    fill("  a@b.vn ", "secret-pass");
    submit();
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/list/phim-bo?page=2"));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/auth/login");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST", credentials: "include", cache: "no-store" });
    expect(sentBody()).toEqual({ email: "a@b.vn", password: "secret-pass" });
  });

  test.each(["//evil.example/x", "https://evil.example/", "javascript:alert(1)", ""])("an unsafe returnTo %j falls back to /", async (returnTo) => {
    reply(200, {});
    render(<AuthForm mode="login" returnTo={returnTo} />);
    fill("a@b.vn", "x");
    submit();
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });

  test.each([
    [401, { error: "invalid_credentials" }, "Email hoặc mật khẩu không đúng."],
    [400, { error: "invalid_email" }, "Email không hợp lệ. Kiểm tra lại địa chỉ và thử lại."],
    [500, { error: "something_new" }, "Không thể kết nối. Thử lại sau ít phút."],
    [502, "not json", "Không thể kết nối. Thử lại sau ít phút."],
  ])("HTTP %i %j shows its message and stays on the page", async (status, body, message) => {
    reply(status, body);
    render(<AuthForm mode="login" />);
    fill("a@b.vn", "x");
    submit();
    await waitFor(() => expect(alertText()).toBe(message));
    expect(assign).not.toHaveBeenCalled();
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(false);
  });

  test("a network failure shows the fallback message", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    render(<AuthForm mode="login" />);
    fill("a@b.vn", "x");
    submit();
    await waitFor(() => expect(alertText()).toBe("Không thể kết nối. Thử lại sau ít phút."));
  });

  test("429 with Retry-After locks the button and counts down", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    reply(429, { error: "rate_limited" }, { "retry-after": "2" });
    render(<AuthForm mode="login" />);
    fill("a@b.vn", "x");
    submit();
    await waitFor(() => expect(alertText()).toBe("Thử quá nhiều lần, hãy thử lại sau 2 giây."));
    const button = screen.getByRole("button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Thử lại sau 2 giây");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(button.textContent).toBe("Thử lại sau 1 giây");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(button.disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("Retry-After is capped at 60 s; 503 without it shows busy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    reply(429, {}, { "retry-after": "3600" });
    const view = render(<AuthForm mode="login" />);
    fill("a@b.vn", "x");
    submit();
    await waitFor(() => expect(screen.getByRole("button").textContent).toBe("Thử lại sau 60 giây"));
    view.unmount();

    reply(503, { error: "busy" });
    render(<AuthForm mode="login" />);
    fill("a@b.vn", "x");
    submit();
    await waitFor(() => expect(alertText()).toBe("Hệ thống đang bận, hãy thử lại sau ít giây."));
  });

  test("login fields: current-password, no length hint", () => {
    render(<AuthForm mode="login" />);
    const password = screen.getByLabelText("Mật khẩu") as HTMLInputElement;
    expect(password.autocomplete).toBe("current-password");
    expect(password.minLength).toBe(-1);
    expect(screen.queryByText("Từ 8 đến 128 ký tự.")).toBeNull();
  });
});

describe("AuthForm signup", () => {
  test("without a Turnstile site key: no widget, no script, no token in the body", async () => {
    reply(201, {});
    render(<AuthForm mode="signup" turnstileSiteKey="" />);
    expect(document.querySelector('script[src*="challenges.cloudflare.com"]')).toBeNull();
    const password = screen.getByLabelText("Mật khẩu") as HTMLInputElement;
    expect(password.minLength).toBe(8);
    expect(password.maxLength).toBe(128);
    expect(password.autocomplete).toBe("new-password");
    fill("new@b.vn", "longenough");
    submit();
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/auth/register");
    expect(sentBody()).toEqual({ email: "new@b.vn", password: "longenough" });
  });

  test("duplicate email and weak password map to their messages", async () => {
    reply(409, { error: "email_taken" });
    render(<AuthForm mode="signup" />);
    fill("a@b.vn", "longenough");
    submit();
    await waitFor(() => expect(alertText()).toBe("Email này đã được đăng ký. Hãy đăng nhập thay vì tạo tài khoản mới."));
    reply(400, { error: "weak_password" });
    submit();
    await waitFor(() => expect(alertText()).toBe("Mật khẩu cần từ 8 đến 128 ký tự."));
  });

  test("with a site key: blocks submit until the captcha token arrives, then sends it and resets the widget after an error", async () => {
    let callback: ((token: string) => void) | undefined;
    const api: Turnstile = {
      render: vi.fn((_el: HTMLElement, options: Record<string, unknown>) => {
        callback = options.callback as (token: string) => void;
        return "widget-1";
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    window.turnstile = api;
    render(<AuthForm mode="signup" turnstileSiteKey="site-key" />);
    await waitFor(() => expect(api.render).toHaveBeenCalled());
    expect((vi.mocked(api.render).mock.calls[0][1] as { sitekey: string }).sitekey).toBe("site-key");

    fill("a@b.vn", "longenough");
    submit();
    expect(alertText()).toBe("Hãy hoàn tất bước xác minh trước khi tạo tài khoản.");
    expect(fetchMock).not.toHaveBeenCalled();

    act(() => callback!("tok-123"));
    reply(400, { error: "captcha_failed" });
    submit();
    await waitFor(() => expect(alertText()).toBe("Xác minh không thành công. Hãy thử lại."));
    expect(sentBody()).toEqual({ email: "a@b.vn", password: "longenough", turnstileToken: "tok-123" });
    // The widget resets in a passive effect after the error render.
    await waitFor(() => expect(api.reset).toHaveBeenCalledWith("widget-1"));
  });
});
