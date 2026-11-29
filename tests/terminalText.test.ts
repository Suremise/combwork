import { describe, expect, it } from 'vitest'
import { stripTerminalControls } from '../src/shared/terminalText'

// HI-3638: Copilot ends its state OSC (7501) and its palette queries (OSC 4) with ST (ESC \), and its title (OSC 0) with
// BEL. A pattern ending an OSC only at BEL ran from the state OSC to the next title and dropped what was drawn between
// them: in the app, the tails Combwork reads a CLI's screen from (screen recognition, a mode switch's output).
const plain = (s: string): string => stripTerminalControls(s).replace(/\s+/g, ' ').trim()

describe('stripTerminalControls', () => {
  it('ends an OSC at ST, so the text before a later BEL-ended title is kept', () => {
    const out = '\x1b]7501;state=waiting\x1b\\\x1b[1m❯ 1. Yes\x1b[m\r\nenter to select · esc to cancel\r\n\x1b]0;paren(1) · Copilot\x07after'
    expect(plain(out)).toBe('❯ 1. Yes enter to select · esc to cancel after')
  })

  it('ends an OSC at BEL, and the palette queries sent with ST', () => {
    expect(plain('a\x1b]0;title\x07b')).toBe('a b')
    expect(plain('a\x1b]4;0;?\x1b\\\x1b]4;1;?\x1b\\b')).toBe('a b')
  })

  it('never runs past an ESC: an OSC not yet ended leaves the sequences after it to their own patterns', () => {
    expect(plain('a\x1b]8;;file:///x\x1b[1mb')).toBe('a b')
    expect(plain('a\x1b]0;still arriving')).toBe('a')
  })

  it('puts what it is given in place of each sequence', () => {
    expect(stripTerminalControls('a\x1b[1mb\x1b]0;t\x07c', '')).toBe('abc')
    expect(stripTerminalControls('a\x1b[1mb\x1b]0;t\x1b\\c')).toBe('a b c')
  })
})
