"use client";

import { useEffect, useRef, useState } from "react";
import { fetchMe, loginState } from "@/lib/account-me";

export type AccountState = "loading" | "guest" | "user";

/**
 * Resolves login state from GET /api/me. Only a 401, or a 200 without a user,
 * means logged out; when the API fails the last known state stays, and the
 * first check asks again before it settles for logged out.
 */
export function useAccount(pathname: string): AccountState {
  return useAccountDetails(pathname).state;
}

export function useAccountDetails(pathname: string): { state: AccountState; admin: boolean } {
  const [state, setState] = useState<AccountState>("loading");
  const [admin, setAdmin] = useState(false);
  const checked = useRef(false);
  const known = useRef(false);

  useEffect(() => {
    let active = true;
    // The first check shares the page-load request with the library store;
    // later ones (a client-side navigation) ask again.
    const fresh = checked.current;
    checked.current = true;
    void fetchMe({ fresh, retry: !known.current }).then((me) => {
      if (!active) return;
      const next = loginState(me);
      if (next === "unknown") {
        if (!known.current) setState("guest");
        return;
      }
      known.current = true;
      setState(next);
      setAdmin(next === "user" && me.body.admin === true);
    });
    return () => {
      active = false;
    };
  }, [pathname]);

  return { state, admin };
}
