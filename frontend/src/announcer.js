/**
 * Issue #787: one live-region announcer with polite and assertive channels.
 * Duplicate messages sent close together are announced once.
 */

const listeners = new Set();
const state = { polite: "", assertive: "" };
const lastMessage = { polite: { text: "", at: 0 }, assertive: { text: "", at: 0 } };
const DEDUPE_WINDOW_MS = 1000;

function notify() {
  for (const listener of listeners) listener({ ...state });
}

/** Announce one message. Empty and duplicate messages are ignored. */
export function announce(message, { politeness = "polite", now = Date.now() } = {}) {
  const text = String(message ?? "").trim();
  if (!text) return false;
  const channel = politeness === "assertive" ? "assertive" : "polite";
  const last = lastMessage[channel];
  if (last.text === text && now - last.at < DEDUPE_WINDOW_MS) return false;
  lastMessage[channel] = { text, at: now };
  state[channel] = text;
  notify();
  return true;
}

export function getAnnouncements() {
  return { ...state };
}

export function subscribeAnnouncements(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function clearAnnouncementsForTests() {
  state.polite = "";
  state.assertive = "";
  lastMessage.polite = { text: "", at: 0 };
  lastMessage.assertive = { text: "", at: 0 };
  notify();
}
