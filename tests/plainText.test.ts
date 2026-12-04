import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

// HI-3636: the e2e suites read a CLI's output as plain words with lib.plainText (tests/e2e/lib.cjs). Copilot ends its
// OSC 7501 with ST (ESC \), and its title (OSC 0) with BEL: an OSC pattern ending only at BEL ran from the first to the
// next title and took the dialogs printed between them, so copilot's count of them went down (2 before a prompt, 1 after).
const req = createRequire(import.meta.url)
const { plainText } = req('./e2e/lib.cjs') as { plainText: (s: unknown) => string }

const DIALOG = /enter to select · esc to cancel/g
const dialog = (n: number): string => `\x1b[2K\x1b[1m❯ 1. Yes\x1b[m dialog ${n}\r\n\x1b[90m↑/↓ to navigate · enter to select · esc to cancel\x1b[m\r\n`
const count = (s: string): number => (plainText(s).match(DIALOG) ?? []).length

describe('lib.plainText', () => {
  it('ends an OSC at ST, so a later BEL-ended title keeps the dialogs printed before it', () => {
    // As Copilot printed it in the failing run: state (ST), two dialogs, then the next prompt's title (BEL) and a third.
    const before = `\x1b]0;C:\\WINDOWS\x07\x1b]7501;state=idle:app=copilot\x1b\\${dialog(1)}\x1b]7501;state=waiting\x1b\\${dialog(2)}`
    expect(count(before)).toBe(2)
    const after = `${before}\x1b]7501;state=busy\x1b\\\x1b]0;paren(1) · Copilot\x07${dialog(3)}`
    expect(count(after)).toBe(3)
    expect(plainText(after)).not.toContain('7501')
    expect(plainText(after)).not.toContain('paren(1) · Copilot')
  })

  it('ends an OSC at BEL, and the palette queries Copilot sends with ST', () => {
    expect(plainText('a\x1b]0;title\x07b')).toBe('a b')
    expect(plainText('a\x1b]4;0;?\x1b\\\x1b]4;1;?\x1b\\b')).toBe('a b')
  })

  it('never runs past an ESC: an OSC not yet ended leaves the sequences after it to their own patterns', () => {
    expect(plainText('a\x1b]8;;file:///x\x1b[1mb')).toBe('a b')
    expect(plainText('a\x1b]0;still arriving')).toBe('a ')
  })
})
