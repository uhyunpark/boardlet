import { expect, it } from 'vitest'
import { shown } from '../src/mcp/tools.ts'
import { principalId } from '../src/tokens/store.ts'

it("says who holds a task by their token's name, and leaves any other ID whole", () => {
  expect(shown(principalId('claude-mac', 'agent'))).toBe('claude-mac')
  expect(shown(`${principalId('claude-mac', 'reader')}+codex`)).toBe('claude-mac/codex')
  expect(shown(principalId('ada', 'owner'))).toBe('site:user:ada')
})
