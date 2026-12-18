import { Injectable, inject } from '@angular/core';
import { SessionService } from '../sessions/services/session.service';
import { SubAgentService } from '../sessions/services/sub-agent.service';
import { GrabbedElement, formatGrab } from './element-grab';

export interface GrabTarget {
  /** Workspace folder: the screenshot is saved among the session assets. */
  cwd?: string | null;
  /** Session the browser belongs to (fallback target: its main agent). */
  sessionId?: string | null;
  /** Explicit sub-agent target (Browser mode modal); otherwise the focused agent. */
  subAgentId?: string | null;
}

/** Delivers a picked page element to an agent prompt, without pressing Enter. */
@Injectable({ providedIn: 'root' })
export class ElementGrabService {
  private readonly sessionService = inject(SessionService);
  private readonly subAgentService = inject(SubAgentService);

  async deliver(g: GrabbedElement, target: GrabTarget): Promise<boolean> {
    const shot = await this.saveScreenshot(g, target.cwd ?? null);
    // Bracketed paste: the TUI takes the block as one paste, newlines do not submit.
    const text = `\x1b[200~${formatGrab(g, shot)}\x1b[201~`;
    const to = await this.resolve(target);
    if (!to) return false;
    try {
      if (to.type === 'subagent') await this.subAgentService.writeToSubAgent(to.id, text);
      else await this.sessionService.writeSession(to.id, text, { countPrompt: false });
      return true;
    } catch {
      return false;
    }
  }

  private async resolve(target: GrabTarget): Promise<{ type: 'session' | 'subagent'; id: string } | null> {
    if (target.subAgentId) return { type: 'subagent', id: target.subAgentId };
    const api = (window as any).promptops;
    try {
      const res = await api?.getActiveFocus?.();
      const focus = res?.ok ? res.state : null;
      const sameSession = !target.sessionId || !focus?.sessionId || focus.sessionId === target.sessionId;
      if (sameSession && focus?.subAgentId) return { type: 'subagent', id: focus.subAgentId };
    } catch { /* no focus info: main agent */ }
    return target.sessionId ? { type: 'session', id: target.sessionId } : null;
  }

  private async saveScreenshot(g: GrabbedElement, cwd: string | null): Promise<string | null> {
    const api = (window as any).promptops;
    if (!g.screenshotBase64 || !cwd || !api?.uploadAssets) return null;
    try {
      const res = await api.uploadAssets(cwd, [{ name: `browser-element-${Date.now()}.png`, dataBase64: g.screenshotBase64 }]);
      const rel = res?.ok ? res.assets?.[0]?.relativePath : null;
      return rel ? `${cwd.replace(/[\\/]+$/, '')}/${rel}` : null;
    } catch {
      return null;
    }
  }
}
