// The claude-code container's p9m.subdomain: its SSH address is <sandbox>-claude-code-tcp.<domain>. The Claude desktop
// app's install line reads it from the session request's refusal of a missing key, to stop against a server whose
// containers are at another address (0.21.21-0.21.22: claude)
export const CLAUDE_CODE_SUBDOMAIN = 'claude-code'
