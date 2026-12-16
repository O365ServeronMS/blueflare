"use client";

import { useEffect, useRef, useState } from "react";
import { fetchMe } from "@/lib/account-me";

export type AccountState = "loading" | "guest" | "user";

/**
 * Resolves login state from GET /api/me. Anything other than a 200 with a
 * user (401, 404 while the endpoint is not deployed, network failure, bad
 * JSON) is treated as logged out.
 */
export function useAccount(pathname: string): AccountState {
  return useAccountDetails(pathname).state;
}

export function useAccountDetails(pathname: string): { state: AccountState; admin: boolean } {
  const [state, setState] = useState<AccountState>("loading");
  const [admin, setAdmin] = useState(false);
  const checked = useRef(false);

  useEffect(() => {
    let active = true;
    // The first check shares the page-load request with the library store;
    // later ones (a client-side navigation) ask again.
    const fresh = checked.current;
    checked.current = true;
    fetchMe({ fresh })
      .then((me) => (me.ok && me.body?.user ? { next: "user" as const, admin: me.body.admin === true } : { next: "guest" as const, admin: false }))
      .catch(() => ({ next: "guest" as const, admin: false }))
      .then((result) => {
        if (!active) return;
        setState(result.next);
        setAdmin(result.admin);
      });
    return () => {
      active = false;
    };
  }, [pathname]);

  return { state, admin };
}
