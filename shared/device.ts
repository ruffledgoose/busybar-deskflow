import type { AppSettingsDocument, DisplayClearParams, DisplayDrawParams } from "@busy-app/busy-lib";

const BASE = `http://${__BUSY_ADDR__}/api`;

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, init);
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

/** Lightweight device client using direct fetch (saves ~38 KB of bundled library bytecode on the 128 KiB heap). */
export const device = {
  DisplayDraw: (params: DisplayDrawParams): Promise<unknown> => api("POST", "/display/draw", params),
  DisplayClear: (params: DisplayClearParams): Promise<unknown> => api("DELETE", "/display/draw", params),
  AppsSettingsGet: (params: { app_id: string }): Promise<AppSettingsDocument> =>
    api("GET", `/apps/settings?app_id=${encodeURIComponent(params.app_id)}`),
  AppsSettingsSet: (params: { app_id: string; settings: AppSettingsDocument }): Promise<unknown> =>
    api("PUT", `/apps/settings?app_id=${encodeURIComponent(params.app_id)}`, params.settings),
};
