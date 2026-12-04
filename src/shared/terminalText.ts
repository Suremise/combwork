/**
 * Terminal output as text: each control sequence (OSC, CSI) replaced by `by` (a space by default, so words either side
 * stay apart). Whitespace is left as it is: callers that read a tail collapse it themselves.
 *
 * An OSC ends at BEL or at ST (ESC \), and never runs past an ESC (HI-3638): Copilot ends its state OSC (7501) and its
 * palette queries (OSC 4) with ST, and a pattern ending only at BEL ran on from there to its next title (OSC 0, ended by
 * BEL) and dropped the dialogs and prompts drawn between them. OSCs go first, while the ESC that ends one not yet ended
 * is still there; one not yet ended is dropped to the end of what is given.
 *
 * Plain, with no imports: the test harnesses outside the TypeScript program (tests/e2e/lib.cjs) load it too.
 */
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g
// A CSI as ECMA-48 has it (HI-3639): parameter bytes 0x30–0x3F (digits, ; : and the private markers < = > ?),
// intermediates 0x20–0x2F, one final byte 0x40–0x7E. So XTVERSION's \x1b[>0q goes too.
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g

export function stripTerminalControls(s: string, by = ' '): string {
  return s.replace(OSC, by).replace(CSI, by)
}
