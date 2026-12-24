// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TurnstileWidget } from "./TurnstileWidget";

type Options = { sitekey: string; callback: (token: string) => void; "expired-callback": () => void; "error-callback": () => void };
const api = { render: vi.fn<(el: HTMLElement, options: Record<string, unknown>) => string>(), reset: vi.fn(), remove: vi.fn() };
const options = () => api.render.mock.lastCall![1] as unknown as Options;
const scripts = () => [...document.head.querySelectorAll<HTMLScriptElement>("script[src*='challenges.cloudflare.com']")];
const flush = () => act(async () => {});

beforeEach(() => {
  api.render.mockReset().mockReturnValue("widget-1");
  api.reset.mockReset();
  api.remove.mockReset();
});
afterEach(() => {
  delete window.turnstile;
  scripts().forEach((script) => script.remove());
});

describe("TurnstileWidget", () => {
  // One test: the script promise is module state that outlives a widget.
  test("a script that failed is requested again by the next widget, and then only once", async () => {
    const onToken = vi.fn();
    const first = render(<TurnstileWidget siteKey="key" onToken={onToken} resetKey={0} />);
    expect(scripts()).toHaveLength(1);
    await act(async () => scripts()[0].onerror!(new Event("error")));
    expect(onToken.mock.calls).toEqual([[""]]);
    first.unmount();

    render(<><TurnstileWidget siteKey="a" onToken={onToken} resetKey={0} /><TurnstileWidget siteKey="b" onToken={onToken} resetKey={0} /></>);
    expect(scripts()).toHaveLength(2);
    window.turnstile = api;
    await act(async () => scripts()[1].onload!(new Event("load")));
    expect(api.render.mock.calls.map(([, given]) => given.sitekey)).toEqual(["a", "b"]);
  });

  test("passes the token on, and clears it when it expires or fails", async () => {
    window.turnstile = api;
    const onToken = vi.fn();
    render(<TurnstileWidget siteKey="key" onToken={onToken} resetKey={0} />);
    await flush();
    options().callback("tok");
    options()["expired-callback"]();
    options().callback("tok-2");
    options()["error-callback"]();
    expect(onToken.mock.calls).toEqual([["tok"], [""], ["tok-2"], [""]]);
  });

  test("calls the latest handler without rendering the challenge again", async () => {
    window.turnstile = api;
    const [before, after] = [vi.fn(), vi.fn()];
    const view = render(<TurnstileWidget siteKey="key" onToken={before} resetKey={0} />);
    await flush();
    view.rerender(<TurnstileWidget siteKey="key" onToken={after} resetKey={0} />);
    options().callback("tok");
    expect([before.mock.calls, after.mock.calls]).toEqual([[], [["tok"]]]);
    expect(api.render).toHaveBeenCalledTimes(1);
  });

  test("a new resetKey drops the used token and resets this widget", async () => {
    window.turnstile = api;
    const onToken = vi.fn();
    const view = render(<TurnstileWidget siteKey="key" onToken={onToken} resetKey={0} />);
    await flush();
    expect(api.reset).not.toHaveBeenCalled();
    view.rerender(<TurnstileWidget siteKey="key" onToken={onToken} resetKey={1} />);
    expect(onToken.mock.calls).toEqual([[""]]);
    expect(api.reset.mock.calls).toEqual([["widget-1"]]);
  });

  test("unmounting removes the widget, and one unmounted before the script is ready never renders", async () => {
    window.turnstile = api;
    const view = render(<TurnstileWidget siteKey="key" onToken={vi.fn()} resetKey={0} />);
    await flush();
    view.unmount();
    expect(api.remove.mock.calls).toEqual([["widget-1"]]);

    api.render.mockClear();
    render(<TurnstileWidget siteKey="key" onToken={vi.fn()} resetKey={0} />).unmount();
    await flush();
    expect(api.render).not.toHaveBeenCalled();
  });

  test("a site key that changes before the script is ready renders one challenge, for the new key", async () => {
    window.turnstile = api;
    const view = render(<TurnstileWidget siteKey="old" onToken={vi.fn()} resetKey={0} />);
    view.rerender(<TurnstileWidget siteKey="new" onToken={vi.fn()} resetKey={0} />);
    await flush();
    expect(api.render.mock.calls.map(([, given]) => given.sitekey)).toEqual(["new"]);
  });
});
