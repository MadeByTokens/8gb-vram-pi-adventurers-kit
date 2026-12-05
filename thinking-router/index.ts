import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// thinking-router — spend decode tokens (the expensive part on a laptop) in
// proportion to how hard the turn is. Easy turns (short, no code, simple ask) get
// a low thinking budget; anything that looks like real work gets the full budget.
// One resident model, so this routes the *thinking level*, not the model. This is
// the pi-code half of the project's "engine-level" energy levers.

export type Level = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

const CODE_HINT = /```|\bfunction\b|\bclass\b|\bdef\b|\bimport\b|=>|;\s*$|\{[\s\S]*\}|\b(fix|debug|refactor|implement|build|optimi[sz]e)\b/i;
const HARD_HINT = /\b(why|how|explain|design|architect|plan|analy[sz]e|compare|trade-?off|review|prove|derive)\b/i;
const TRIVIAL_HINT = /^\s*(hi|hey|hello|thanks|thank you|ok|okay|yes|no|yep|nope|cool|nice|got it|continue|go|next|stop)\b/i;

/** Decide a thinking level from the user's input text. Pure + exported for tests. */
export function routeLevel(text: string): Level {
  const t = (text || "").trim();
  if (!t) return "low";
  const words = t.split(/\s+/).length;
  if (TRIVIAL_HINT.test(t) && words <= 6) return "off";
  if (CODE_HINT.test(t) || HARD_HINT.test(t)) return "medium";
  if (words <= 12) return "low";       // short factual ask
  return "medium";                      // longer prose → probably non-trivial
}

export default function (pi: ExtensionAPI) {
  // Only auto-route until the user picks a level themselves. pi's thinking_level_select
  // event (pi 1.8) carries only { level, previousLevel }, not who changed it, and it also
  // fires for our own setThinkingLevel. So: remember the level we last set (after pi's
  // clamping) and treat any change to a different level as a manual pin. Changes before
  // our first routing (session start, restored settings) are ignored.
  let userPinned = false;
  let lastSet: string | undefined;

  pi.on("thinking_level_select", async (event: any) => {
    if (lastSet !== undefined && event?.level !== lastSet) userPinned = true;
  });

  pi.on("input", async (event) => {
    if (userPinned) return; // respect an explicit /thinking choice
    // InputSource is "interactive" | "rpc" | "extension": route only what a person typed.
    if (event.source === "extension") return;
    try {
      const level = routeLevel(event.text);
      // getThinkingLevel/setThinkingLevel live on the ExtensionAPI, not ctx.
      if (pi.getThinkingLevel?.() !== level) {
        pi.setThinkingLevel?.(level);
        lastSet = pi.getThinkingLevel?.() ?? level;
      }
    } catch {}
    // return nothing → input proceeds unchanged
  });
}
