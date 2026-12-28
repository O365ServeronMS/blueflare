// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetMeForTests } from "@/lib/account-me";
import { useAccountDetails } from "./useAccount";

let status = 200;
const fetchMock = vi.fn(async () => new Response(JSON.stringify({ user: { id: 1 }, admin: true }), { status }));

function Probe({ pathname }: { pathname: string }) {
  const { state, admin } = useAccountDetails(pathname);
  return <p>{`${state} ${admin}`}</p>;
}
const shown = () => screen.getByRole("paragraph").textContent;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  resetMeForTests();
  fetchMock.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a failing API keeps the known state; only a 401 logs out", async () => {
  status = 200;
  const view = render(<Probe pathname="/" />);
  await wait(0);
  expect(shown()).toBe("user true");
  status = 502;
  view.rerender(<Probe pathname="/a" />);
  await wait(0);
  expect(shown()).toBe("user true");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  status = 401;
  view.rerender(<Probe pathname="/b" />);
  await wait(0);
  expect(shown()).toBe("guest false");
});

test("the first check asks again before it settles for logged out, and the next page tries once more", async () => {
  status = 502;
  const view = render(<Probe pathname="/" />);
  await wait(3_999);
  expect(shown()).toBe("loading false");
  await wait(1);
  expect(shown()).toBe("guest false");
  expect(fetchMock).toHaveBeenCalledTimes(3);
  view.rerender(<Probe pathname="/a" />);
  await wait(0);
  status = 200;
  await wait(1_000);
  expect(shown()).toBe("user true");
});
