"use client";

import { callPlaid } from "@/lib/plaid";
import { useEffect, useRef, useState } from "react";

type PlaidHandler = { open: () => void; exit: (options?: { force?: boolean }) => void; destroy: () => void };
declare global {
  interface Window {
    Plaid?: {
      create: (options: {
        token: string;
        onSuccess: (publicToken: string, metadata: unknown) => void;
        onExit?: (error: unknown, metadata: unknown) => void;
      }) => PlaidHandler;
    };
  }
}

let plaidScriptPromise: Promise<void> | null = null;

function loadPlaidScript() {
  if (typeof window === "undefined") return Promise.reject(new Error("Plaid Link requires a browser."));
  if (window.Plaid) return Promise.resolve();
  if (plaidScriptPromise) return plaidScriptPromise;
  plaidScriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
    script.async = true;
    script.dataset.icebreakPlaid = "true";
    script.onload = () => window.Plaid ? resolve() : script.onerror?.(new Event("error"));
    script.onerror = () => {
      script.remove();
      plaidScriptPromise = null;
      reject(new Error("Could not load Plaid Link. Check your network and try again."));
    };
    document.head.appendChild(script);
  });
  return plaidScriptPromise;
}

export function usePlaidLink(active: boolean, onSuccess: (token: string) => Promise<void>, onError: (message: string) => void) {
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const running = useRef(false);
  const handler = useRef<PlaidHandler | null>(null);

  useEffect(() => {
    setBusy(false);
    return () => {
      generation.current++;
      running.current = false;
      handler.current?.destroy();
      handler.current = null;
    };
  }, [active]);

  async function open() {
    if (!active || running.current) return;
    const attempt = ++generation.current;
    running.current = true;
    setBusy(true);
    function finish() {
      if (generation.current !== attempt) return;
      generation.current++;
      running.current = false;
      setBusy(false);
      handler.current?.destroy();
      handler.current = null;
    }
    try {
      const [result] = await Promise.all([
        callPlaid<{ linkToken: string }>("create_link_token"),
        loadPlaidScript(),
      ]);
      if (generation.current !== attempt) return;
      if (!window.Plaid) throw new Error("Plaid Link did not initialize.");
      handler.current = window.Plaid.create({
        token: result.linkToken,
        onSuccess: async token => {
          if (generation.current !== attempt) return;
          try { await onSuccess(token); }
          catch (error) { onError(error instanceof Error ? error.message : "Could not finish connecting your bank."); }
          finally { finish(); }
        },
        onExit: error => {
          if (generation.current !== attempt) return;
          if (error) onError("Plaid Link closed with an error. Try opening it again.");
          finish();
        },
      });
      handler.current.open();
    } catch (error) {
      if (generation.current !== attempt) return;
      onError(error instanceof Error ? error.message : "Could not open Plaid Link.");
      finish();
    }
  }
  return { open, busy };
}
