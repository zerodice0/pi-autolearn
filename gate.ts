/**
 * The compaction gate: a pi.events channel on which an extension that is about to compact the session
 * asks whether another extension needs a turn first. pi-autolearn uses it to run a lesson capture turn
 * before the details of the compacted span are lost. Spec: docs/LESSONS.md section 12.
 *
 * Compactors do not import this file; they copy the channel name and the payload shape:
 *
 *   const gate = { source: "my-compactor", phase: "turn_end", defer: false, entries: [] };
 *   pi.events.emit("compaction:gate", gate);
 *   if (gate.defer) return gate.entries.length ? { entries: [...event.entries, ...gate.entries], continue: true } : undefined;
 *
 * pi's event bus calls listeners synchronously, so the payload is final when emit() returns.
 */
import type { CustomMessageEntryDraft } from "@earendil-works/pi-coding-agent";

export const COMPACT_GATE = "compaction:gate";

export interface CompactGate {
	/** Who compacts, for logs, e.g. "handoff" or "pi-team". */
	source?: string;
	/**
	 * Where the compactor asks:
	 * - "turn_end": inside a turn_end handler whose tool results start another request anyway.
	 * - "settled": inside an agent_settled handler, before calling ctx.compact() on an idle session.
	 */
	phase: "turn_end" | "settled";
	/** Set by a listener: skip this compaction and check again at the next turn end or settle. */
	defer?: boolean;
	/** turn_end only: entries the compactor appends to its turn_end result, with `continue: true`, when it defers. */
	entries?: CustomMessageEntryDraft[];
	/** Set by a listener that defers, for logs. */
	reason?: string;
}

export const isGate = (v: unknown): v is CompactGate =>
	typeof v === "object" && v !== null && ((v as CompactGate).phase === "turn_end" || (v as CompactGate).phase === "settled");
