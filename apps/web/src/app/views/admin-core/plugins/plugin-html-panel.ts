/**
 * HTML panel of a `ui: "html"` plugin page (docs/plugins/html-panel-contract.md).
 *
 * Two nested iframes, both `sandbox="allow-scripts"` (opaque origin: no storage, popups,
 * forms or navigation of the main window):
 * - the WRAPPER is our code. Its CSP has `frame-src 'none'`: the panel, its child, cannot
 *   navigate away from itself (same principle as the plugin host page, `plugins/host.rs`).
 *   It only relays messages between the app and the panel, checking who they come from.
 * - the PANEL is the plugin's HTML, prefixed with the contract's CSP: no network, no external resources.
 *
 * Pure functions only here: documents, message validation, rate limit.
 */

export const PANEL_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
export const WRAPPER_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'none'; base-uri 'none'; form-action 'none'";

export const PANEL_LIMITS = {
  /** Panel HTML, in characters (Rust already caps it at 1.5 MB in bytes). */
  html: 1_500_000,
  eventId: 60,
  eventValuesBytes: 64 * 1024,
  session: 200,
  questionId: 100,
  option: 300,
  /** Panel messages per second; anything beyond is ignored. */
  perSecond: 20,
} as const;

/** JSON inside an inline script: `<` becomes `<`, so neither `</script` nor `<!--` closes the tag. */
export function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(new RegExp('\\u2028', 'g'), '\\u2028').replace(new RegExp('\\u2029', 'g'), '\\u2029');
}

/**
 * Panel document: our doctype and CSP BEFORE the plugin's HTML. Several CSPs add up and
 * can only restrict, so the plugin cannot widen it. The plugin's doctype, if any,
 * is removed (after ours it would be ignored anyway).
 */
export function buildPanelDocument(html: string): string {
  const body = html.replace(/^﻿?\s*<!doctype[^>]*>/i, '');
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">${body}`;
}

/** Wrapper document. `title` is app text (the plugin name), embedded as JSON in the script. */
export function buildWrapperDocument(panelDocument: string, title: string): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${WRAPPER_CSP}">`
    + '<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style>'
    + '<body><script>(function(){"use strict";'
    + `var DOC=${scriptSafeJson(panelDocument)};var TITLE=${scriptSafeJson(title)};`
    + 'var f=document.createElement("iframe");f.setAttribute("sandbox","allow-scripts");f.setAttribute("title",TITLE);f.srcdoc=DOC;document.body.appendChild(f);'
    // Relay: from the panel to the app and from the app to the panel. Anyone else is ignored.
    + 'addEventListener("message",function(e){'
    + 'if(f.contentWindow&&e.source===f.contentWindow){parent.postMessage(e.data,"*");}'
    + 'else if(e.source===parent&&f.contentWindow){f.contentWindow.postMessage(e.data,"*");}'
    + '});})();</script>';
}

export type PanelMessage =
  | { type: 'promptops:ready' }
  | { type: 'promptops:event'; id: string; values: Record<string, unknown> }
  | { type: 'promptops:open-session'; session: string }
  | { type: 'promptops:choose'; session: string; questionId: string; option: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
}

/** Validates a panel message. Anything the contract does not cover → null (ignored). */
export function validatePanelMessage(data: unknown): PanelMessage | null {
  if (!isPlainObject(data)) return null;
  switch (data['type']) {
    case 'promptops:ready':
      return { type: 'promptops:ready' };
    case 'promptops:event': {
      const id = str(data['id'], PANEL_LIMITS.eventId);
      const values = data['values'] === undefined ? {} : data['values'];
      if (!id || !isPlainObject(values)) return null;
      let size: number;
      try {
        // JSON copy: the plugin only gets JSON data, never objects with prototypes or cycles.
        const json = JSON.stringify(values);
        size = new TextEncoder().encode(json).length;
        if (size > PANEL_LIMITS.eventValuesBytes) return null;
        return { type: 'promptops:event', id, values: JSON.parse(json) as Record<string, unknown> };
      } catch {
        return null;
      }
    }
    case 'promptops:open-session': {
      const session = str(data['session'], PANEL_LIMITS.session);
      return session ? { type: 'promptops:open-session', session } : null;
    }
    case 'promptops:choose': {
      const session = str(data['session'], PANEL_LIMITS.session);
      const questionId = str(data['questionId'], PANEL_LIMITS.questionId);
      const option = str(data['option'], PANEL_LIMITS.option);
      return session && questionId && option ? { type: 'promptops:choose', session, questionId, option } : null;
    }
    default:
      return null;
  }
}

/** One-second sliding window: at most `limit` messages. */
export class PanelRateLimiter {
  private stamps: number[] = [];
  constructor(private readonly limit: number = PANEL_LIMITS.perSecond, private readonly windowMs = 1000) {}
  allow(now: number = Date.now()): boolean {
    while (this.stamps.length && now - this.stamps[0] >= this.windowMs) this.stamps.shift();
    if (this.stamps.length >= this.limit) return false;
    this.stamps.push(now);
    return true;
  }
}
