/** Host entry smoke kept in the Host compiler face. */
import { expect, it } from 'vitest'
import { apply } from '../src/index.ts'

it('keeps the Host loader entry inert', () => {
  expect(apply).not.toThrow()
})
